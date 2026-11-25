#!/usr/bin/env python3
"""
export_reference_network.py

Exports the official Rice2Net global coexpression topology from Neo4j:
  - All 46,036 Gene nodes with precomputed layout coordinates (x, y, deg,
    originalType, symbol, msu_id, identifier, isRogue)
  - All signed INTERACTS_WITH coexpression edges (source, target, weight, irp, sign)
  - Any functional Cluster assignments (currently empty since clusters are disabled)

Writes a single compressed archive (`rice2net_coexpression_v1.json.gz`) ready to
host as an optional download asset on GitHub Releases / Zenodo and load directly
into Rice2Net Desktop (matching app/data.js initNetwork() + getClusters() schema).

Usage:
  python tools/export_reference_network.py [--out desktop_data/rice2net_coexpression_v1.json.gz]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from neo4j import GraphDatabase


def load_env_file(env_path: Path) -> None:
    if not env_path.is_file():
        return
    try:
        from dotenv import load_dotenv  # type: ignore

        load_dotenv(env_path)
        return
    except ImportError:
        pass
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def to_py_int(val: Any) -> int | None:
    if val is None:
        return None
    return int(val)


def to_py_float(val: Any) -> float | None:
    if val is None:
        return None
    return float(val)


def fmt_mb(n_bytes: int) -> str:
    return f"{n_bytes / (1024 * 1024):.2f} MB"


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    load_env_file(repo_root / "server" / ".env")

    parser = argparse.ArgumentParser(
        description="Export optional official Rice2Net coexpression network to rice2net_coexpression_v1.json.gz."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=repo_root / "desktop_data" / "rice2net_coexpression_v1.json.gz",
        help="Output .json.gz path (default: desktop_data/rice2net_coexpression_v1.json.gz)",
    )
    parser.add_argument(
        "--compress-level",
        type=int,
        default=9,
        choices=range(1, 10),
        help="Gzip compression level 1-9 (default: 9)",
    )
    args = parser.parse_args()

    out_path: Path = args.out.resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    uri = os.getenv("NEO4J_URI", "bolt://127.0.0.1:7687")
    user = os.getenv("NEO4J_USER", "neo4j")
    password = os.getenv("NEO4J_PASSWORD", "neo4j123")

    t0 = time.perf_counter()
    driver = GraphDatabase.driver(uri, auth=(user, password))
    try:
        with driver.session() as session:
            print("[1/4] Fetching Gene nodes and layout coordinates...")
            nodes: list[dict[str, Any]] = []
            connected_count = 0
            for rec in session.run(
                """
                MATCH (n:Gene)
                RETURN n.id AS id,
                       n.x AS x,
                       n.y AS y,
                       n.deg AS deg,
                       n.type AS type,
                       n.symbol AS symbol,
                       n.msu_id AS msu_id,
                       n.identifier AS identifier
                ORDER BY n.id
                """
            ):
                x = to_py_float(rec["x"])
                y = to_py_float(rec["y"])
                is_rogue = x is None
                if not is_rogue:
                    connected_count += 1
                nodes.append(
                    {
                        "id": rec["id"],
                        "x": x,
                        "y": y,
                        "deg": to_py_int(rec["deg"]),
                        "originalType": rec["type"] or "Gene",
                        "symbol": rec["symbol"],
                        "msu_id": rec["msu_id"],
                        "identifier": rec["identifier"],
                        "isRogue": is_rogue,
                    }
                )
            print(
                f"      Loaded {len(nodes):,} genes ({connected_count:,} connected, "
                f"{len(nodes) - connected_count:,} rogue)"
            )

            print("[2/4] Fetching INTERACTS_WITH edges...")
            edges: list[dict[str, Any]] = []
            pos_edges = 0
            neg_edges = 0
            for rec in session.run(
                """
                MATCH (s:Gene)-[r:INTERACTS_WITH]->(t:Gene)
                RETURN s.id AS s, t.id AS t, r.weight AS w, r.irp AS irp, r.sign AS sign
                """
            ):
                sign = rec["sign"] or None
                if sign == "+":
                    pos_edges += 1
                elif sign == "-":
                    neg_edges += 1
                edge: dict[str, Any] = {
                    "source": rec["s"],
                    "target": rec["t"],
                    "weight": to_py_float(rec["w"]),
                    "irp": to_py_float(rec["irp"]),
                }
                if sign is not None:
                    edge["sign"] = sign
                edges.append(edge)
            print(
                f"      Loaded {len(edges):,} INTERACTS_WITH edges "
                f"(+: {pos_edges:,}, -: {neg_edges:,})"
            )

            print("[3/4] Fetching functional Cluster memberships...")
            clusters = [
                {"name": rec["name"], "genes": sorted(rec["genes"])}
                for rec in session.run(
                    """
                    MATCH (c:Cluster)<-[:BELONGS_TO_CLUSTER]-(g:Gene)
                    RETURN c.name AS name, collect(g.id) AS genes
                    ORDER BY c.name
                    """
                )
            ]
            print(f"      Loaded {len(clusters):,} clusters")
    finally:
        driver.close()

    payload = {
        "format": "rice2net-coexpression-pack",
        "version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "stats": {
            "total_genes": len(nodes),
            "connected_genes": connected_count,
            "rogue_genes": len(nodes) - connected_count,
            "edges": len(edges),
            "positive_edges": pos_edges,
            "negative_edges": neg_edges,
            "clusters": len(clusters),
        },
        "nodes": nodes,
        "edges": edges,
        "clusters": clusters,
    }

    print(f"[4/4] Writing compressed JSON archive -> {out_path} (gzip level {args.compress_level})...")
    serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    raw_bytes = len(serialized)

    with gzip.open(out_path, "wb", compresslevel=args.compress_level) as f_out:
        f_out.write(serialized)

    gz_bytes = out_path.stat().st_size
    sha256 = hashlib.sha256(out_path.read_bytes()).hexdigest()

    # Round-trip integrity verification
    with gzip.open(out_path, "rb") as f_in:
        verified = json.loads(f_in.read().decode("utf-8"))
    assert len(verified["nodes"]) == len(nodes)
    assert len(verified["edges"]) == len(edges)
    assert len(verified["clusters"]) == len(clusters)

    elapsed = time.perf_counter() - t0
    print("\n============ Reference Network Export Summary ============")
    print(f"Output file:       {out_path}")
    print(f"Uncompressed JSON: {fmt_mb(raw_bytes)}")
    print(f"Compressed (.gz):  {fmt_mb(gz_bytes)} ({(gz_bytes / raw_bytes) * 100:.1f}% of raw)")
    print(f"SHA-256:           {sha256}")
    print(f"Nodes / Edges:     {len(nodes):,} genes ({connected_count:,} connected) / {len(edges):,} edges")
    print(f"Clusters:          {len(clusters):,}")
    print(f"Elapsed:           {elapsed:.1f}s (round-trip verified)")
    print("==========================================================")


if __name__ == "__main__":
    main()
