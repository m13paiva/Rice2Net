#!/usr/bin/env python3
"""
export_neo4j_to_sqlite.py

Exports the read-only Rice2Net knowledge graph from Neo4j into compact,
indexed SQLite database(s) designed for the offline Tauri desktop app:

  1. rice_metadata.db  — 46,036 rice genes + pre-serialized metadata_json
                         matching GET /api/network/node/:id (~30 MB)
  2. rice_motifs.db    — 501 motifs + 984 TF->Motif links + 11.58M promoter
                         binding events (WITHOUT ROWID, sorted PK) using the
                         exact same deterministic gene int_id mapping
  3. rice2net.db       — Combined all-in-one database containing all tables

The 10.66M redundant REGULATES edges are dropped completely because
(Gene A)-[:REGULATES]->(Gene B) is 100% equivalent to
(Gene A)-[:HAS_MOTIF]->(:Motif)-[:BINDS]->(Gene B).

Usage:
  python tools/export_neo4j_to_sqlite.py [--out-dir desktop_data] [--mode all|combined|split] [--gzip-motifs]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from neo4j import GraphDatabase


SCHEMA_VERSION = "1.0.0"

METADATA_SCHEMA_SQL = """
CREATE TABLE db_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE genes (
    int_id        INTEGER PRIMARY KEY,
    id            TEXT UNIQUE NOT NULL,
    msu_id        TEXT,
    symbol        TEXT,
    identifier    TEXT,
    original_type TEXT,
    metadata_json TEXT NOT NULL
);
"""

METADATA_INDEXES_SQL = """
CREATE INDEX idx_genes_msu    ON genes(msu_id);
CREATE INDEX idx_genes_symbol ON genes(symbol);
CREATE INDEX idx_genes_ident  ON genes(identifier);
"""

MOTIFS_SCHEMA_SQL = """
CREATE TABLE db_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE motifs (
    int_id   INTEGER PRIMARY KEY,
    motif_id TEXT UNIQUE NOT NULL,
    source   TEXT
);

CREATE TABLE has_motif (
    tf_gene_int_id INTEGER NOT NULL,
    motif_int_id   INTEGER NOT NULL,
    PRIMARY KEY (tf_gene_int_id, motif_int_id)
) WITHOUT ROWID;

CREATE TABLE binds (
    motif_int_id       INTEGER NOT NULL,
    target_gene_int_id INTEGER NOT NULL,
    bind_idx           INTEGER NOT NULL,
    occurrence         INTEGER,
    start              INTEGER,
    stop               INTEGER,
    strand             TEXT,
    score              REAL,
    p_value            REAL,
    q_value            REAL,
    matched_sequence   TEXT,
    PRIMARY KEY (motif_int_id, target_gene_int_id, bind_idx)
) WITHOUT ROWID;
"""


def load_env_file(env_path: Path) -> None:
    """Load key=value pairs from server/.env without requiring extra deps."""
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


def open_bulk_sqlite(db_path: Path) -> sqlite3.Connection:
    if db_path.exists():
        db_path.unlink()
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA page_size = 4096;")
    conn.execute("PRAGMA synchronous = OFF;")
    conn.execute("PRAGMA journal_mode = MEMORY;")
    conn.execute("PRAGMA temp_store = MEMORY;")
    conn.execute("PRAGMA cache_size = -131072;")  # ~128 MB page cache
    return conn


def finalize_sqlite(conn: sqlite3.Connection) -> None:
    """Analyze, optimize, reset to standard journal mode, and VACUUM for read-only delivery."""
    conn.execute("ANALYZE;")
    conn.execute("PRAGMA optimize;")
    conn.commit()
    conn.execute("PRAGMA journal_mode = DELETE;")
    conn.execute("PRAGMA synchronous = FULL;")
    conn.execute("VACUUM;")
    conn.commit()


def fetch_gene_annotations(session) -> tuple[list[dict[str, Any]], dict[str, int], str]:
    """
    Fetch all 46,036 genes and all linked annotation tables in bulk from Neo4j,
    assembling exact GET /api/network/node/:id JSON payloads in memory.
    """
    t0 = time.perf_counter()
    print("[1/4] Fetching Gene nodes and functional annotations from Neo4j...")

    # 1. Base Gene properties
    genes_by_id: dict[str, dict[str, Any]] = {}
    res = session.run(
        """
        MATCH (n:Gene)
        RETURN n.id AS id,
               n.symbol AS symbol,
               n.msu_id AS msu_id,
               n.identifier AS identifier,
               n.deg AS deg,
               n.type AS type,
               n.full_name AS full_name,
               n.kegg_gene AS kegg_gene,
               n.tf_id AS tf_id
        """
    )
    for rec in res:
        gid = rec["id"]
        genes_by_id[gid] = {
            "id": gid,
            "symbol": rec["symbol"],
            "msu_id": rec["msu_id"],
            "identifier": rec["identifier"],
            "deg": to_py_int(rec["deg"]),
            "type": rec["type"],
            "full_name": rec["full_name"],
            "kegg_gene": rec["kegg_gene"],
            "tf_id": rec["tf_id"],
        }

    sorted_gene_ids = sorted(genes_by_id.keys())
    gene_int_id = {gid: idx for idx, gid in enumerate(sorted_gene_ids, start=1)}
    gene_id_sha256 = hashlib.sha256("\n".join(sorted_gene_ids).encode("utf-8")).hexdigest()
    print(f"      Loaded {len(sorted_gene_ids):,} Gene nodes ({time.perf_counter() - t0:.2f}s)")

    # 2. KEGG Pathways
    pathways_by_gene: dict[str, set[tuple[str, Any]]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:IN_PATHWAY]->(p:Pathway) WHERE p.id IS NOT NULL RETURN n.id AS gid, p.id AS code, p.name AS name"
    ):
        pathways_by_gene[rec["gid"]].add((rec["code"], rec["name"]))

    # 3. TF Families
    families_by_gene: dict[str, set[str]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:BELONGS_TO_FAMILY]->(f:TFFamily) WHERE f.name IS NOT NULL RETURN n.id AS gid, f.name AS family"
    ):
        families_by_gene[rec["gid"]].add(rec["family"])

    # 4. GO Terms
    gos_by_gene: dict[str, set[tuple[str, Any, Any]]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:HAS_GO_TERM]->(g:GOTerm) WHERE g.id IS NOT NULL RETURN n.id AS gid, g.id AS id, g.name AS name, g.domain AS domain"
    ):
        gos_by_gene[rec["gid"]].add((rec["id"], rec["name"], rec["domain"]))

    # 5. MapMan forest + gene assignments
    mapman_nodes: dict[str, dict[str, Any]] = {}
    for rec in session.run(
        "MATCH (m:MapMan) RETURN elementId(m) AS eid, m.bincode AS bincode, m.name AS name"
    ):
        mapman_nodes[rec["eid"]] = {"bincode": rec["bincode"], "name": rec["name"]}

    mapman_parents: dict[str, list[str]] = defaultdict(list)
    for rec in session.run(
        "MATCH (c:MapMan)-[:SUBCATEGORY_OF]->(p:MapMan) RETURN elementId(c) AS cid, elementId(p) AS pid"
    ):
        mapman_parents[rec["cid"]].append(rec["pid"])

    # Precompute all leaf->root paths for each MapMan node
    mapman_paths_cache: dict[str, list[tuple[tuple[Any, Any], ...]]] = {}

    def get_paths_to_roots(eid: str, visiting: set[str] | None = None) -> list[tuple[tuple[Any, Any], ...]]:
        if eid in mapman_paths_cache:
            return mapman_paths_cache[eid]
        if visiting is None:
            visiting = set()
        if eid in visiting:
            return []
        visiting.add(eid)
        node_info = mapman_nodes[eid]
        step = (node_info["bincode"], node_info["name"])
        parents = mapman_parents.get(eid)
        if not parents:
            paths = [(step,)]
        else:
            paths = []
            for pid in parents:
                for ppath in get_paths_to_roots(pid, visiting):
                    paths.append((step,) + ppath)
        visiting.remove(eid)
        mapman_paths_cache[eid] = paths
        return paths

    mapman_by_gene: dict[str, set[tuple[tuple[Any, Any], ...]]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:HAS_MAPMAN]->(m:MapMan) RETURN n.id AS gid, elementId(m) AS eid"
    ):
        for p in get_paths_to_roots(rec["eid"]):
            mapman_by_gene[rec["gid"]].add(p)

    # 6. UniProt entries
    uniprot_by_gene: dict[str, set[tuple[Any, Any, Any, Any, Any]]] = defaultdict(set)
    for rec in session.run(
        """
        MATCH (n:Gene)-[:HAS_UNIPROT]->(u:Uniprot)
        WHERE u.entry IS NOT NULL
        RETURN n.id AS gid,
               u.entry AS entry,
               u.entry_name AS entry_name,
               u.gene_names AS gene_names,
               u.protein_names AS protein_names,
               u.reviewed AS reviewed
        """
    ):
        uniprot_by_gene[rec["gid"]].add(
            (rec["entry"], rec["entry_name"], rec["gene_names"], rec["protein_names"], rec["reviewed"])
        )

    # 7. Motifs (for gene metadata JSON)
    motifs_by_gene: dict[str, set[tuple[str, Any]]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:HAS_MOTIF]->(m:Motif) WHERE m.id IS NOT NULL RETURN n.id AS gid, m.id AS id, m.source AS source"
    ):
        motifs_by_gene[rec["gid"]].add((rec["id"], rec["source"]))

    # 8. Clusters (currently 0 in DB, kept for exact schema parity)
    clusters_by_gene: dict[str, set[str]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:BELONGS_TO_CLUSTER]->(c:Cluster) WHERE c.name IS NOT NULL RETURN n.id AS gid, c.name AS name"
    ):
        clusters_by_gene[rec["gid"]].add(rec["name"])

    # Assemble pre-serialized gene rows in deterministic int_id order
    gene_rows: list[dict[str, Any]] = []
    for gid in sorted_gene_ids:
        g = genes_by_id[gid]

        pathways = [
            {"code": code, "name": name}
            for code, name in sorted(pathways_by_gene.get(gid, ()), key=lambda x: (x[0] or "", x[1] or ""))
        ]

        fams = sorted(families_by_gene.get(gid, ()))
        tf_id = g["tf_id"]
        if fams:
            tf_detail = [{"id": tf_id, "family": fam} for fam in fams]
            tf_families = fams
        elif tf_id is not None:
            tf_detail = [{"id": tf_id, "family": None}]
            tf_families = []
        else:
            tf_detail = []
            tf_families = []

        gos_sorted = sorted(
            gos_by_gene.get(gid, ()),
            key=lambda x: (x[0] or "", x[2] or "", x[1] or ""),
        )
        go_list = [{"id": go_id, "name": go_name, "domain": go_dom} for go_id, go_name, go_dom in gos_sorted]
        ontologies = [{"id": go_id, "name": go_name} for go_id, go_name, _ in gos_sorted]

        mm_paths = [
            [{"bincode": bc, "name": nm} for bc, nm in path]
            for path in sorted(
                mapman_by_gene.get(gid, ()),
                key=lambda p: tuple((bc or "", nm or "") for bc, nm in p),
            )
        ]

        uniprot_list = [
            {
                "entry": entry,
                "entry_name": entry_name,
                "gene_names": gene_names,
                "protein_names": protein_names,
                "reviewed": reviewed,
            }
            for entry, entry_name, gene_names, protein_names, reviewed in sorted(
                uniprot_by_gene.get(gid, ()),
                key=lambda x: (x[0] or "", x[1] or ""),
            )
        ]

        motif_list = [
            {"id": mid, "source": msrc}
            for mid, msrc in sorted(motifs_by_gene.get(gid, ()), key=lambda x: (x[0] or "", x[1] or ""))
        ]

        cluster_list = sorted(clusters_by_gene.get(gid, ()))

        metadata_obj = {
            "id": g["id"],
            "symbol": g["symbol"],
            "msu_id": g["msu_id"],
            "identifier": g["identifier"],
            "deg": g["deg"],
            "type": g["type"],
            "full_name": g["full_name"],
            "description": g["full_name"],
            "kegg_gene": g["kegg_gene"],
            "keggDetail": pathways,
            "pathways": pathways,
            "tfDetail": tf_detail,
            "tf_families": tf_families,
            "attributes": {"GO": go_list},
            "ontologies": ontologies,
            "mapmanPaths": mm_paths,
            "uniprotDetail": uniprot_list,
            "motifs": motif_list,
            "clusters": cluster_list,
        }

        gene_rows.append(
            {
                "int_id": gene_int_id[gid],
                "id": g["id"],
                "msu_id": g["msu_id"],
                "symbol": g["symbol"],
                "identifier": g["identifier"],
                "original_type": g["type"] or "Gene",
                "metadata_json": json.dumps(metadata_obj, ensure_ascii=False, separators=(",", ":")),
            }
        )

    print(
        f"      Assembled pre-serialized metadata JSON for {len(gene_rows):,} genes "
        f"({time.perf_counter() - t0:.2f}s)"
    )
    return gene_rows, gene_int_id, gene_id_sha256


def build_metadata_db(
    db_path: Path,
    gene_rows: list[dict[str, Any]],
    gene_id_sha256: str,
    exported_at: str,
) -> int:
    t0 = time.perf_counter()
    print(f"[2/4] Writing {db_path.name}...")
    conn = open_bulk_sqlite(db_path)
    try:
        conn.executescript(METADATA_SCHEMA_SQL)
        conn.executemany(
            """
            INSERT INTO genes (int_id, id, msu_id, symbol, identifier, original_type, metadata_json)
            VALUES (:int_id, :id, :msu_id, :symbol, :identifier, :original_type, :metadata_json)
            """,
            gene_rows,
        )
        conn.executescript(METADATA_INDEXES_SQL)
        conn.executemany(
            "INSERT INTO db_meta (key, value) VALUES (?, ?)",
            [
                ("schema_version", SCHEMA_VERSION),
                ("pack_type", "metadata"),
                ("exported_at", exported_at),
                ("gene_count", str(len(gene_rows))),
                ("gene_id_sha256", gene_id_sha256),
            ],
        )
        finalize_sqlite(conn)
    finally:
        conn.close()

    size = db_path.stat().st_size
    print(f"      Done: {db_path} ({fmt_mb(size)}) in {time.perf_counter() - t0:.2f}s")
    return size


def build_motifs_db(
    session,
    db_path: Path,
    gene_int_id: dict[str, int],
    gene_id_sha256: str,
    exported_at: str,
) -> tuple[int, dict[str, int]]:
    t0 = time.perf_counter()
    print(f"[3/4] Exporting motifs, has_motif, and BINDS into {db_path.name}...")

    # 1. Fetch all Motif nodes sorted deterministically by motif_id
    motif_records = list(
        session.run(
            "MATCH (m:Motif) RETURN elementId(m) AS eid, m.id AS id, m.source AS source ORDER BY m.id"
        )
    )
    motifs: list[tuple[int, str, Any, str]] = []
    motif_int_by_id: dict[str, int] = {}
    for idx, rec in enumerate(motif_records, start=1):
        mid = rec["id"]
        motif_int_by_id[mid] = idx
        motifs.append((idx, mid, rec["source"], rec["eid"]))

    # 2. Fetch all HAS_MOTIF relationships sorted by PK
    has_motif_set: set[tuple[int, int]] = set()
    for rec in session.run(
        "MATCH (g:Gene)-[:HAS_MOTIF]->(m:Motif) RETURN g.id AS gid, m.id AS mid"
    ):
        g_int = gene_int_id.get(rec["gid"])
        m_int = motif_int_by_id.get(rec["mid"])
        if g_int is not None and m_int is not None:
            has_motif_set.add((g_int, m_int))
    has_motif_rows = sorted(has_motif_set)

    conn = open_bulk_sqlite(db_path)
    total_binds = 0
    try:
        conn.executescript(MOTIFS_SCHEMA_SQL)
        conn.executemany(
            "INSERT INTO motifs (int_id, motif_id, source) VALUES (?, ?, ?)",
            [(m_int, mid, src) for m_int, mid, src, _ in motifs],
        )
        conn.executemany(
            "INSERT INTO has_motif (tf_gene_int_id, motif_int_id) VALUES (?, ?)",
            has_motif_rows,
        )
        conn.commit()

        # 3. Stream BINDS motif-by-motif in exact sorted PK order (motif_int_id, target_gene_int_id, bind_idx)
        #    so SQLite builds the WITHOUT ROWID B-tree sequentially with zero page splits and low RAM.
        insert_sql = """
            INSERT INTO binds (
                motif_int_id, target_gene_int_id, bind_idx,
                occurrence, start, stop, strand,
                score, p_value, q_value, matched_sequence
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        num_motifs = len(motifs)
        for idx, (m_int, mid, _src, eid) in enumerate(motifs, start=1):
            raw_rows = []
            res = session.run(
                """
                MATCH (m:Motif)-[b:BINDS]->(t:Gene)
                WHERE elementId(m) = $eid
                RETURN t.id AS target_id,
                       b.occurrence AS occurrence,
                       b.start AS start,
                       b.stop AS stop,
                       b.strand AS strand,
                       b.score AS score,
                       b.p_value AS p_value,
                       b.q_value AS q_value,
                       b.matched_sequence AS matched_sequence
                """,
                eid=eid,
            )
            for rec in res:
                t_int = gene_int_id.get(rec["target_id"])
                if t_int is None:
                    continue
                raw_rows.append(
                    (
                        t_int,
                        to_py_int(rec["start"]),
                        to_py_int(rec["stop"]),
                        rec["strand"],
                        to_py_float(rec["p_value"]),
                        to_py_float(rec["q_value"]),
                        to_py_float(rec["score"]),
                        to_py_int(rec["occurrence"]),
                        rec["matched_sequence"],
                    )
                )

            # Sort deterministically by target_gene_int_id, then binding coordinates/stats
            raw_rows.sort(
                key=lambda r: (
                    r[0],
                    r[1] if r[1] is not None else -1,
                    r[2] if r[2] is not None else -1,
                    r[3] or "",
                    r[4] if r[4] is not None else -1.0,
                    r[7] if r[7] is not None else -1,
                    r[8] or "",
                )
            )

            batch = []
            prev_t = -1
            bind_idx = 0
            for t_int, start, stop, strand, p_val, q_val, score, occ, seq in raw_rows:
                if t_int == prev_t:
                    bind_idx += 1
                else:
                    prev_t = t_int
                    bind_idx = 0
                batch.append((m_int, t_int, bind_idx, occ, start, stop, strand, score, p_val, q_val, seq))

            if batch:
                conn.executemany(insert_sql, batch)
                conn.commit()
                total_binds += len(batch)

            if idx % 25 == 0 or idx == num_motifs:
                elapsed = time.perf_counter() - t0
                print(
                    f"      Motifs: {idx:>3}/{num_motifs} | Binds inserted: {total_binds:>10,} | elapsed: {elapsed:.1f}s",
                    flush=True,
                )

        conn.executemany(
            "INSERT INTO db_meta (key, value) VALUES (?, ?)",
            [
                ("schema_version", SCHEMA_VERSION),
                ("pack_type", "motifs"),
                ("exported_at", exported_at),
                ("gene_count", str(len(gene_int_id))),
                ("gene_id_sha256", gene_id_sha256),
                ("motif_count", str(len(motifs))),
                ("has_motif_count", str(len(has_motif_rows))),
                ("binds_count", str(total_binds)),
            ],
        )
        print("      Running ANALYZE, PRAGMA optimize, and VACUUM on rice_motifs.db...", flush=True)
        finalize_sqlite(conn)
    finally:
        conn.close()

    size = db_path.stat().st_size
    counts = {
        "motifs": len(motifs),
        "has_motif": len(has_motif_rows),
        "binds": total_binds,
    }
    print(f"      Done: {db_path} ({fmt_mb(size)}) in {time.perf_counter() - t0:.2f}s")
    return size, counts


def build_combined_db(
    combined_path: Path,
    metadata_path: Path,
    motifs_path: Path,
    counts: dict[str, int],
    gene_id_sha256: str,
    exported_at: str,
) -> int:
    """
    Assemble the single all-in-one rice2net.db by cloning rice_motifs.db and
    attaching rice_metadata.db to copy the 46k genes table (avoids re-inserting 11.58M binds).
    """
    t0 = time.perf_counter()
    print(f"[4/4] Assembling combined {combined_path.name}...")
    if combined_path.exists():
        combined_path.unlink()
    shutil.copy2(motifs_path, combined_path)

    conn = sqlite3.connect(str(combined_path))
    try:
        conn.execute("PRAGMA synchronous = OFF;")
        conn.execute("PRAGMA journal_mode = MEMORY;")
        conn.execute("PRAGMA temp_store = MEMORY;")
        conn.execute("PRAGMA cache_size = -131072;")
        conn.execute(
            """
            CREATE TABLE genes (
                int_id        INTEGER PRIMARY KEY,
                id            TEXT UNIQUE NOT NULL,
                msu_id        TEXT,
                symbol        TEXT,
                identifier    TEXT,
                original_type TEXT,
                metadata_json TEXT NOT NULL
            );
            """
        )
        conn.execute("ATTACH DATABASE ? AS meta_src;", (str(metadata_path),))
        conn.execute(
            """
            INSERT INTO genes (int_id, id, msu_id, symbol, identifier, original_type, metadata_json)
            SELECT int_id, id, msu_id, symbol, identifier, original_type, metadata_json
            FROM meta_src.genes
            ORDER BY int_id;
            """
        )
        conn.commit()
        conn.execute("DETACH DATABASE meta_src;")
        conn.executescript(METADATA_INDEXES_SQL)
        conn.executemany(
            "INSERT OR REPLACE INTO db_meta (key, value) VALUES (?, ?)",
            [
                ("schema_version", SCHEMA_VERSION),
                ("pack_type", "combined"),
                ("exported_at", exported_at),
                ("gene_count", str(counts["genes"])),
                ("gene_id_sha256", gene_id_sha256),
                ("motif_count", str(counts["motifs"])),
                ("has_motif_count", str(counts["has_motif"])),
                ("binds_count", str(counts["binds"])),
            ],
        )
        print("      Running ANALYZE, PRAGMA optimize, and VACUUM on rice2net.db...", flush=True)
        finalize_sqlite(conn)
    finally:
        conn.close()

    size = combined_path.stat().st_size
    print(f"      Done: {combined_path} ({fmt_mb(size)}) in {time.perf_counter() - t0:.2f}s")
    return size


def gzip_file(src: Path, dst: Path, level: int = 6) -> int:
    t0 = time.perf_counter()
    print(f"      Compressing {src.name} -> {dst.name} (gzip level {level})...", flush=True)
    with src.open("rb") as f_in, gzip.open(dst, "wb", compresslevel=level) as f_out:
        shutil.copyfileobj(f_in, f_out, length=1024 * 1024)
    size = dst.stat().st_size
    print(f"      Wrote {dst} ({fmt_mb(size)}) in {time.perf_counter() - t0:.2f}s")
    return size


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    load_env_file(repo_root / "server" / ".env")

    parser = argparse.ArgumentParser(description="Export Rice2Net Neo4j database to compact SQLite files.")
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=repo_root / "desktop_data",
        help="Output directory for generated SQLite files (default: desktop_data/)",
    )
    parser.add_argument(
        "--mode",
        choices=("all", "split", "combined"),
        default="all",
        help="Generate split (rice_metadata.db + rice_motifs.db), combined (rice2net.db), or all (default: all)",
    )
    parser.add_argument(
        "--gzip-motifs",
        action="store_true",
        help="Also generate rice_motifs.db.gz (useful for measuring/uploading modular release pack)",
    )
    args = parser.parse_args()

    out_dir: Path = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    uri = os.getenv("NEO4J_URI", "bolt://127.0.0.1:7687")
    user = os.getenv("NEO4J_USER", "neo4j")
    password = os.getenv("NEO4J_PASSWORD", "neo4j123")

    t_start = time.perf_counter()
    exported_at = datetime.now(timezone.utc).isoformat()

    driver = GraphDatabase.driver(uri, auth=(user, password))
    try:
        with driver.session() as session:
            gene_rows, gene_int_id, gene_id_sha256 = fetch_gene_annotations(session)

            metadata_path = out_dir / "rice_metadata.db"
            motifs_path = out_dir / "rice_motifs.db"
            combined_path = out_dir / "rice2net.db"

            meta_size = build_metadata_db(metadata_path, gene_rows, gene_id_sha256, exported_at)
            motifs_size, motif_counts = build_motifs_db(
                session, motifs_path, gene_int_id, gene_id_sha256, exported_at
            )

            counts = {"genes": len(gene_rows), **motif_counts}
            combined_size = None
            if args.mode in ("all", "combined"):
                combined_size = build_combined_db(
                    combined_path, metadata_path, motifs_path, counts, gene_id_sha256, exported_at
                )

            motifs_gz_size = None
            if args.gzip_motifs:
                motifs_gz_size = gzip_file(motifs_path, out_dir / "rice_motifs.db.gz", level=6)

            if args.mode == "combined":
                metadata_path.unlink(missing_ok=True)
                motifs_path.unlink(missing_ok=True)
    finally:
        driver.close()

    total_elapsed = time.perf_counter() - t_start
    print("\n================ SQLite Export Summary ================")
    print(f"Total elapsed:       {total_elapsed:.1f}s")
    print(f"Genes exported:      {counts['genes']:,}")
    print(f"Motifs exported:     {counts['motifs']:,}")
    print(f"HAS_MOTIF exported:  {counts['has_motif']:,}")
    print(f"BINDS exported:      {counts['binds']:,}")
    print(f"Gene ID SHA-256:     {gene_id_sha256[:16]}...")
    if args.mode in ("all", "split"):
        print(f"rice_metadata.db:    {fmt_mb(meta_size)}")
        print(f"rice_motifs.db:      {fmt_mb(motifs_size)}")
    if motifs_gz_size is not None:
        print(f"rice_motifs.db.gz:   {fmt_mb(motifs_gz_size)}")
    if combined_size is not None:
        print(f"rice2net.db:         {fmt_mb(combined_size)}")
    print("=======================================================")


if __name__ == "__main__":
    main()
