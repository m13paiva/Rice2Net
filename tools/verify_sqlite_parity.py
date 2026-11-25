#!/usr/bin/env python3
"""
verify_sqlite_parity.py

Verifies 100% behavioral and JSON output parity between Neo4j (running the exact
Cypher queries from server/server.js) and the exported SQLite database(s) for:
  1. Table row counts & metadata integrity (combined + split DBs)
  2. GET /api/network/node/:id (50 random genes + edge cases + alt ID lookups)
  3. POST /api/network/nodes/batch (batched lookup parity)
  4. POST /api/network/edges/regulates (100+ regulated & non-regulated pairs)
  5. GET & POST /api/network/edges/binds (motif binding details parity)
  6. SQLite query latency benchmarks (index load, node lookup, 1,000-pair check_regulates)

Usage:
  python tools/verify_sqlite_parity.py [--db desktop_data/rice2net.db] [--seed 42]
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import sqlite3
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from neo4j import GraphDatabase


NEO4J_NODE_QUERY = """
MATCH (n:Gene)
WHERE n.id = $nodeId OR n.msu_id = $nodeId OR n.symbol = $nodeId OR n.identifier = $nodeId
WITH n LIMIT 1
OPTIONAL MATCH (n)-[:IN_PATHWAY]->(p:Pathway)
WITH n, collect(DISTINCT {code: p.id, name: p.name}) as pathways
OPTIONAL MATCH (n)-[:BELONGS_TO_FAMILY]->(f:TFFamily)
WITH n, pathways, collect(DISTINCT {id: n.tf_id, family: f.name}) as tfDetails
OPTIONAL MATCH (n)-[:HAS_GO_TERM]->(g:GOTerm)
WITH n, pathways, tfDetails, collect(DISTINCT {id: g.id, name: g.name, domain: g.domain}) as gos
OPTIONAL MATCH (n)-[:HAS_MAPMAN]->(m:MapMan)
OPTIONAL MATCH path=(m)-[:SUBCATEGORY_OF*0..]->(root:MapMan)
WHERE NOT (root)-[:SUBCATEGORY_OF]->()
WITH n, pathways, tfDetails, gos,
     collect(DISTINCT [node in nodes(path) | {bincode: node.bincode, name: node.name}]) as mapmanPaths
OPTIONAL MATCH (n)-[:HAS_UNIPROT]->(u:Uniprot)
WITH n, pathways, tfDetails, gos, mapmanPaths,
     collect(DISTINCT {entry: u.entry, entry_name: u.entry_name, gene_names: u.gene_names, protein_names: u.protein_names, reviewed: u.reviewed}) as uniprotNodes
OPTIONAL MATCH (n)-[:HAS_MOTIF]->(m:Motif)
WITH n, pathways, tfDetails, gos, mapmanPaths, uniprotNodes,
     collect(DISTINCT {id: m.id, source: m.source}) as motifs
OPTIONAL MATCH (n)-[:BELONGS_TO_CLUSTER]->(c:Cluster)
WITH n, pathways, tfDetails, gos, mapmanPaths, uniprotNodes, motifs,
     collect(DISTINCT c.name) as clusters
RETURN {
  id: n.id,
  symbol: n.symbol,
  msu_id: n.msu_id,
  identifier: n.identifier,
  deg: n.deg,
  type: n.type,
  full_name: n.full_name,
  description: n.full_name,
  kegg_gene: n.kegg_gene,
  keggDetail: [k in pathways WHERE k.code IS NOT NULL],
  pathways: [k in pathways WHERE k.code IS NOT NULL],
  tfDetail: [tf in tfDetails WHERE tf.id IS NOT NULL OR tf.family IS NOT NULL],
  tf_families: [tf in tfDetails WHERE tf.family IS NOT NULL | tf.family],
  attributes: { GO: [g in gos WHERE g.id IS NOT NULL] },
  ontologies: [g in gos WHERE g.id IS NOT NULL | { id: g.id, name: g.name }],
  mapmanPaths: mapmanPaths,
  uniprotDetail: [u in uniprotNodes WHERE u.entry IS NOT NULL],
  motifs: [m in motifs WHERE m.id IS NOT NULL],
  clusters: clusters
} as metadata
"""

NEO4J_REGULATES_QUERY = """
UNWIND $pairs AS pair
MATCH (a:Gene {id: pair.s}), (b:Gene {id: pair.t})
OPTIONAL MATCH (a)-[r1:REGULATES]->(b)
OPTIONAL MATCH (b)-[r2:REGULATES]->(a)
WITH pair, r1, r2
WHERE r1 IS NOT NULL OR r2 IS NOT NULL
WITH pair, [r IN [r1, r2] WHERE r IS NOT NULL] AS valid_rels
UNWIND valid_rels AS r
WITH pair, startNode(r).id AS regulator, endNode(r).id AS regulated
WITH pair, collect(DISTINCT {src: regulator, tgt: regulated}) AS directions
RETURN pair.s AS original_s,
       pair.t AS original_t,
       directions
"""

NEO4J_BINDS_QUERY = """
MATCH (s:Gene {id: $source})-[:HAS_MOTIF]->(m:Motif)-[b:BINDS]->(t:Gene {id: $target})
RETURN m.id AS motif_id,
       m.source AS motif_source,
       b.strand AS strand,
       b.score AS score,
       b.p_value AS p_value,
       b.q_value AS q_value,
       b.matched_sequence AS matched_sequence,
       b.start AS start,
       b.stop AS stop,
       b.occurrence AS occurrence
"""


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


def canonicalize_node_meta(meta: dict[str, Any]) -> dict[str, Any]:
    """Canonicalize unordered list fields so Neo4j vs SQLite JSON can be asserted equal."""
    m = dict(meta)
    if m.get("deg") is not None:
        m["deg"] = int(m["deg"])

    m["pathways"] = sorted(m.get("pathways") or [], key=lambda x: (x.get("code") or "", x.get("name") or ""))
    m["keggDetail"] = sorted(m.get("keggDetail") or [], key=lambda x: (x.get("code") or "", x.get("name") or ""))
    m["tfDetail"] = sorted(m.get("tfDetail") or [], key=lambda x: (x.get("id") or "", x.get("family") or ""))
    m["tf_families"] = sorted(m.get("tf_families") or [])

    gos = sorted(
        (m.get("attributes") or {}).get("GO") or [],
        key=lambda x: (x.get("id") or "", x.get("domain") or "", x.get("name") or ""),
    )
    m["attributes"] = {"GO": gos}
    m["ontologies"] = sorted(m.get("ontologies") or [], key=lambda x: (x.get("id") or "", x.get("name") or ""))

    raw_mm = m.get("mapmanPaths") or []
    clean_mm = [p for p in raw_mm if isinstance(p, list) and len(p) > 0]
    m["mapmanPaths"] = sorted(
        clean_mm,
        key=lambda path: tuple((step.get("bincode") or "", step.get("name") or "") for step in path),
    )

    m["uniprotDetail"] = sorted(
        m.get("uniprotDetail") or [],
        key=lambda x: (x.get("entry") or "", x.get("entry_name") or ""),
    )
    m["motifs"] = sorted(m.get("motifs") or [], key=lambda x: (x.get("id") or "", x.get("source") or ""))
    m["clusters"] = sorted(m.get("clusters") or [])
    return m


def canonicalize_binds(binds: list[dict[str, Any]]) -> list[dict[str, Any]]:
    norm = []
    for b in binds:
        norm.append(
            {
                "motif_id": b.get("motif_id"),
                "motif_source": b.get("motif_source"),
                "strand": b.get("strand"),
                "score": float(b["score"]) if b.get("score") is not None else None,
                "p_value": float(b["p_value"]) if b.get("p_value") is not None else None,
                "q_value": float(b["q_value"]) if b.get("q_value") is not None else None,
                "matched_sequence": b.get("matched_sequence"),
                "start": int(b["start"]) if b.get("start") is not None else None,
                "stop": int(b["stop"]) if b.get("stop") is not None else None,
                "occurrence": int(b["occurrence"]) if b.get("occurrence") is not None else None,
            }
        )
    norm.sort(
        key=lambda x: (
            x["motif_id"] or "",
            x["start"] if x["start"] is not None else -1,
            x["stop"] if x["stop"] is not None else -1,
            x["strand"] or "",
            x["p_value"] if x["p_value"] is not None else -1.0,
            x["occurrence"] if x["occurrence"] is not None else -1,
            x["matched_sequence"] or "",
        )
    )
    return norm


def binds_equal(a: list[dict[str, Any]], b: list[dict[str, Any]]) -> bool:
    ca, cb = canonicalize_binds(a), canonicalize_binds(b)
    if len(ca) != len(cb):
        return False
    for ra, rb in zip(ca, cb):
        for k in ("motif_id", "motif_source", "strand", "matched_sequence", "start", "stop", "occurrence"):
            if ra[k] != rb[k]:
                return False
        for k in ("score", "p_value", "q_value"):
            va, vb = ra[k], rb[k]
            if (va is None) != (vb is None):
                return False
            if va is not None and not math.isclose(va, vb, rel_tol=1e-12, abs_tol=1e-15):
                return False
    return True


class SQLiteBackend:
    """Reference SQLite query engine mirroring the planned Rust/rusqlite IPC backend."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        # Load tiny in-memory maps (same strategy as Priority 4.2 Rust startup):
        # 1) id -> int_id (46k rows)
        # 2) tf_gene_int_id -> tuple(motif_int_id, ...) (only 777 TFs!)
        self.id_to_int: dict[str, int] = {}
        for int_id, gid in conn.execute("SELECT int_id, id FROM genes"):
            self.id_to_int[gid] = int_id

        tf_motifs: dict[int, list[int]] = defaultdict(list)
        for tf_int, m_int in conn.execute("SELECT tf_gene_int_id, motif_int_id FROM has_motif"):
            tf_motifs[tf_int].append(m_int)
        self.tf_motifs: dict[int, tuple[int, ...]] = {k: tuple(v) for k, v in tf_motifs.items()}

    def get_node_metadata(self, node_id: str) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT metadata_json FROM genes WHERE id = ? LIMIT 1", (node_id,)).fetchone()
        if row is None:
            row = self.conn.execute(
                "SELECT metadata_json FROM genes WHERE msu_id = ? OR symbol = ? OR identifier = ? LIMIT 1",
                (node_id, node_id, node_id),
            ).fetchone()
        return json.loads(row[0]) if row else None

    def get_nodes_metadata_batch(self, ids: list[str]) -> dict[str, dict[str, Any]]:
        unique_ids = list(dict.fromkeys(ids))
        if not unique_ids:
            return {}
        nodes_by_id: dict[str, dict[str, Any]] = {}
        placeholders = ",".join("?" for _ in unique_ids)
        for gid, meta_json in self.conn.execute(
            f"SELECT id, metadata_json FROM genes WHERE id IN ({placeholders})", unique_ids
        ):
            nodes_by_id[gid] = json.loads(meta_json)

        missing = [x for x in unique_ids if x not in nodes_by_id]
        for req_id in missing:
            meta = self.get_node_metadata(req_id)
            if meta is not None:
                nodes_by_id[req_id] = meta
        return nodes_by_id

    def _tf_binds_target(self, tf_int: int, target_int: int) -> bool:
        motifs = self.tf_motifs.get(tf_int)
        if not motifs:
            return False
        if len(motifs) == 1:
            row = self.conn.execute(
                "SELECT 1 FROM binds WHERE motif_int_id = ? AND target_gene_int_id = ? LIMIT 1",
                (motifs[0], target_int),
            ).fetchone()
            return row is not None
        placeholders = ",".join("?" for _ in motifs)
        row = self.conn.execute(
            f"SELECT 1 FROM binds WHERE motif_int_id IN ({placeholders}) AND target_gene_int_id = ? LIMIT 1",
            (*motifs, target_int),
        ).fetchone()
        return row is not None

    def check_regulates(self, pairs: list[dict[str, str]]) -> dict[str, Any]:
        edges = []
        for p in pairs:
            s_id, t_id = p["s"], p["t"]
            a_int = self.id_to_int.get(s_id)
            b_int = self.id_to_int.get(t_id)
            if a_int is None or b_int is None:
                continue

            directions = []
            if self._tf_binds_target(a_int, b_int):
                directions.append({"src": s_id, "tgt": t_id})
            if a_int != b_int and self._tf_binds_target(b_int, a_int):
                directions.append({"src": t_id, "tgt": s_id})

            if directions:
                edges.append(
                    {
                        "original_s": s_id,
                        "original_t": t_id,
                        "directions": directions,
                        "has_regulates": True,
                    }
                )
        return {"edges": edges}

    def get_binds(self, source: str, target: str) -> dict[str, Any]:
        s_int = self.id_to_int.get(source)
        t_int = self.id_to_int.get(target)
        if s_int is None or t_int is None:
            return {"binds": []}
        motifs = self.tf_motifs.get(s_int)
        if not motifs:
            return {"binds": []}

        placeholders = ",".join("?" for _ in motifs)
        rows = self.conn.execute(
            f"""
            SELECT m.motif_id,
                   m.source,
                   b.strand,
                   b.score,
                   b.p_value,
                   b.q_value,
                   b.matched_sequence,
                   b.start,
                   b.stop,
                   b.occurrence
            FROM binds b
            JOIN motifs m ON m.int_id = b.motif_int_id
            WHERE b.motif_int_id IN ({placeholders})
              AND b.target_gene_int_id = ?
            """,
            (*motifs, t_int),
        ).fetchall()

        binds = [
            {
                "motif_id": r[0],
                "motif_source": r[1],
                "strand": r[2],
                "score": r[3],
                "p_value": r[4],
                "q_value": r[5],
                "matched_sequence": r[6],
                "start": r[7],
                "stop": r[8],
                "occurrence": r[9],
            }
            for r in rows
        ]
        return {"binds": binds}


def verify_counts(neo_session, conn: sqlite3.Connection, split_dir: Path | None) -> None:
    print("[1/5] Verifying table row counts & schema integrity...")
    neo_counts = {
        "genes": neo_session.run("MATCH (n:Gene) RETURN count(n) AS c").single()["c"],
        "motifs": neo_session.run("MATCH (m:Motif) RETURN count(m) AS c").single()["c"],
        "has_motif": neo_session.run("MATCH ()-[r:HAS_MOTIF]->() RETURN count(r) AS c").single()["c"],
        "binds": neo_session.run("MATCH ()-[r:BINDS]->() RETURN count(r) AS c").single()["c"],
    }
    sql_counts = {
        "genes": conn.execute("SELECT count(*) FROM genes").fetchone()[0],
        "motifs": conn.execute("SELECT count(*) FROM motifs").fetchone()[0],
        "has_motif": conn.execute("SELECT count(*) FROM has_motif").fetchone()[0],
        "binds": conn.execute("SELECT count(*) FROM binds").fetchone()[0],
    }

    for k in ("genes", "motifs", "has_motif", "binds"):
        assert neo_counts[k] == sql_counts[k], f"Row count mismatch for {k}: Neo4j={neo_counts[k]} vs SQLite={sql_counts[k]}"
        print(f"      PASS {k:10s}: {sql_counts[k]:>11,} == {neo_counts[k]:>11,}")

    # Also verify split databases if present
    if split_dir:
        meta_db = split_dir / "rice_metadata.db"
        motifs_db = split_dir / "rice_motifs.db"
        if meta_db.is_file() and motifs_db.is_file():
            c_split = sqlite3.connect(f"file:{meta_db}?mode=ro", uri=True)
            try:
                c_split.execute("ATTACH DATABASE ? AS motifs_db;", (f"file:{motifs_db}?mode=ro",))
                h1 = c_split.execute("SELECT value FROM main.db_meta WHERE key='gene_id_sha256'").fetchone()[0]
                h2 = c_split.execute("SELECT value FROM motifs_db.db_meta WHERE key='gene_id_sha256'").fetchone()[0]
                assert h1 == h2, f"Split DB gene_id_sha256 mismatch: {h1} != {h2}"
                split_genes = c_split.execute("SELECT count(*) FROM main.genes").fetchone()[0]
                split_binds = c_split.execute("SELECT count(*) FROM motifs_db.binds").fetchone()[0]
                assert split_genes == neo_counts["genes"]
                assert split_binds == neo_counts["binds"]
                print(
                    f"      PASS split DB ATTACH verification "
                    f"(genes={split_genes:,}, binds={split_binds:,}, sha256={h1[:12]}...)"
                )
            finally:
                c_split.close()


def verify_node_metadata(neo_session, sql_backend: SQLiteBackend, rng: random.Random, n_random: int) -> None:
    print(f"[2/5] Verifying node/:id parity ({n_random} random genes + edge cases + batch)...")

    all_ids = sorted(sql_backend.id_to_int.keys())
    sampled_ids = rng.sample(all_ids, min(n_random, len(all_ids)))

    # Add targeted edge cases: null type, family without tf_id, rich TF with motifs+MapMan+Pathway+UniProt, bare gene
    edge_case_rec = neo_session.run(
        """
        MATCH (n:Gene) WHERE n.type IS NULL WITH collect(n.id)[0] AS c1
        MATCH (n:Gene) WHERE n.tf_id IS NULL AND (n)-[:BELONGS_TO_FAMILY]->() WITH c1, collect(n.id)[0] AS c2
        MATCH (n:Gene) WHERE (n)-[:HAS_MOTIF]->() AND (n)-[:HAS_MAPMAN]->() AND (n)-[:IN_PATHWAY]->() AND (n)-[:HAS_UNIPROT]->() WITH c1, c2, collect(n.id)[0] AS c3
        MATCH (n:Gene) WHERE NOT (n)-[:HAS_MAPMAN]->() AND NOT (n)-[:HAS_GO_TERM]->() WITH c1, c2, c3, collect(n.id)[0] AS c4
        RETURN [c1, c2, c3, c4] AS cases
        """
    ).single()
    test_ids = list(dict.fromkeys([x for x in (edge_case_rec["cases"] or []) if x] + sampled_ids))

    for gid in test_ids:
        neo_rec = neo_session.run(NEO4J_NODE_QUERY, nodeId=gid).single()
        assert neo_rec is not None, f"Neo4j missing gene {gid}"
        neo_meta = canonicalize_node_meta(neo_rec["metadata"])

        sql_raw = sql_backend.get_node_metadata(gid)
        assert sql_raw is not None, f"SQLite missing gene {gid}"
        sql_meta = canonicalize_node_meta(sql_raw)

        if neo_meta != sql_meta:
            for k in sorted(set(neo_meta) | set(sql_meta)):
                if neo_meta.get(k) != sql_meta.get(k):
                    raise AssertionError(
                        f"Metadata mismatch for {gid} key={k!r}:\n  Neo4j:  {neo_meta.get(k)!r}\n  SQLite: {sql_meta.get(k)!r}"
                    )

    # Verify batch lookup returns identical objects
    batch_res = sql_backend.get_nodes_metadata_batch(test_ids)
    assert len(batch_res) == len(test_ids), f"Batch count mismatch: {len(batch_res)} != {len(test_ids)}"
    for gid in test_ids[:10]:
        assert canonicalize_node_meta(batch_res[gid]) == canonicalize_node_meta(sql_backend.get_node_metadata(gid))

    # Also verify non-RAP lookup (by unique MSU ID and unique identifier)
    alt_rec = neo_session.run(
        """
        MATCH (n:Gene)
        WHERE n.msu_id IS NOT NULL AND n.msu_id <> '.' AND n.identifier IS NOT NULL AND n.identifier <> n.id
        WITH n.msu_id AS msu, collect(n.id) AS gids
        WHERE size(gids) = 1
        RETURN msu, gids[0] AS gid
        LIMIT 5
        """
    )
    alt_checked = 0
    for rec in alt_rec:
        msu = rec["msu"]
        neo_meta = canonicalize_node_meta(neo_session.run(NEO4J_NODE_QUERY, nodeId=msu).single()["metadata"])
        sql_meta = canonicalize_node_meta(sql_backend.get_node_metadata(msu))
        assert neo_meta == sql_meta, f"MSU lookup mismatch for {msu}"
        alt_checked += 1

    print(f"      PASS {len(test_ids)}/50+ node/:id exact JSON matches (+ {alt_checked} MSU fallback lookups + batch)")


def verify_regulates_and_binds(
    neo_session,
    sql_backend: SQLiteBackend,
    rng: random.Random,
    n_pairs: int,
) -> None:
    print(f"[3/5] Verifying edges/regulates parity ({n_pairs}+ mixed pairs)...")

    half = n_pairs // 2
    # Sample regulated coexpression pairs
    reg_sample = list(
        neo_session.run(
            """
            MATCH (a:Gene)-[:INTERACTS_WITH]->(b:Gene)
            WHERE (a)-[:REGULATES]->(b) OR (b)-[:REGULATES]->(a)
            RETURN a.id AS s, b.id AS t
            LIMIT 2000
            """
        )
    )
    # Sample bidirectional regulated pairs (TF <-> TF)
    bidir_sample = list(
        neo_session.run(
            """
            MATCH (a:Gene)-[:INTERACTS_WITH]->(b:Gene)
            WHERE (a)-[:REGULATES]->(b) AND (b)-[:REGULATES]->(a)
            RETURN a.id AS s, b.id AS t
            LIMIT 20
            """
        )
    )
    # Sample non-regulated coexpression pairs (including TF-involving ones)
    nonreg_sample = list(
        neo_session.run(
            """
            MATCH (a:Gene)-[:INTERACTS_WITH]->(b:Gene)
            WHERE NOT (a)-[:REGULATES]->(b) AND NOT (b)-[:REGULATES]->(a)
            RETURN a.id AS s, b.id AS t
            LIMIT 2000
            """
        )
    )
    # Sample self-loop regulated TFs
    selfloop_sample = list(
        neo_session.run(
            """
            MATCH (a:Gene)-[:REGULATES]->(a)
            RETURN a.id AS s, a.id AS t
            LIMIT 5
            """
        )
    )

    pairs: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def add_pairs(recs, count: int) -> None:
        pool = [{"s": r["s"], "t": r["t"]} for r in recs]
        rng.shuffle(pool)
        for p in pool:
            key = (p["s"], p["t"])
            if key not in seen:
                seen.add(key)
                pairs.append(p)
                if len(seen) >= count:
                    break

    add_pairs(bidir_sample, min(10, len(bidir_sample)))
    add_pairs(selfloop_sample, len(seen) + min(5, len(selfloop_sample)))
    add_pairs(reg_sample, len(seen) + half)
    add_pairs(nonreg_sample, len(seen) + half)

    neo_reg_recs = list(neo_session.run(NEO4J_REGULATES_QUERY, pairs=pairs))
    neo_map = {
        (r["original_s"], r["original_t"]): sorted(
            [(d["src"], d["tgt"]) for d in r["directions"]]
        )
        for r in neo_reg_recs
    }

    sql_res = sql_backend.check_regulates(pairs)
    sql_map = {
        (e["original_s"], e["original_t"]): sorted(
            [(d["src"], d["tgt"]) for d in e["directions"]]
        )
        for e in sql_res["edges"]
    }

    assert neo_map == sql_map, (
        f"Regulates mismatch!\n"
        f"  Only in Neo4j:  {set(neo_map) - set(sql_map)}\n"
        f"  Only in SQLite: {set(sql_map) - set(neo_map)}"
    )
    bidir_verified = sum(1 for dirs in sql_map.values() if len(dirs) == 2)
    print(
        f"      PASS {len(pairs)} edge pairs verified "
        f"({len(sql_map)} regulated, {bidir_verified} bidirectional, {len(pairs) - len(sql_map)} non-regulated)"
    )

    # Step 4: Verify edges/binds for every directed regulatory pair + 20 negative pairs
    print("[4/5] Verifying edges/binds parity (directed regulatory + negative pairs)...")
    directed_pairs: list[tuple[str, str]] = []
    for dirs in sql_map.values():
        for src, tgt in dirs:
            directed_pairs.append((src, tgt))
    # Add 20 non-regulated pairs to assert empty binds
    neg_pairs = [(p["s"], p["t"]) for p in pairs if (p["s"], p["t"]) not in sql_map][:20]
    all_bind_checks = list(dict.fromkeys(directed_pairs + neg_pairs))

    total_events_verified = 0
    for src, tgt in all_bind_checks:
        neo_binds = [dict(r) for r in neo_session.run(NEO4J_BINDS_QUERY, source=src, target=tgt)]
        sql_binds = sql_backend.get_binds(src, tgt)["binds"]
        assert binds_equal(neo_binds, sql_binds), (
            f"Binds mismatch for {src}->{tgt}: Neo4j count={len(neo_binds)} vs SQLite count={len(sql_binds)}\n"
            f"  Neo4j sample:  {canonicalize_binds(neo_binds)[:2]}\n"
            f"  SQLite sample: {canonicalize_binds(sql_binds)[:2]}"
        )
        total_events_verified += len(sql_binds)

    print(
        f"      PASS {len(all_bind_checks)} directed pairs verified "
        f"({total_events_verified:,} individual binding events 100% identical)"
    )


def run_benchmarks(neo_session, conn: sqlite3.Connection, sql_backend: SQLiteBackend, rng: random.Random) -> None:
    print("[5/5] Running SQLite latency benchmarks...")

    # 1. Startup gene index load (all 46,036 rows without metadata_json)
    t0 = time.perf_counter()
    index_rows = conn.execute(
        "SELECT int_id, id, msu_id, symbol, identifier, original_type FROM genes"
    ).fetchall()
    t_index = (time.perf_counter() - t0) * 1000

    # 2. Single node lookup (average over 100 random genes)
    sample_500 = rng.sample(list(sql_backend.id_to_int.keys()), 500)
    t0 = time.perf_counter()
    for gid in sample_500[:100]:
        _ = sql_backend.get_node_metadata(gid)
    t_single_avg = ((time.perf_counter() - t0) * 1000) / 100

    # 3. Batch node lookup (500 genes)
    t0 = time.perf_counter()
    _ = sql_backend.get_nodes_metadata_batch(sample_500)
    t_batch_500 = (time.perf_counter() - t0) * 1000

    # 4. Realistic 1,000-edge check_regulates (sampled from INTERACTS_WITH)
    sample_edges = [
        {"s": r["s"], "t": r["t"]}
        for r in neo_session.run(
            "MATCH (a:Gene)-[:INTERACTS_WITH]->(b:Gene) RETURN a.id AS s, b.id AS t LIMIT 1000"
        )
    ]
    t0 = time.perf_counter()
    reg_out = sql_backend.check_regulates(sample_edges)
    t_reg_1000 = (time.perf_counter() - t0) * 1000

    # 5. Single get_binds lookup (average over regulated edges found)
    reg_dirs = [d for e in reg_out["edges"] for d in e["directions"]][:50]
    t_binds_avg = 0.0
    if reg_dirs:
        t0 = time.perf_counter()
        for d in reg_dirs:
            _ = sql_backend.get_binds(d["src"], d["tgt"])
        t_binds_avg = ((time.perf_counter() - t0) * 1000) / len(reg_dirs)

    print(f"      Startup gene index load ({len(index_rows):,} rows): {t_index:.1f} ms")
    print(f"      Single get_node_metadata avg (100x):       {t_single_avg:.3f} ms")
    print(f"      Batch get_nodes_metadata_batch (500x):     {t_batch_500:.1f} ms")
    print(
        f"      check_regulates (1,000 edges -> {len(reg_out['edges'])} hits): "
        f"{t_reg_1000:.1f} ms"
    )
    print(f"      Single get_binds avg ({len(reg_dirs)}x):             {t_binds_avg:.3f} ms")


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    load_env_file(repo_root / "server" / ".env")

    parser = argparse.ArgumentParser(description="Verify 100% Neo4j vs SQLite parity for Rice2Net.")
    parser.add_argument(
        "--db",
        type=Path,
        default=repo_root / "desktop_data" / "rice2net.db",
        help="Path to combined SQLite DB (default: desktop_data/rice2net.db)",
    )
    parser.add_argument(
        "--genes",
        type=int,
        default=50,
        help="Number of random genes to verify (default: 50)",
    )
    parser.add_argument(
        "--pairs",
        type=int,
        default=100,
        help="Number of edge pairs to verify (default: 100)",
    )
    parser.add_argument("--seed", type=int, default=42, help="Random seed (default: 42)")
    args = parser.parse_args()

    db_path: Path = args.db.resolve()
    if not db_path.is_file():
        print(f"ERROR: SQLite DB not found: {db_path}", file=sys.stderr)
        sys.exit(1)

    uri = os.getenv("NEO4J_URI", "bolt://127.0.0.1:7687")
    user = os.getenv("NEO4J_USER", "neo4j")
    password = os.getenv("NEO4J_PASSWORD", "neo4j123")

    rng = random.Random(args.seed)
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    driver = GraphDatabase.driver(uri, auth=(user, password))
    try:
        sql_backend = SQLiteBackend(conn)
        with driver.session() as neo_session:
            verify_counts(neo_session, conn, db_path.parent)
            verify_node_metadata(neo_session, sql_backend, rng, args.genes)
            verify_regulates_and_binds(neo_session, sql_backend, rng, args.pairs)
            run_benchmarks(neo_session, conn, sql_backend, rng)
    finally:
        driver.close()
        conn.close()

    print("\nALL PARITY CHECKS PASSED (100% Neo4j == SQLite).")


if __name__ == "__main__":
    main()
