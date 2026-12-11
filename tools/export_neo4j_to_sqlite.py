#!/usr/bin/env python3
"""
export_neo4j_to_sqlite.py (Schema v2.0.0 — Rice2Net v2.1.0 Parity)

Exports the read-only Rice2Net knowledge graph from Neo4j into three composable,
indexed SQLite packs sharing a deterministic sorted RAP-DB `gene_int_id` mapping
(verified across packs via `gene_id_sha256` in `db_meta`):

  1. rice_metadata.db         — Core pack (bundled directly in Tauri installer):
                                • 46,036 genes + aliases (incl. tf_id) + v2.1.0 pre-serialized metadata_json
                                • Pre-propagated genome-wide ORA tables (`ora_terms`, `ora_term_genes`)
                                  across GO:BP/MF/CC (IS_A/PART_OF true-path DAG), MapMan (excl. bin 35), KEGG
  2. rice_motifs.db(.gz)      — Regulatory pack (`.db.gz` bundled in installer, auto-extracted on 1st launch):
                                • 501 motifs WITH `pwm` JSON matrices for inline SVG sequence logos & TSV exports
                                • 984 TF->Motif links (`has_motif`)
                                • 11,583,032 promoter binding events (`binds`, WITHOUT ROWID)
  3. rice_coexpression.db(.gz)— Optional extra pack (1-click in-app download or offline import):
                                • All 1,556,409 signed `z >= 1.0` INTERACTS_WITH edges (covering reverse index)
                                • All 46,036 gene layout coordinates (21,169 connected x/y/deg)
                                • 14 precomputed `Cluster` nodes + `BELONGS_TO_CLUSTER` + 2,270 `ENRICHED_IN` ORA edges

Also writes `packs-manifest.json` with byte sizes, row counts, and SHA-256 checksums for
both uncompressed `.db` and compressed `.db.gz` files.

The 10.66M redundant REGULATES edges are dropped completely because
(Gene A)-[:REGULATES]->(Gene B) with motif source flags is 100% equivalent to
(Gene A)-[:HAS_MOTIF]->(m:Motif)-[:BINDS]->(Gene B) filtered by `m.source`.

Usage:
  python tools/export_neo4j_to_sqlite.py [--out-dir desktop_data] [--packs all|metadata,motifs,coexpression] [--gzip-level 6] [--no-gzip]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from neo4j import GraphDatabase


SCHEMA_VERSION = "2.0.0"

GO_ROOT_TERMS = {
    "GO:0008150",  # biological_process
    "GO:0003674",  # molecular_function
    "GO:0005575",  # cellular_component
}

DOMAIN_TO_SOURCE = {
    "biological_process": "GO:BP",
    "molecular_function": "GO:MF",
    "cellular_component": "GO:CC",
    "GO:BP": "GO:BP",
    "GO:MF": "GO:MF",
    "GO:CC": "GO:CC",
}

ORA_SOURCES = ("GO:BP", "GO:MF", "GO:CC", "KEGG", "MapMan")

KEGG_SUFFIX_RE = re.compile(r"\s*-\s*Oryza sativa japonica.*$", re.IGNORECASE)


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
    tf_id         TEXT,
    original_type TEXT,
    deg           INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL
);

CREATE TABLE ora_terms (
    term_int_id INTEGER PRIMARY KEY,
    source      TEXT NOT NULL,
    term_id     TEXT NOT NULL,
    name        TEXT NOT NULL,
    UNIQUE(source, term_id)
);

CREATE TABLE ora_term_genes (
    term_int_id INTEGER NOT NULL,
    gene_int_id INTEGER NOT NULL,
    PRIMARY KEY (term_int_id, gene_int_id)
) WITHOUT ROWID;
"""

METADATA_INDEXES_SQL = """
CREATE INDEX idx_genes_msu      ON genes(msu_id);
CREATE INDEX idx_genes_symbol   ON genes(symbol);
CREATE INDEX idx_genes_ident    ON genes(identifier);
CREATE INDEX idx_genes_tf_id    ON genes(tf_id);
CREATE INDEX idx_ora_gene_terms ON ora_term_genes(gene_int_id, term_int_id);
"""

MOTIFS_SCHEMA_SQL = """
CREATE TABLE db_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE motifs (
    int_id   INTEGER PRIMARY KEY,
    motif_id TEXT UNIQUE NOT NULL,
    source   TEXT NOT NULL,
    pwm      TEXT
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

COEXPRESSION_SCHEMA_SQL = """
CREATE TABLE db_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE coexp_nodes (
    gene_int_id INTEGER PRIMARY KEY,
    x           REAL,
    y           REAL,
    deg         INTEGER NOT NULL DEFAULT 0,
    is_rogue    INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE coexp_edges (
    src_int_id INTEGER NOT NULL,
    tgt_int_id INTEGER NOT NULL,
    weight     REAL NOT NULL,
    z_score    REAL,
    sign       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (src_int_id, tgt_int_id)
) WITHOUT ROWID;

CREATE TABLE clusters (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    color           TEXT,
    ord             INTEGER NOT NULL,
    markov_time     REAL,
    pval_threshold  REAL,
    background_mode TEXT,
    annotated_only  INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;

CREATE TABLE cluster_genes (
    cluster_id  TEXT NOT NULL,
    gene_int_id INTEGER NOT NULL,
    PRIMARY KEY (cluster_id, gene_int_id)
) WITHOUT ROWID;

CREATE TABLE cluster_ora_terms (
    cluster_id      TEXT NOT NULL,
    source          TEXT NOT NULL,
    term_id         TEXT NOT NULL,
    term_name       TEXT NOT NULL,
    overlap         INTEGER NOT NULL,
    query_size      INTEGER NOT NULL,
    term_size       INTEGER NOT NULL,
    background_size INTEGER NOT NULL,
    fold            REAL NOT NULL,
    p_value         REAL NOT NULL,
    p_adj           REAL NOT NULL,
    PRIMARY KEY (cluster_id, source, term_id)
) WITHOUT ROWID;
"""

COEXPRESSION_INDEXES_SQL = """
CREATE INDEX idx_coexp_edges_tgt ON coexp_edges(tgt_int_id, src_int_id, z_score, weight, sign);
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


def clean_kegg_name(name: Any) -> str:
    if not name:
        return ""
    return KEGG_SUFFIX_RE.sub("", str(name)).strip()


def fmt_mb(n_bytes: int) -> str:
    return f"{n_bytes / (1024 * 1024):.2f} MB"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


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


def gzip_file(src: Path, dst: Path, level: int = 6) -> int:
    t0 = time.perf_counter()
    print(f"      Compressing {src.name} -> {dst.name} (gzip level {level})...", flush=True)
    with src.open("rb") as f_in, gzip.open(dst, "wb", compresslevel=level) as f_out:
        shutil.copyfileobj(f_in, f_out, length=1024 * 1024)
    size = dst.stat().st_size
    print(f"      Wrote {dst.name} ({fmt_mb(size)}) in {time.perf_counter() - t0:.2f}s", flush=True)
    return size


def fetch_gene_catalog_and_annotations(
    session,
    need_full_metadata: bool,
) -> tuple[
    dict[str, int],
    str,
    list[dict[str, Any]],
    list[tuple[int, float | None, float | None, int, int]],
    list[tuple[int, str, str, str]],
    list[tuple[int, int]],
    dict[str, Any],
]:
    """
    Fetch canonical Gene index (all 46,036 genes in deterministic sorted RAP-DB order)
    and optionally full node metadata JSON + pre-propagated ORA annotation tables.
    """
    t0 = time.perf_counter()
    print("[Step 1] Fetching Gene catalog from Neo4j...", flush=True)

    genes_by_id: dict[str, dict[str, Any]] = {}
    for rec in session.run(
        """
        MATCH (n:Gene)
        RETURN n.id AS id,
               n.symbol AS symbol,
               n.msu_id AS msu_id,
               n.identifier AS identifier,
               n.x AS x,
               n.y AS y,
               n.deg AS deg,
               n.type AS type,
               n.full_name AS full_name,
               n.kegg_gene AS kegg_gene,
               n.tf_id AS tf_id
        """
    ):
        gid = rec["id"]
        if not gid:
            continue
        gid = str(gid).strip()
        genes_by_id[gid] = {
            "id": gid,
            "symbol": rec["symbol"],
            "msu_id": rec["msu_id"],
            "identifier": rec["identifier"],
            "x": to_py_float(rec["x"]),
            "y": to_py_float(rec["y"]),
            "deg": to_py_int(rec["deg"]),
            "type": rec["type"],
            "full_name": rec["full_name"],
            "kegg_gene": rec["kegg_gene"],
            "tf_id": rec["tf_id"],
        }

    sorted_gene_ids = sorted(genes_by_id.keys())
    gene_int_id = {gid: idx for idx, gid in enumerate(sorted_gene_ids, start=1)}
    gene_id_sha256 = hashlib.sha256("\n".join(sorted_gene_ids).encode("utf-8")).hexdigest()

    coexp_node_rows: list[tuple[int, float | None, float | None, int, int]] = []
    connected_genes = 0
    for gid in sorted_gene_ids:
        g = genes_by_id[gid]
        x = g["x"]
        y = g["y"]
        deg = g["deg"] if g["deg"] is not None else 0
        is_rogue = 1 if (x is None or y is None) else 0
        if deg > 0:
            connected_genes += 1
        coexp_node_rows.append((gene_int_id[gid], x, y, deg, is_rogue))

    print(
        f"         Loaded {len(sorted_gene_ids):,} genes ({connected_genes:,} connected, "
        f"sha256={gene_id_sha256[:12]}...) in {time.perf_counter() - t0:.2f}s",
        flush=True,
    )

    if not need_full_metadata:
        return gene_int_id, gene_id_sha256, [], coexp_node_rows, [], [], {"connected_genes": connected_genes}

    # --- Full node metadata annotations + pre-propagated ORA tables ---
    t_meta = time.perf_counter()
    print("         Fetching functional annotations, GO DAG, MapMan, KEGG, UniProt, Motifs & Clusters...", flush=True)

    # 1. KEGG Pathways
    pathways_by_gene: dict[str, set[tuple[str, Any]]] = defaultdict(set)
    kegg_ora_links: list[tuple[str, str, str]] = []
    for rec in session.run(
        """
        MATCH (n:Gene)-[:IN_PATHWAY]->(p:Pathway)
        WHERE p.id IS NOT NULL
        RETURN n.id AS gid, p.id AS code, p.name AS name, coalesce(p.name, p.title) AS ora_name
        """
    ):
        gid = rec["gid"]
        code = rec["code"]
        pathways_by_gene[gid].add((code, rec["name"]))
        kegg_ora_links.append((gid, str(code), clean_kegg_name(rec["ora_name"]) or str(code)))

    # 2. TF Families
    families_by_gene: dict[str, set[str]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:BELONGS_TO_FAMILY]->(f:TFFamily) WHERE f.name IS NOT NULL RETURN n.id AS gid, f.name AS family"
    ):
        families_by_gene[rec["gid"]].add(rec["family"])

    # 3. GO Terms + GO DAG (IS_A / PART_OF)
    go_meta: dict[str, tuple[str, str | None]] = {}
    for rec in session.run("MATCH (t:GOTerm) WHERE t.id IS NOT NULL RETURN t.id AS id, t.name AS name, t.domain AS domain"):
        tid = rec["id"]
        go_meta[tid] = (rec["name"] or tid, DOMAIN_TO_SOURCE.get(rec["domain"]))

    go_parents: dict[str, list[str]] = defaultdict(list)
    go_dag_edge_count = 0
    for rec in session.run("MATCH (c:GOTerm)-[:IS_A|PART_OF]->(p:GOTerm) RETURN c.id AS child, p.id AS parent"):
        go_dag_edge_count += 1
        child = rec["child"]
        parent = rec["parent"]
        if child and parent and parent not in GO_ROOT_TERMS:
            go_parents[child].append(parent)

    go_ancestors_memo: dict[str, list[str]] = {}

    def get_go_ancestors(term_id: str) -> list[str]:
        if term_id in go_ancestors_memo:
            return go_ancestors_memo[term_id]
        visited: set[str] = set()
        stack = [term_id]
        while stack:
            curr = stack.pop()
            for p in go_parents.get(curr, ()):
                if p in GO_ROOT_TERMS or p in visited:
                    continue
                visited.add(p)
                stack.append(p)
        out = sorted(visited)
        go_ancestors_memo[term_id] = out
        return out

    gos_by_gene: dict[str, set[tuple[str, Any, Any]]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:HAS_GO_TERM]->(g:GOTerm) WHERE g.id IS NOT NULL RETURN n.id AS gid, g.id AS id, g.name AS name, g.domain AS domain"
    ):
        gos_by_gene[rec["gid"]].add((rec["id"], rec["name"], rec["domain"]))

    # 4. MapMan forest + gene assignments
    mapman_nodes: dict[str, dict[str, Any]] = {}
    for rec in session.run("MATCH (m:MapMan) RETURN elementId(m) AS eid, m.bincode AS bincode, m.name AS name"):
        mapman_nodes[rec["eid"]] = {"bincode": rec["bincode"], "name": rec["name"]}

    mapman_parents: dict[str, list[str]] = defaultdict(list)
    for rec in session.run("MATCH (c:MapMan)-[:SUBCATEGORY_OF]->(p:MapMan) RETURN elementId(c) AS cid, elementId(p) AS pid"):
        mapman_parents[rec["cid"]].append(rec["pid"])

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
    for rec in session.run("MATCH (n:Gene)-[:HAS_MAPMAN]->(m:MapMan) RETURN n.id AS gid, elementId(m) AS eid"):
        for p in get_paths_to_roots(rec["eid"]):
            mapman_by_gene[rec["gid"]].add(p)

    # 5. UniProt entries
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

    # 6. Motifs (for gene metadata JSON)
    motifs_by_gene: dict[str, set[tuple[str, Any]]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:HAS_MOTIF]->(m:Motif) WHERE m.id IS NOT NULL RETURN n.id AS gid, m.id AS id, m.source AS source"
    ):
        motifs_by_gene[rec["gid"]].add((rec["id"], rec["source"]))

    # 7. Clusters (for gene metadata JSON)
    clusters_by_gene: dict[str, set[str]] = defaultdict(set)
    for rec in session.run(
        "MATCH (n:Gene)-[:BELONGS_TO_CLUSTER]->(c:Cluster) WHERE c.name IS NOT NULL RETURN n.id AS gid, c.name AS name"
    ):
        clusters_by_gene[rec["gid"]].add(rec["name"])

    # --- Build pre-propagated ORA index matching server/community_discovery.js 100% ---
    ora_term_names: dict[tuple[str, str], str] = {}
    ora_term_genes_map: dict[tuple[str, str], set[int]] = defaultdict(set)

    def add_ora_link(source: str, gid: str, term_id: str, term_name: str | None) -> None:
        g_int = gene_int_id.get(gid)
        if g_int is None or not term_id:
            return
        key = (source, term_id)
        ora_term_genes_map[key].add(g_int)
        if key not in ora_term_names:
            ora_term_names[key] = term_name or term_id
        elif term_name and ora_term_names[key] == term_id:
            ora_term_names[key] = term_name

    # GO:BP, GO:MF, GO:CC with true-path DAG propagation
    for gid, go_entries in gos_by_gene.items():
        for term_id, _tname, _tdom in go_entries:
            if not term_id or term_id in GO_ROOT_TERMS:
                continue
            meta_name, source = go_meta.get(term_id, (term_id, None))
            if source:
                add_ora_link(source, gid, term_id, meta_name)
            for anc_id in get_go_ancestors(term_id):
                anc_name, anc_src = go_meta.get(anc_id, (anc_id, None))
                eff_src = anc_src or source
                if eff_src:
                    add_ora_link(eff_src, gid, anc_id, anc_name)

    # MapMan (hierarchical via SUBCATEGORY_OF; exclude bin 35 "not assigned")
    for gid, paths in mapman_by_gene.items():
        for path in paths:
            for bincode, name in path:
                if bincode is None:
                    continue
                code = str(bincode).strip()
                if not code or code == "35" or code.startswith("35."):
                    continue
                add_ora_link("MapMan", gid, code, str(name) if name else code)

    # KEGG pathways (cleaned names)
    for gid, code, cleaned_name in kegg_ora_links:
        add_ora_link("KEGG", gid, code, cleaned_name)

    # Assign deterministic sorted term_int_ids
    sorted_ora_keys = sorted(ora_term_genes_map.keys())
    ora_term_rows: list[tuple[int, str, str, str]] = []
    ora_link_rows: list[tuple[int, int]] = []
    ora_summary: dict[str, dict[str, int]] = {
        src: {"terms": 0, "links": 0, "annotated_genes": 0} for src in ORA_SOURCES
    }
    annotated_by_src: dict[str, set[int]] = {src: set() for src in ORA_SOURCES}

    for term_int_id, key in enumerate(sorted_ora_keys, start=1):
        src, tid = key
        ora_term_rows.append((term_int_id, src, tid, ora_term_names[key]))
        g_ints = sorted(ora_term_genes_map[key])
        ora_summary[src]["terms"] += 1
        ora_summary[src]["links"] += len(g_ints)
        annotated_by_src[src].update(g_ints)
        for g_int in g_ints:
            ora_link_rows.append((term_int_id, g_int))

    for src in ORA_SOURCES:
        ora_summary[src]["annotated_genes"] = len(annotated_by_src[src])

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
                "tf_id": g["tf_id"],
                "original_type": g["type"] or "Gene",
                "deg": g["deg"] if g["deg"] is not None else 0,
                "metadata_json": json.dumps(metadata_obj, ensure_ascii=False, separators=(",", ":")),
            }
        )

    extra_stats = {
        "connected_genes": connected_genes,
        "go_dag_edge_count": go_dag_edge_count,
        "ora_term_count": len(ora_term_rows),
        "ora_link_count": len(ora_link_rows),
        "ora_summary": ora_summary,
    }
    print(
        f"         Assembled {len(gene_rows):,} gene metadata blobs + "
        f"{len(ora_term_rows):,} ORA terms / {len(ora_link_rows):,} propagated links "
        f"(GO DAG edges={go_dag_edge_count:,}) in {time.perf_counter() - t_meta:.2f}s",
        flush=True,
    )
    return gene_int_id, gene_id_sha256, gene_rows, coexp_node_rows, ora_term_rows, ora_link_rows, extra_stats


def build_metadata_db(
    db_path: Path,
    gene_rows: list[dict[str, Any]],
    ora_term_rows: list[tuple[int, str, str, str]],
    ora_link_rows: list[tuple[int, int]],
    gene_id_sha256: str,
    extra_stats: dict[str, Any],
    exported_at: str,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    print(f"[Pack 1] Writing {db_path.name}...", flush=True)
    conn = open_bulk_sqlite(db_path)
    try:
        conn.executescript(METADATA_SCHEMA_SQL)
        conn.executemany(
            """
            INSERT INTO genes (
                int_id, id, msu_id, symbol, identifier, tf_id, original_type, deg, metadata_json
            )
            VALUES (
                :int_id, :id, :msu_id, :symbol, :identifier, :tf_id, :original_type, :deg, :metadata_json
            )
            """,
            gene_rows,
        )
        conn.executemany(
            "INSERT INTO ora_terms (term_int_id, source, term_id, name) VALUES (?, ?, ?, ?)",
            ora_term_rows,
        )
        conn.executemany(
            "INSERT INTO ora_term_genes (term_int_id, gene_int_id) VALUES (?, ?)",
            ora_link_rows,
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
                ("go_dag_propagated", "1" if extra_stats.get("go_dag_edge_count", 0) > 0 else "0"),
                ("go_dag_edge_count", str(extra_stats.get("go_dag_edge_count", 0))),
                ("ora_term_count", str(len(ora_term_rows))),
                ("ora_link_count", str(len(ora_link_rows))),
            ],
        )
        print("      Running ANALYZE, PRAGMA optimize, and VACUUM on rice_metadata.db...", flush=True)
        finalize_sqlite(conn)
    finally:
        conn.close()

    raw_bytes = db_path.stat().st_size
    raw_sha = sha256_file(db_path)
    print(
        f"      Done: {db_path.name} ({fmt_mb(raw_bytes)}, sha256={raw_sha[:12]}...) in {time.perf_counter() - t0:.2f}s",
        flush=True,
    )
    return {
        "filename": db_path.name,
        "raw_bytes": raw_bytes,
        "raw_sha256": raw_sha,
        "counts": {
            "genes": len(gene_rows),
            "ora_terms": len(ora_term_rows),
            "ora_term_genes": len(ora_link_rows),
            "go_dag_edges": extra_stats.get("go_dag_edge_count", 0),
            "ora_by_source": extra_stats.get("ora_summary", {}),
        },
    }


def build_motifs_db(
    session,
    db_path: Path,
    gene_int_id: dict[str, int],
    gene_id_sha256: str,
    exported_at: str,
    compress: bool,
    gzip_level: int,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    print(f"[Pack 2] Exporting motifs (with PWMs), has_motif, and BINDS into {db_path.name}...", flush=True)

    # 1. Fetch all Motif nodes sorted deterministically by motif_id (NOW INCLUDING pwm)
    motif_records = list(
        session.run(
            """
            MATCH (m:Motif)
            RETURN elementId(m) AS eid,
                   m.id AS id,
                   m.source AS source,
                   m.pwm AS pwm
            ORDER BY m.id
            """
        )
    )
    motifs: list[tuple[int, str, str, str | None, str]] = []
    motif_int_by_id: dict[str, int] = {}
    pwm_count = 0
    for idx, rec in enumerate(motif_records, start=1):
        mid = rec["id"]
        raw_pwm = rec["pwm"]
        if raw_pwm is None:
            pwm_str = None
        elif isinstance(raw_pwm, str):
            pwm_str = raw_pwm
            pwm_count += 1
        else:
            pwm_str = json.dumps(raw_pwm, separators=(",", ":"))
            pwm_count += 1
        motif_int_by_id[mid] = idx
        motifs.append((idx, mid, rec["source"] or "", pwm_str, rec["eid"]))

    # 2. Fetch all HAS_MOTIF relationships sorted by PK
    has_motif_set: set[tuple[int, int]] = set()
    for rec in session.run("MATCH (g:Gene)-[:HAS_MOTIF]->(m:Motif) RETURN g.id AS gid, m.id AS mid"):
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
            "INSERT INTO motifs (int_id, motif_id, source, pwm) VALUES (?, ?, ?, ?)",
            [(m_int, mid, src, pwm_str) for m_int, mid, src, pwm_str, _ in motifs],
        )
        conn.executemany(
            "INSERT INTO has_motif (tf_gene_int_id, motif_int_id) VALUES (?, ?)",
            has_motif_rows,
        )
        conn.commit()

        # 3. Stream BINDS motif-by-motif in exact sorted PK order (motif_int_id, target_gene_int_id, bind_idx)
        insert_sql = """
            INSERT INTO binds (
                motif_int_id, target_gene_int_id, bind_idx,
                occurrence, start, stop, strand,
                score, p_value, q_value, matched_sequence
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        num_motifs = len(motifs)
        for idx, (m_int, _mid, _src, _pwm, eid) in enumerate(motifs, start=1):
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
                ("motif_pwm_count", str(pwm_count)),
                ("has_motif_count", str(len(has_motif_rows))),
                ("binds_count", str(total_binds)),
            ],
        )
        print("      Running ANALYZE, PRAGMA optimize, and VACUUM on rice_motifs.db...", flush=True)
        finalize_sqlite(conn)
    finally:
        conn.close()

    raw_bytes = db_path.stat().st_size
    raw_sha = sha256_file(db_path)
    info: dict[str, Any] = {
        "filename": db_path.name,
        "raw_bytes": raw_bytes,
        "raw_sha256": raw_sha,
        "counts": {
            "motifs": len(motifs),
            "motifs_with_pwm": pwm_count,
            "has_motif": len(has_motif_rows),
            "binds": total_binds,
        },
    }

    if compress:
        gz_path = db_path.with_suffix(".db.gz")
        gz_bytes = gzip_file(db_path, gz_path, level=gzip_level)
        info["gz_filename"] = gz_path.name
        info["gz_bytes"] = gz_bytes
        info["gz_sha256"] = sha256_file(gz_path)

    print(
        f"      Done: {db_path.name} ({fmt_mb(raw_bytes)}, sha256={raw_sha[:12]}...) in {time.perf_counter() - t0:.2f}s",
        flush=True,
    )
    return info


def build_coexpression_db(
    session,
    db_path: Path,
    gene_int_id: dict[str, int],
    coexp_node_rows: list[tuple[int, float | None, float | None, int, int]],
    gene_id_sha256: str,
    connected_genes: int,
    exported_at: str,
    compress: bool,
    gzip_level: int,
) -> dict[str, Any]:
    """
    Exports the optional reference coexpression pack (`rice_coexpression.db` + `.db.gz`):
      - All 46,036 gene layout coordinates (21,169 connected x/y/deg)
      - All 1,556,409 signed INTERACTS_WITH edges (`z >= 1.0`, canonicalized `src < tgt`, covering reverse index)
      - All 14 precomputed `Cluster` nodes + `BELONGS_TO_CLUSTER` gene memberships + `ENRICHED_IN` ORA terms
    """
    t0 = time.perf_counter()
    print(f"[Pack 3] Exporting coexpression topology & precomputed clusters into {db_path.name}...", flush=True)

    # 1. Fetch all INTERACTS_WITH edges and canonicalize undirected (src_int < tgt_int)
    edge_rows: list[tuple[int, int, float, float | None, int]] = []
    pos_edges = 0
    neg_edges = 0
    raw_min_z: float | None = None
    raw_max_z: float | None = None

    for rec in session.run(
        """
        MATCH (s:Gene)-[r:INTERACTS_WITH]->(t:Gene)
        RETURN s.id AS s, t.id AS t, r.weight AS w, r.z_score AS z, r.sign AS sign
        """
    ):
        s_int = gene_int_id.get(rec["s"])
        t_int = gene_int_id.get(rec["t"])
        if s_int is None or t_int is None or s_int == t_int:
            continue
        if s_int > t_int:
            s_int, t_int = t_int, s_int
        w = to_py_float(rec["w"])
        if w is None:
            w = 1.0
        z = to_py_float(rec["z"])
        if z is not None and math.isfinite(z):
            if raw_min_z is None or z < raw_min_z:
                raw_min_z = z
            if raw_max_z is None or z > raw_max_z:
                raw_max_z = z
        else:
            z = None
        sign_str = rec["sign"]
        if sign_str == "+":
            sign_code = 1
            pos_edges += 1
        elif sign_str == "-":
            sign_code = -1
            neg_edges += 1
        else:
            sign_code = 0
        edge_rows.append((s_int, t_int, w, z, sign_code))

    # Sort in exact PK order (src_int_id, tgt_int_id) for optimal WITHOUT ROWID B-tree layout
    edge_rows.sort(key=lambda e: (e[0], e[1]))
    print(
        f"      Fetched & sorted {len(edge_rows):,} INTERACTS_WITH edges "
        f"(+: {pos_edges:,}, -: {neg_edges:,}) in {time.perf_counter() - t0:.2f}s",
        flush=True,
    )

    has_z_score = raw_min_z is not None and raw_max_z is not None
    if has_z_score:
        rounded_min = math.floor(raw_min_z * 100.0) / 100.0
        rounded_max = math.ceil(raw_max_z * 100.0) / 100.0
        min_z = rounded_min
        max_z = rounded_max if rounded_max > rounded_min else rounded_min + 0.01
        default_threshold = min(max_z, max(min_z, 1.0))
    else:
        min_z = 0.0
        max_z = 1.0
        default_threshold = 1.0

    # 2. Fetch precomputed Cluster nodes + BELONGS_TO_CLUSTER memberships
    cluster_rows: list[tuple[str, str, str | None, int, float | None, float | None, str | None, int]] = []
    cluster_gene_rows: list[tuple[str, int]] = []

    for idx, rec in enumerate(
        session.run(
            """
            MATCH (c:Cluster)<-[:BELONGS_TO_CLUSTER]-(g:Gene)
            RETURN c.id AS id,
                   c.name AS name,
                   c.color AS color,
                   c.order AS ord,
                   c.markov_time AS markov_time,
                   c.pval_threshold AS pval_threshold,
                   c.background_mode AS background_mode,
                   c.annotated_only AS annotated_only,
                   collect(g.id) AS genes
            ORDER BY coalesce(c.order, 9999), c.name
            """
        ),
        start=1,
    ):
        cid = str(rec["id"] or f"db_{idx}")
        cname = str(rec["name"] or cid)
        color = str(rec["color"]).strip() if rec["color"] is not None else None
        ord_val = to_py_int(rec["ord"])
        if ord_val is None:
            ord_val = idx
        mt = to_py_float(rec["markov_time"])
        pt = to_py_float(rec["pval_threshold"])
        bg_mode = str(rec["background_mode"]) if rec["background_mode"] is not None else "network"
        ao = 0 if rec["annotated_only"] is False else 1
        cluster_rows.append((cid, cname, color, ord_val, mt, pt, bg_mode, ao))

        g_ints = sorted({gene_int_id[gid] for gid in (rec["genes"] or []) if gid in gene_int_id})
        for g_int in g_ints:
            cluster_gene_rows.append((cid, g_int))

    cluster_gene_rows.sort()

    # 3. Fetch precomputed ENRICHED_IN ORA terms (exact parity with GET /api/network/clusters)
    cluster_ora_rows: list[tuple[str, str, str, str, int, int, int, int, float, float, float]] = []
    for rec in session.run(
        """
        MATCH (c:Cluster)-[r:ENRICHED_IN]->(t)
        RETURN c.id AS cluster_id,
               r.source AS source,
               coalesce(t.id, t.bincode) AS term_id,
               coalesce(t.name, t.title, t.id, t.bincode) AS term_name,
               r.overlap AS overlap,
               r.query_size AS query_size,
               r.term_size AS term_size,
               r.background_size AS background_size,
               r.fold AS fold,
               r.p_value AS p_value,
               r.p_adj AS p_adj
        """
    ):
        cid = str(rec["cluster_id"])
        src = str(rec["source"])
        tid = str(rec["term_id"])
        raw_tname = str(rec["term_name"] or tid)
        tname = clean_kegg_name(raw_tname) if src == "KEGG" else raw_tname
        cluster_ora_rows.append(
            (
                cid,
                src,
                tid,
                tname,
                int(rec["overlap"]),
                int(rec["query_size"]),
                int(rec["term_size"]),
                int(rec["background_size"]),
                float(rec["fold"]),
                float(rec["p_value"]),
                float(rec["p_adj"]),
            )
        )
    cluster_ora_rows.sort(key=lambda r: (r[0], r[1], r[2]))

    print(
        f"      Fetched {len(cluster_rows)} clusters, {len(cluster_gene_rows):,} BELONGS_TO_CLUSTER links, "
        f"{len(cluster_ora_rows):,} ENRICHED_IN ORA terms",
        flush=True,
    )

    conn = open_bulk_sqlite(db_path)
    try:
        conn.executescript(COEXPRESSION_SCHEMA_SQL)
        conn.executemany(
            "INSERT INTO coexp_nodes (gene_int_id, x, y, deg, is_rogue) VALUES (?, ?, ?, ?, ?)",
            coexp_node_rows,
        )
        conn.executemany(
            "INSERT INTO coexp_edges (src_int_id, tgt_int_id, weight, z_score, sign) VALUES (?, ?, ?, ?, ?)",
            edge_rows,
        )
        conn.executemany(
            """
            INSERT INTO clusters (
                id, name, color, ord, markov_time, pval_threshold, background_mode, annotated_only
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            cluster_rows,
        )
        conn.executemany(
            "INSERT INTO cluster_genes (cluster_id, gene_int_id) VALUES (?, ?)",
            cluster_gene_rows,
        )
        conn.executemany(
            """
            INSERT INTO cluster_ora_terms (
                cluster_id, source, term_id, term_name,
                overlap, query_size, term_size, background_size,
                fold, p_value, p_adj
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            cluster_ora_rows,
        )
        print("      Building covering reverse index on coexp_edges...", flush=True)
        conn.executescript(COEXPRESSION_INDEXES_SQL)
        conn.executemany(
            "INSERT INTO db_meta (key, value) VALUES (?, ?)",
            [
                ("schema_version", SCHEMA_VERSION),
                ("pack_type", "coexpression"),
                ("exported_at", exported_at),
                ("gene_count", str(len(gene_int_id))),
                ("gene_id_sha256", gene_id_sha256),
                ("connected_genes", str(connected_genes)),
                ("total_edges", str(len(edge_rows))),
                ("positive_edges", str(pos_edges)),
                ("negative_edges", str(neg_edges)),
                ("has_z_score", "1" if has_z_score else "0"),
                ("raw_min_z", "" if raw_min_z is None else repr(raw_min_z)),
                ("raw_max_z", "" if raw_max_z is None else repr(raw_max_z)),
                ("min_z", repr(min_z)),
                ("max_z", repr(max_z)),
                ("default_threshold", repr(default_threshold)),
                ("cluster_count", str(len(cluster_rows))),
                ("cluster_gene_count", str(len(cluster_gene_rows))),
                ("cluster_ora_term_count", str(len(cluster_ora_rows))),
            ],
        )
        print("      Running ANALYZE, PRAGMA optimize, and VACUUM on rice_coexpression.db...", flush=True)
        finalize_sqlite(conn)
    finally:
        conn.close()

    raw_bytes = db_path.stat().st_size
    raw_sha = sha256_file(db_path)
    info: dict[str, Any] = {
        "filename": db_path.name,
        "raw_bytes": raw_bytes,
        "raw_sha256": raw_sha,
        "counts": {
            "total_genes": len(gene_int_id),
            "connected_genes": connected_genes,
            "edges": len(edge_rows),
            "positive_edges": pos_edges,
            "negative_edges": neg_edges,
            "min_z": min_z,
            "max_z": max_z,
            "default_threshold": default_threshold,
            "clusters": len(cluster_rows),
            "cluster_genes": len(cluster_gene_rows),
            "cluster_ora_terms": len(cluster_ora_rows),
        },
    }

    if compress:
        gz_path = db_path.with_suffix(".db.gz")
        gz_bytes = gzip_file(db_path, gz_path, level=gzip_level)
        info["gz_filename"] = gz_path.name
        info["gz_bytes"] = gz_bytes
        info["gz_sha256"] = sha256_file(gz_path)

    print(
        f"      Done: {db_path.name} ({fmt_mb(raw_bytes)}, sha256={raw_sha[:12]}...) in {time.perf_counter() - t0:.2f}s",
        flush=True,
    )
    return info


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    load_env_file(repo_root / "server" / ".env")

    parser = argparse.ArgumentParser(
        description="Export Rice2Net v2.1.0 Neo4j database to Schema v2.0.0 SQLite packs."
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=repo_root / "desktop_data",
        help="Output directory for generated SQLite packs (default: desktop_data/)",
    )
    parser.add_argument(
        "--packs",
        type=str,
        default="all",
        help="Comma-separated packs to export: all, or subset of metadata,motifs,coexpression (default: all)",
    )
    parser.add_argument(
        "--gzip-level",
        type=int,
        default=6,
        choices=range(1, 10),
        help="Gzip compression level for .db.gz release packs (default: 6)",
    )
    parser.add_argument(
        "--no-gzip",
        action="store_true",
        help="Skip generating rice_motifs.db.gz and rice_coexpression.db.gz",
    )
    args = parser.parse_args()

    valid_packs = {"metadata", "motifs", "coexpression"}
    if args.packs.strip().lower() == "all":
        selected_packs = {"metadata", "motifs", "coexpression"}
    else:
        selected_packs = {p.strip().lower() for p in args.packs.split(",") if p.strip()}
        unknown = selected_packs - valid_packs
        if unknown:
            print(f"ERROR: Unknown packs: {sorted(unknown)}. Valid: {sorted(valid_packs)}", file=sys.stderr)
            sys.exit(1)

    out_dir: Path = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    uri = os.getenv("NEO4J_URI", "bolt://127.0.0.1:7687")
    user = os.getenv("NEO4J_USER", "neo4j")
    password = os.getenv("NEO4J_PASSWORD", "neo4j123")

    t_start = time.perf_counter()
    exported_at = datetime.now(timezone.utc).isoformat()
    compress = not args.no_gzip

    manifest_path = out_dir / "packs-manifest.json"
    manifest: dict[str, Any] = {}
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            manifest = {}
    manifest["schema_version"] = SCHEMA_VERSION
    manifest["exported_at"] = exported_at
    manifest.setdefault("packs", {})

    driver = GraphDatabase.driver(uri, auth=(user, password))
    try:
        with driver.session() as session:
            (
                gene_int_id,
                gene_id_sha256,
                gene_rows,
                coexp_node_rows,
                ora_term_rows,
                ora_link_rows,
                extra_stats,
            ) = fetch_gene_catalog_and_annotations(
                session,
                need_full_metadata=("metadata" in selected_packs),
            )
            manifest["gene_count"] = len(gene_int_id)
            manifest["gene_id_sha256"] = gene_id_sha256

            if "metadata" in selected_packs:
                manifest["packs"]["metadata"] = build_metadata_db(
                    out_dir / "rice_metadata.db",
                    gene_rows,
                    ora_term_rows,
                    ora_link_rows,
                    gene_id_sha256,
                    extra_stats,
                    exported_at,
                )

            if "motifs" in selected_packs:
                manifest["packs"]["motifs"] = build_motifs_db(
                    session,
                    out_dir / "rice_motifs.db",
                    gene_int_id,
                    gene_id_sha256,
                    exported_at,
                    compress=compress,
                    gzip_level=args.gzip_level,
                )

            if "coexpression" in selected_packs:
                manifest["packs"]["coexpression"] = build_coexpression_db(
                    session,
                    out_dir / "rice_coexpression.db",
                    gene_int_id,
                    coexp_node_rows,
                    gene_id_sha256,
                    extra_stats["connected_genes"],
                    exported_at,
                    compress=compress,
                    gzip_level=args.gzip_level,
                )
    finally:
        driver.close()

    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    total_elapsed = time.perf_counter() - t_start
    print("\n================ SQLite Schema v2.0.0 Export Summary ================")
    print(f"Total elapsed:          {total_elapsed:.1f}s")
    print(f"Gene ID SHA-256:        {gene_id_sha256[:16]}... ({len(gene_int_id):,} genes)")
    for pack_name in ("metadata", "motifs", "coexpression"):
        if pack_name not in manifest["packs"]:
            continue
        p = manifest["packs"][pack_name]
        line = f"  {p['filename']:24s} {fmt_mb(p['raw_bytes']):>10s}"
        if "gz_filename" in p:
            line += f"  |  {p['gz_filename']:27s} {fmt_mb(p['gz_bytes']):>10s}"
        print(line)
    print(f"Manifest written:       {manifest_path}")
    print("=====================================================================")


if __name__ == "__main__":
    main()
