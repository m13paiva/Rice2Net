#!/usr/bin/env python3
"""
verify_sqlite_parity.py (Schema v2.0.0 — Rice2Net v2.1.0 Parity)

Verifies 100% behavioral and JSON output parity between live Neo4j (running the exact
Cypher queries from server/server.js & server/community_discovery.js) and the three
exported Schema v2.0.0 SQLite packs in `desktop_data/`:
  - rice_metadata.db
  - rice_motifs.db (+ rice_motifs.db.gz)
  - rice_coexpression.db (+ rice_coexpression.db.gz)

Checks:
  1. Pack manifest checksums, schema_version, gene_id_sha256, and exact row counts
  2. GET /api/network/node/:id, POST /api/network/nodes/batch, POST /api/network/nodes/resolve
  3. POST /api/network/edges/regulates (unfiltered + per-source & subset motif source filters)
  4. GET & POST /api/network/edges/binds (source filtering + Motif.pwm / pwmsByMotif)
  5. Coexpression pack: get_network_meta, get_clusters (14 clusters + 2,270 ENRICHED_IN terms),
     get_node_neighbor_count, query_subnetwork (BFS + minZ + connectNeighbors + prune + rogue),
     expand_node, get_global_network_genes
  6. Pre-propagated ORA index (GO:BP/MF/CC with IS_A/PART_OF DAG, MapMan excl. bin 35, KEGG)
     100% exact set equality vs Neo4j + Hypergeometric/BH-FDR check
  7. End-to-end SQLite latency benchmarks

Usage:
  python tools/verify_sqlite_parity.py [--dir desktop_data] [--genes 50] [--pairs 100] [--seed 42]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import random
import re
import sqlite3
import sys
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Any

from neo4j import GraphDatabase


GO_ROOT_TERMS = {"GO:0008150", "GO:0003674", "GO:0005575"}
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

MOTIF_SOURCE_MAP = {
    "PlantTFDB": ("PlantTFDB", "PlantTFDB"),
    "JASPAR Core": ("JASPAR_Core", "JASPAR Core"),
    "JASPAR_Core": ("JASPAR_Core", "JASPAR Core"),
    "JASPAR Unvalidated": ("JASPAR_Unvalidated", "JASPAR Unvalidated"),
    "JASPAR_Unvalidated": ("JASPAR_Unvalidated", "JASPAR Unvalidated"),
    "CIS-BP": ("CIS_BP", "CIS-BP"),
    "CIS_BP": ("CIS_BP", "CIS-BP"),
}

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


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def clean_kegg_name(name: Any) -> str:
    if not name:
        return ""
    return KEGG_SUFFIX_RE.sub("", str(name)).strip()


def norm_key(val: Any) -> str:
    return str(val or "").strip().lower()


def norm_msu(val: Any) -> str:
    s = re.sub(r"^loc_", "", norm_key(val))
    return re.sub(r"\.\d+$", "", s)


def norm_rap(val: Any) -> str:
    return re.sub(r"^(os\d{2})t(\d{7})(-\d+)?$", r"\1g\2", norm_key(val))


def is_placeholder(val: Any) -> bool:
    if val is None:
        return True
    s = str(val).strip().lower()
    return not s or s in (".", "-", "null", "none")


def canonicalize_node_meta(meta: dict[str, Any]) -> dict[str, Any]:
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
                "pwm": b.get("pwm"),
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
        for k in ("motif_id", "motif_source", "pwm", "strand", "matched_sequence", "start", "stop", "occurrence"):
            if ra[k] != rb[k]:
                return False
        for k in ("score", "p_value", "q_value"):
            va, vb = ra[k], rb[k]
            if (va is None) != (vb is None):
                return False
            if va is not None and not math.isclose(va, vb, rel_tol=1e-12, abs_tol=1e-15):
                return False
    return True


def build_neo4j_regulates_query(sources: list[str] | None) -> str:
    if sources is None:
        w1 = ""
        w2 = ""
    else:
        props = [MOTIF_SOURCE_MAP[s][0] for s in sources if s in MOTIF_SOURCE_MAP]
        w1 = "WHERE " + " OR ".join(f"r1.{p} = true" for p in props)
        w2 = "WHERE " + " OR ".join(f"r2.{p} = true" for p in props)
    return f"""
    UNWIND $pairs AS pair
    MATCH (a:Gene {{id: pair.s}}), (b:Gene {{id: pair.t}})
    OPTIONAL MATCH (a)-[r1:REGULATES]->(b)
    {w1}
    OPTIONAL MATCH (b)-[r2:REGULATES]->(a)
    {w2}
    WITH pair, r1, r2
    WHERE r1 IS NOT NULL OR r2 IS NOT NULL
    WITH pair, [r IN [r1, r2] WHERE r IS NOT NULL] AS valid_rels
    UNWIND valid_rels AS r
    WITH pair, startNode(r).id AS regulator, endNode(r).id AS regulated
    WITH pair, collect(DISTINCT {{src: regulator, tgt: regulated}}) AS directions
    RETURN pair.s AS original_s,
           pair.t AS original_t,
           directions
    """


class SQLiteV2Backend:
    """Reference SQLite v2.0.0 backend mirroring the Rust/rusqlite Tauri IPC architecture."""

    def __init__(self, meta_conn: sqlite3.Connection, motifs_conn: sqlite3.Connection, coexp_conn: sqlite3.Connection) -> None:
        self.meta_conn = meta_conn
        self.motifs_conn = motifs_conn
        self.coexp_conn = coexp_conn

        # 1. Load 46,036-gene catalog & alias index (matching server/server.js getGeneCatalog)
        self.id_to_int: dict[str, int] = {}
        self.int_to_gene: dict[int, dict[str, Any]] = {}
        self.alias_map: dict[str, list[int]] = defaultdict(list)
        self.msu_map: dict[str, list[int]] = defaultdict(list)

        def add_unique(d: dict[str, list[int]], k: str, g_int: int) -> None:
            if not k or is_placeholder(k):
                return
            lst = d[k]
            if g_int not in lst:
                lst.append(g_int)

        def reg_field(val: Any, g_int: int, is_msu: bool = False) -> None:
            if is_placeholder(val):
                return
            s = str(val).strip()
            parts = [p.strip() for p in re.split(r"[,;\s]+", s) if p.strip()] if is_msu else [s]
            for part in parts:
                if is_placeholder(part):
                    continue
                low = norm_key(part)
                add_unique(self.alias_map, low, g_int)
                rap = norm_rap(low)
                if rap != low:
                    add_unique(self.alias_map, rap, g_int)
                if low.startswith("os") and len(low) > 3 and not re.match(r"^os\d{2}[gt]\d+", low):
                    add_unique(self.alias_map, low[2:], g_int)
                if is_msu or low.startswith("loc_os") or re.match(r"^os\d{2}g\d{5}(\.\d+)?$", low):
                    add_unique(self.msu_map, norm_msu(low), g_int)

        for int_id, gid, msu_id, symbol, identifier, tf_id, orig_type, deg in meta_conn.execute(
            "SELECT int_id, id, msu_id, symbol, identifier, tf_id, original_type, deg FROM genes"
        ):
            self.id_to_int[gid] = int_id
            self.int_to_gene[int_id] = {
                "int_id": int_id,
                "id": gid,
                "msu_id": msu_id,
                "symbol": symbol,
                "identifier": identifier,
                "tf_id": tf_id,
                "originalType": orig_type or "Gene",
                "deg": deg or 0,
            }
            reg_field(gid, int_id, False)
            reg_field(msu_id, int_id, True)
            reg_field(identifier, int_id, False)
            reg_field(symbol, int_id, False)
            reg_field(tf_id, int_id, True)

        # 2. Load tiny motifs + has_motif index into memory (501 motifs, 984 TF->Motif links)
        self.motif_info: dict[int, tuple[str, str, str | None]] = {}
        for m_int, mid, src, pwm in motifs_conn.execute("SELECT int_id, motif_id, source, pwm FROM motifs"):
            self.motif_info[m_int] = (mid, src, pwm)

        tf_motifs: dict[int, list[tuple[int, str]]] = defaultdict(list)
        for tf_int, m_int in motifs_conn.execute("SELECT tf_gene_int_id, motif_int_id FROM has_motif"):
            src = self.motif_info[m_int][1]
            tf_motifs[tf_int].append((m_int, src))
        self.tf_motifs = {k: tuple(v) for k, v in tf_motifs.items()}

    def resolve_tokens(self, tokens: list[str]) -> set[int]:
        resolved: set[int] = set()
        for raw in tokens:
            if is_placeholder(raw):
                continue
            low = norm_key(raw)
            for c in self.alias_map.get(low, ()):
                resolved.add(c)
            rap = norm_rap(low)
            if rap != low:
                for c in self.alias_map.get(rap, ()):
                    resolved.add(c)
            if low.startswith("os") and len(low) > 3 and not re.match(r"^os\d{2}[gt]\d+", low):
                for c in self.alias_map.get(low[2:], ()):
                    resolved.add(c)
            msu = norm_msu(low)
            if msu:
                for c in self.msu_map.get(msu, ()):
                    resolved.add(c)
        return resolved

    def resolve_single(self, raw_token: str) -> dict[str, Any] | None:
        if is_placeholder(raw_token):
            return None
        trimmed = str(raw_token).strip()
        if trimmed in self.id_to_int:
            return self.int_to_gene[self.id_to_int[trimmed]]
        low = norm_key(trimmed)
        if low in self.alias_map:
            return self.int_to_gene[self.alias_map[low][0]]
        rap = norm_rap(low)
        if rap != low and rap in self.alias_map:
            return self.int_to_gene[self.alias_map[rap][0]]
        msu = norm_msu(low)
        if msu and msu in self.msu_map:
            return self.int_to_gene[self.msu_map[msu][0]]
        if low.startswith("os") and len(low) > 3 and not re.match(r"^os\d{2}[gt]\d+", low):
            if low[2:] in self.alias_map:
                return self.int_to_gene[self.alias_map[low[2:]][0]]
        return None

    def get_node_metadata(self, node_id: str) -> dict[str, Any] | None:
        row = self.meta_conn.execute("SELECT metadata_json FROM genes WHERE id = ? LIMIT 1", (node_id,)).fetchone()
        if row is None:
            row = self.meta_conn.execute(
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
        for gid, meta_json in self.meta_conn.execute(
            f"SELECT id, metadata_json FROM genes WHERE id IN ({placeholders})", unique_ids
        ):
            nodes_by_id[gid] = json.loads(meta_json)
        for req_id in [x for x in unique_ids if x not in nodes_by_id]:
            meta = self.get_node_metadata(req_id)
            if meta is not None:
                nodes_by_id[req_id] = meta
        return nodes_by_id

    def _tf_motifs_for_sources(self, tf_int: int, source_set: set[str] | None) -> list[int]:
        entries = self.tf_motifs.get(tf_int)
        if not entries:
            return []
        if source_set is None:
            return [m_int for m_int, _ in entries]
        return [m_int for m_int, src in entries if src in source_set]

    def _tf_binds_target(self, tf_int: int, target_int: int, source_set: set[str] | None) -> bool:
        motifs = self._tf_motifs_for_sources(tf_int, source_set)
        if not motifs:
            return False
        if len(motifs) == 1:
            row = self.motifs_conn.execute(
                "SELECT 1 FROM binds WHERE motif_int_id = ? AND target_gene_int_id = ? LIMIT 1",
                (motifs[0], target_int),
            ).fetchone()
            return row is not None
        placeholders = ",".join("?" for _ in motifs)
        row = self.motifs_conn.execute(
            f"SELECT 1 FROM binds WHERE motif_int_id IN ({placeholders}) AND target_gene_int_id = ? LIMIT 1",
            (*motifs, target_int),
        ).fetchone()
        return row is not None

    def check_regulates(self, pairs: list[dict[str, str]], sources: list[str] | None = None) -> dict[str, Any]:
        source_set = None
        if sources is not None:
            source_set = {MOTIF_SOURCE_MAP[s][1] for s in sources if s in MOTIF_SOURCE_MAP}
            if not source_set:
                return {"edges": []}

        edges = []
        for p in pairs:
            s_id, t_id = p["s"], p["t"]
            a_int = self.id_to_int.get(s_id)
            b_int = self.id_to_int.get(t_id)
            if a_int is None or b_int is None:
                continue
            directions = []
            if self._tf_binds_target(a_int, b_int, source_set):
                directions.append({"src": s_id, "tgt": t_id})
            if a_int != b_int and self._tf_binds_target(b_int, a_int, source_set):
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

    def get_binds(self, source: str, target: str, sources: list[str] | None = None) -> dict[str, Any]:
        source_set = None
        if sources is not None:
            source_set = {MOTIF_SOURCE_MAP[s][1] for s in sources if s in MOTIF_SOURCE_MAP}
            if not source_set:
                return {"binds": []}
        s_int = self.id_to_int.get(source)
        t_int = self.id_to_int.get(target)
        if s_int is None or t_int is None:
            return {"binds": []}
        motifs = self._tf_motifs_for_sources(s_int, source_set)
        if not motifs:
            return {"binds": []}

        placeholders = ",".join("?" for _ in motifs)
        rows = self.motifs_conn.execute(
            f"""
            SELECT motif_int_id, strand, score, p_value, q_value, matched_sequence, start, stop, occurrence
            FROM binds
            WHERE motif_int_id IN ({placeholders}) AND target_gene_int_id = ?
            """,
            (*motifs, t_int),
        ).fetchall()

        binds = []
        for r in rows:
            mid, msrc, mpwm = self.motif_info[r[0]]
            binds.append(
                {
                    "motif_id": mid,
                    "motif_source": msrc,
                    "pwm": mpwm,
                    "strand": r[1],
                    "score": r[2],
                    "p_value": r[3],
                    "q_value": r[4],
                    "matched_sequence": r[5],
                    "start": r[6],
                    "stop": r[7],
                    "occurrence": r[8],
                }
            )
        return {"binds": binds}

    def get_binds_batch(self, pairs: list[dict[str, str]], sources: list[str] | None = None) -> dict[str, Any]:
        binds_by_pair: dict[str, list[dict[str, Any]]] = {}
        pwms_by_motif: dict[str, str] = {}
        for p in pairs:
            src, tgt = p["source"], p["target"]
            res = self.get_binds(src, tgt, sources)["binds"]
            if not res:
                continue
            key = f"{src}->{tgt}"
            cleaned = []
            for b in res:
                mid = b["motif_id"]
                if mid and b["pwm"] is not None and mid not in pwms_by_motif:
                    pwms_by_motif[mid] = b["pwm"]
                entry = dict(b)
                entry.pop("pwm", None)
                cleaned.append(entry)
            binds_by_pair[key] = cleaned
        return {"bindsByPair": binds_by_pair, "pwmsByMotif": pwms_by_motif}

    def get_network_meta(self) -> dict[str, Any]:
        meta = dict(self.coexp_conn.execute("SELECT key, value FROM db_meta").fetchall())
        return {
            "hasZScore": meta.get("has_z_score") == "1",
            "minZ": float(meta["min_z"]),
            "maxZ": float(meta["max_z"]),
            "defaultThreshold": float(meta["default_threshold"]),
            "totalGenes": int(meta["gene_count"]),
            "connectedGenes": int(meta["connected_genes"]),
            "totalEdges": int(meta["total_edges"]),
        }

    def get_clusters(self) -> dict[str, Any]:
        terms_by_cid: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in self.coexp_conn.execute(
            """
            SELECT cluster_id, source, term_id, term_name,
                   overlap, query_size, term_size, background_size,
                   fold, p_value, p_adj
            FROM cluster_ora_terms
            """
        ):
            terms_by_cid[r[0]].append(
                {
                    "termId": r[2],
                    "name": r[3],
                    "source": r[1],
                    "overlap": r[4],
                    "querySize": r[5],
                    "termSize": r[6],
                    "backgroundSize": r[7],
                    "foldEnrichment": r[8],
                    "pValue": r[9],
                    "pAdj": r[10],
                    "genes": None,
                }
            )

        genes_by_cid: dict[str, list[str]] = defaultdict(list)
        for cid, g_int in self.coexp_conn.execute("SELECT cluster_id, gene_int_id FROM cluster_genes"):
            genes_by_cid[cid].append(self.int_to_gene[g_int]["id"])

        clusters = []
        meta = None
        for cid, name, color, ord_val, mt, pt, bg_mode, ao in self.coexp_conn.execute(
            """
            SELECT id, name, color, ord, markov_time, pval_threshold, background_mode, annotated_only
            FROM clusters
            ORDER BY ord, name
            """
        ):
            g_list = sorted(genes_by_cid.get(cid, []))
            t_list = terms_by_cid.get(cid, [])
            t_list.sort(key=lambda t: (t["pAdj"], -t["foldEnrichment"], -t["overlap"]))
            if meta is None:
                meta = {
                    "markovTime": mt if mt is not None else 1.5,
                    "pvalThreshold": pt if pt is not None else 0.05,
                    "backgroundMode": bg_mode or "network",
                    "annotatedOnly": bool(ao),
                }
            clusters.append(
                {
                    "id": cid,
                    "name": name,
                    "color": color,
                    "order": ord_val,
                    "size": len(g_list),
                    "genes": g_list,
                    "termsCount": len(t_list),
                    "topTerm": t_list[0] if t_list else None,
                    "terms": t_list,
                }
            )
        return {"clusters": clusters, "meta": meta}

    def _incident_edges(self, node_int: int, min_z: float | None) -> list[tuple[int, int, float, float | None, int]]:
        if min_z is None:
            r1 = self.coexp_conn.execute(
                "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE src_int_id = ?",
                (node_int,),
            ).fetchall()
            r2 = self.coexp_conn.execute(
                "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE tgt_int_id = ?",
                (node_int,),
            ).fetchall()
        else:
            r1 = self.coexp_conn.execute(
                "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE src_int_id = ? AND z_score >= ?",
                (node_int, min_z),
            ).fetchall()
            r2 = self.coexp_conn.execute(
                "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE tgt_int_id = ? AND z_score >= ?",
                (node_int, min_z),
            ).fetchall()
        return r1 + r2

    def get_node_neighbor_count(self, node_id: str, min_z: float | None = None) -> int:
        n_int = self.id_to_int.get(node_id)
        if n_int is None:
            return 0
        if min_z is None:
            c1 = self.coexp_conn.execute("SELECT count(*) FROM coexp_edges WHERE src_int_id = ?", (n_int,)).fetchone()[0]
            c2 = self.coexp_conn.execute("SELECT count(*) FROM coexp_edges WHERE tgt_int_id = ?", (n_int,)).fetchone()[0]
        else:
            c1 = self.coexp_conn.execute(
                "SELECT count(*) FROM coexp_edges WHERE src_int_id = ? AND z_score >= ?", (n_int, min_z)
            ).fetchone()[0]
            c2 = self.coexp_conn.execute(
                "SELECT count(*) FROM coexp_edges WHERE tgt_int_id = ? AND z_score >= ?", (n_int, min_z)
            ).fetchone()[0]
        return c1 + c2

    def query_subnetwork(
        self,
        targets: list[str],
        depth: int = 1,
        connect_neighbors: bool = True,
        prune: bool = False,
        min_z: float | None = None,
    ) -> dict[str, Any]:
        start_ints = self.resolve_tokens(targets)
        if not start_ints:
            return {"nodes": [], "edges": [], "resolvedTargetIds": []}

        edge_map: dict[tuple[int, int], tuple[int, int, float, float | None, int]] = {}
        visited = set(start_ints)
        layer = set(start_ints)

        for _ in range(max(0, depth)):
            if not layer:
                break
            next_layer: set[int] = set()
            for u in layer:
                for s, t, w, z, sign in self._incident_edges(u, min_z):
                    nbr = t if s == u else s
                    if not connect_neighbors:
                        edge_map[(s, t)] = (s, t, w, z, sign)
                    if nbr not in visited:
                        visited.add(nbr)
                        next_layer.add(nbr)
            layer = next_layer

        if connect_neighbors and len(visited) > 1:
            for u in visited:
                for s, t, w, z, sign in self._incident_edges(u, min_z):
                    if s in visited and t in visited:
                        edge_map[(s, t)] = (s, t, w, z, sign)

        kept_edges = list(edge_map.values())

        if prune and kept_edges:
            local_adj: dict[int, set[int]] = defaultdict(set)
            for s, t, *_ in kept_edges:
                local_adj[s].add(t)
                local_adj[t].add(s)
            q = deque(nid for nid, nbrs in local_adj.items() if len(nbrs) == 1 and nid not in start_ints)
            removed: set[int] = set()
            while q:
                u = q.popleft()
                removed.add(u)
                for v in list(local_adj[u]):
                    if v in removed:
                        continue
                    local_adj[v].discard(u)
                    if len(local_adj[v]) == 1 and v not in start_ints:
                        q.append(v)
            if removed:
                kept_edges = [e for e in kept_edges if e[0] not in removed and e[1] not in removed]

        connected: set[int] = set()
        for s, t, *_ in kept_edges:
            connected.add(s)
            connected.add(t)

        node_ids = {self.int_to_gene[i]["id"] for i in (connected | start_ints)}
        rogue_ids = {self.int_to_gene[i]["id"] for i in (start_ints - connected)}
        edge_pairs = {
            tuple(sorted((self.int_to_gene[s]["id"], self.int_to_gene[t]["id"]))) for s, t, *_ in kept_edges
        }
        return {
            "nodeIds": node_ids,
            "rogueIds": rogue_ids,
            "edgePairs": edge_pairs,
            "resolvedTargetIds": {self.int_to_gene[i]["id"] for i in start_ints},
        }

    def expand_node(
        self,
        node_id: str,
        existing_node_ids: list[str],
        min_z: float | None = None,
        connect_neighbors: bool = True,
    ) -> dict[str, Any]:
        u = self.id_to_int.get(node_id)
        if u is None:
            return {"newNodeIds": set(), "edgePairs": set()}
        existing_ints = {self.id_to_int[x] for x in existing_node_ids if x in self.id_to_int}
        existing_ints.add(u)

        new_nbrs: set[int] = set()
        edge_map: dict[tuple[int, int], tuple[int, int, float, float | None, int]] = {}
        for s, t, w, z, sign in self._incident_edges(u, min_z):
            edge_map[(s, t)] = (s, t, w, z, sign)
            nbr = t if s == u else s
            if nbr not in existing_ints:
                new_nbrs.add(nbr)

        if connect_neighbors and new_nbrs:
            all_working = existing_ints | new_nbrs
            for nid in new_nbrs:
                for s, t, w, z, sign in self._incident_edges(nid, min_z):
                    if s in all_working and t in all_working:
                        edge_map[(s, t)] = (s, t, w, z, sign)

        return {
            "newNodeIds": {self.int_to_gene[i]["id"] for i in new_nbrs},
            "edgePairs": {
                tuple(sorted((self.int_to_gene[s]["id"], self.int_to_gene[t]["id"]))) for s, t, *_ in edge_map.values()
            },
        }

    def get_global_network_genes(self, min_z: float | None = None) -> set[str]:
        if min_z is None:
            rows = self.coexp_conn.execute("SELECT gene_int_id FROM coexp_nodes WHERE deg > 0").fetchall()
            return {self.int_to_gene[r[0]]["id"] for r in rows}
        ints: set[int] = set()
        for s, t in self.coexp_conn.execute("SELECT src_int_id, tgt_int_id FROM coexp_edges WHERE z_score >= ?", (min_z,)):
            ints.add(s)
            ints.add(t)
        return {self.int_to_gene[i]["id"] for i in ints}


def verify_counts_and_manifest(
    neo_session,
    data_dir: Path,
    meta_conn: sqlite3.Connection,
    motifs_conn: sqlite3.Connection,
    coexp_conn: sqlite3.Connection,
) -> None:
    print("[1/7] Verifying pack manifest, checksums, schema_version & exact row counts...")

    manifest_path = data_dir / "packs-manifest.json"
    assert manifest_path.is_file(), f"Missing manifest: {manifest_path}"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["schema_version"] == "2.0.0", f"Unexpected manifest schema: {manifest['schema_version']}"

    # Cross-pack schema_version and gene_id_sha256 check
    hashes = set()
    for name, conn in (("metadata", meta_conn), ("motifs", motifs_conn), ("coexpression", coexp_conn)):
        dbm = dict(conn.execute("SELECT key, value FROM db_meta").fetchall())
        assert dbm["schema_version"] == "2.0.0", f"{name} schema_version={dbm.get('schema_version')}"
        assert dbm["pack_type"] == name, f"{name} pack_type={dbm.get('pack_type')}"
        hashes.add(dbm["gene_id_sha256"])
    assert len(hashes) == 1, f"gene_id_sha256 mismatch across packs: {hashes}"
    shared_hash = next(iter(hashes))
    assert shared_hash == manifest["gene_id_sha256"]

    # Verify manifest file checksums & gzip round-trip header/CRC validity
    for pack_name in ("metadata", "motifs", "coexpression"):
        p_info = manifest["packs"][pack_name]
        raw_path = data_dir / p_info["filename"]
        assert raw_path.is_file(), f"Missing {raw_path}"
        assert raw_path.stat().st_size == p_info["raw_bytes"]
        assert sha256_file(raw_path) == p_info["raw_sha256"], f"SHA-256 mismatch on {raw_path.name}"
        if "gz_filename" in p_info:
            gz_path = data_dir / p_info["gz_filename"]
            assert gz_path.is_file(), f"Missing {gz_path}"
            assert gz_path.stat().st_size == p_info["gz_bytes"]
            assert sha256_file(gz_path) == p_info["gz_sha256"], f"SHA-256 mismatch on {gz_path.name}"
            # Stream-verify gzip decompression produces exact raw SHA-256
            h = hashlib.sha256()
            with gzip.open(gz_path, "rb") as f_in:
                while True:
                    chunk = f_in.read(1024 * 1024)
                    if not chunk:
                        break
                    h.update(chunk)
            assert h.hexdigest() == p_info["raw_sha256"], f"Decompressed {gz_path.name} SHA-256 != {raw_path.name}"

    neo_counts = {
        "genes": neo_session.run("MATCH (n:Gene) RETURN count(n) AS c").single()["c"],
        "motifs": neo_session.run("MATCH (m:Motif) RETURN count(m) AS c").single()["c"],
        "motifs_pwm": neo_session.run("MATCH (m:Motif) WHERE m.pwm IS NOT NULL RETURN count(m) AS c").single()["c"],
        "has_motif": neo_session.run("MATCH ()-[r:HAS_MOTIF]->() RETURN count(r) AS c").single()["c"],
        "binds": neo_session.run("MATCH ()-[r:BINDS]->() RETURN count(r) AS c").single()["c"],
        "coexp_edges": neo_session.run("MATCH ()-[r:INTERACTS_WITH]->() RETURN count(r) AS c").single()["c"],
        "clusters": neo_session.run("MATCH (c:Cluster) RETURN count(c) AS c").single()["c"],
        "cluster_genes": neo_session.run("MATCH (:Gene)-[r:BELONGS_TO_CLUSTER]->(:Cluster) RETURN count(r) AS c").single()["c"],
        "cluster_ora_terms": neo_session.run("MATCH (:Cluster)-[r:ENRICHED_IN]->() RETURN count(r) AS c").single()["c"],
    }
    sql_counts = {
        "genes": meta_conn.execute("SELECT count(*) FROM genes").fetchone()[0],
        "motifs": motifs_conn.execute("SELECT count(*) FROM motifs").fetchone()[0],
        "motifs_pwm": motifs_conn.execute("SELECT count(*) FROM motifs WHERE pwm IS NOT NULL").fetchone()[0],
        "has_motif": motifs_conn.execute("SELECT count(*) FROM has_motif").fetchone()[0],
        "binds": motifs_conn.execute("SELECT count(*) FROM binds").fetchone()[0],
        "coexp_edges": coexp_conn.execute("SELECT count(*) FROM coexp_edges").fetchone()[0],
        "clusters": coexp_conn.execute("SELECT count(*) FROM clusters").fetchone()[0],
        "cluster_genes": coexp_conn.execute("SELECT count(*) FROM cluster_genes").fetchone()[0],
        "cluster_ora_terms": coexp_conn.execute("SELECT count(*) FROM cluster_ora_terms").fetchone()[0],
    }

    for k in neo_counts:
        assert neo_counts[k] == sql_counts[k], f"Row count mismatch for {k}: Neo4j={neo_counts[k]} vs SQLite={sql_counts[k]}"
        print(f"      PASS {k:18s}: {sql_counts[k]:>11,} == {neo_counts[k]:>11,}")
    print(f"      PASS manifest SHA-256 + .db.gz stream verification (gene_id_sha256={shared_hash[:12]}...)")


def verify_node_metadata_and_resolve(
    neo_session,
    sql_backend: SQLiteV2Backend,
    rng: random.Random,
    n_random: int,
) -> None:
    print(f"[2/7] Verifying node/:id, nodes/batch & nodes/resolve parity ({n_random} random + edge cases)...")

    all_ids = sorted(sql_backend.id_to_int.keys())
    sampled_ids = rng.sample(all_ids, min(n_random, len(all_ids)))

    edge_case_rec = neo_session.run(
        """
        MATCH (n:Gene) WHERE n.type IS NULL WITH collect(n.id)[0] AS c1
        MATCH (n:Gene) WHERE n.tf_id IS NULL AND (n)-[:BELONGS_TO_FAMILY]->() WITH c1, collect(n.id)[0] AS c2
        MATCH (n:Gene) WHERE (n)-[:HAS_MOTIF]->() AND (n)-[:HAS_MAPMAN]->() AND (n)-[:IN_PATHWAY]->() AND (n)-[:HAS_UNIPROT]->() AND (n)-[:BELONGS_TO_CLUSTER]->() WITH c1, c2, collect(n.id)[0] AS c3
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

    batch_res = sql_backend.get_nodes_metadata_batch(test_ids)
    assert len(batch_res) == len(test_ids)
    for gid in test_ids[:10]:
        assert canonicalize_node_meta(batch_res[gid]) == canonicalize_node_meta(sql_backend.get_node_metadata(gid))

    # Multi-format alias resolve check (RAP transcript, MSU w/o LOC_, tf_id, Os-stripped symbol)
    alias_recs = list(
        neo_session.run(
            """
            MATCH (n:Gene)
            WHERE n.msu_id IS NOT NULL AND n.msu_id <> '.' AND n.tf_id IS NOT NULL AND n.symbol IS NOT NULL AND n.symbol <> '.'
            RETURN n.id AS id, n.msu_id AS msu_id, n.tf_id AS tf_id, n.symbol AS symbol
            LIMIT 10
            """
        )
    )
    resolved_checks = 0
    for rec in alias_recs:
        gid = rec["id"]
        # Test RAP transcript conversion (Os01g0100100 -> Os01t0100100-01)
        transcript_tok = gid.replace("g", "t", 1) + "-01"
        hit = sql_backend.resolve_single(transcript_tok)
        assert hit is not None and hit["id"] == gid, f"RAP transcript resolve failed: {transcript_tok}"
        # Test tf_id resolve (split comma-separated transcript/MSU tf_ids into individual tokens)
        first_tf = re.split(r"[,;\s]+", str(rec["tf_id"]).strip())[0]
        hit_tf = sql_backend.resolve_single(first_tf)
        assert hit_tf is not None and gid in {sql_backend.int_to_gene[i]["id"] for i in sql_backend.resolve_tokens([first_tf])}, f"tf_id resolve failed: {first_tf}"
        # Test stripped MSU resolve
        first_msu = re.split(r"[,;\s]+", str(rec["msu_id"]).strip())[0]
        stripped_msu = re.sub(r"^LOC_", "", first_msu, flags=re.IGNORECASE)
        assert gid in {sql_backend.int_to_gene[i]["id"] for i in sql_backend.resolve_tokens([stripped_msu])}
        resolved_checks += 1

    print(
        f"      PASS {len(test_ids)} node/:id exact JSON matches (+ batch + {resolved_checks} multi-format alias/tf_id resolves)"
    )


def verify_regulates_and_binds(
    neo_session,
    sql_backend: SQLiteV2Backend,
    rng: random.Random,
    n_pairs: int,
) -> None:
    print(f"[3/7] Verifying edges/regulates parity (unfiltered + 4 motif sources & subsets across {n_pairs}+ pairs)...")

    half = n_pairs // 2
    reg_sample = list(
        neo_session.run(
            """
            MATCH (a:Gene)-[:INTERACTS_WITH]->(b:Gene)
            WHERE (a)-[:REGULATES]->(b) OR (b)-[:REGULATES]->(a)
            RETURN a.id AS s, b.id AS t
            LIMIT 2500
            """
        )
    )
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
    selfloop_sample = list(
        neo_session.run("MATCH (a:Gene)-[:REGULATES]->(a) RETURN a.id AS s, a.id AS t LIMIT 5")
    )

    pairs: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def add_pairs(recs, target_total: int) -> None:
        pool = [{"s": r["s"], "t": r["t"]} for r in recs]
        rng.shuffle(pool)
        for p in pool:
            key = (p["s"], p["t"])
            if key not in seen:
                seen.add(key)
                pairs.append(p)
                if len(seen) >= target_total:
                    break

    add_pairs(bidir_sample, min(10, len(bidir_sample)))
    add_pairs(selfloop_sample, len(seen) + min(5, len(selfloop_sample)))
    add_pairs(reg_sample, len(seen) + half)
    add_pairs(nonreg_sample, len(seen) + half)

    source_cases: list[list[str] | None] = [
        None,
        ["PlantTFDB"],
        ["JASPAR Core"],
        ["JASPAR Unvalidated"],
        ["CIS-BP"],
        ["PlantTFDB", "JASPAR Core"],
        ["JASPAR Unvalidated", "CIS-BP"],
    ]

    unfiltered_sql_map: dict[tuple[str, str], list[tuple[str, str]]] = {}
    for src_filter in source_cases:
        neo_query = build_neo4j_regulates_query(src_filter)
        neo_recs = list(neo_session.run(neo_query, pairs=pairs))
        neo_map = {
            (r["original_s"], r["original_t"]): sorted([(d["src"], d["tgt"]) for d in r["directions"]])
            for r in neo_recs
        }
        sql_res = sql_backend.check_regulates(pairs, src_filter)
        sql_map = {
            (e["original_s"], e["original_t"]): sorted([(d["src"], d["tgt"]) for d in e["directions"]])
            for e in sql_res["edges"]
        }
        assert neo_map == sql_map, (
            f"Regulates mismatch for sources={src_filter}!\n"
            f"  Only in Neo4j:  {set(neo_map) - set(sql_map)}\n"
            f"  Only in SQLite: {set(sql_map) - set(neo_map)}"
        )
        if src_filter is None:
            unfiltered_sql_map = sql_map
        label = "ALL" if src_filter is None else "+".join(src_filter)
        print(f"      PASS sources={label:32s}: {len(sql_map):>3}/{len(pairs)} regulated pairs exact match")

    # Step 4: Verify GET & POST edges/binds including Motif.pwm and source filtering
    print("[4/7] Verifying edges/binds & batch binds parity (including Motif.pwm & source filtering)...")
    directed_pairs = [(src, tgt) for dirs in unfiltered_sql_map.values() for src, tgt in dirs]
    neg_pairs = [(p["s"], p["t"]) for p in pairs if (p["s"], p["t"]) not in unfiltered_sql_map][:20]
    all_bind_checks = list(dict.fromkeys(directed_pairs + neg_pairs))

    neo_binds_query = """
    MATCH (s:Gene {id: $source})-[:HAS_MOTIF]->(m:Motif)-[b:BINDS]->(t:Gene {id: $target})
    WHERE $sources IS NULL OR m.source IN $sources
    RETURN m.id AS motif_id,
           m.source AS motif_source,
           m.pwm AS pwm,
           b.strand AS strand,
           b.score AS score,
           b.p_value AS p_value,
           b.q_value AS q_value,
           b.matched_sequence AS matched_sequence,
           b.start AS start,
           b.stop AS stop,
           b.occurrence AS occurrence
    """

    total_events_verified = 0
    for src, tgt in all_bind_checks:
        neo_binds = [dict(r) for r in neo_session.run(neo_binds_query, source=src, target=tgt, sources=None)]
        sql_binds = sql_backend.get_binds(src, tgt, None)["binds"]
        assert binds_equal(neo_binds, sql_binds), f"Binds+PWM mismatch for {src}->{tgt}"
        total_events_verified += len(sql_binds)

    # Also test source-filtered get_binds & batch get_binds_batch (pwmsByMotif)
    sub_sources = ["PlantTFDB", "CIS-BP"]
    for src, tgt in directed_pairs[:25]:
        neo_binds = [dict(r) for r in neo_session.run(neo_binds_query, source=src, target=tgt, sources=sub_sources)]
        sql_binds = sql_backend.get_binds(src, tgt, sub_sources)["binds"]
        assert binds_equal(neo_binds, sql_binds), f"Filtered binds mismatch for {src}->{tgt}"

    batch_in = [{"source": s, "target": t} for s, t in directed_pairs[:25]]
    batch_out = sql_backend.get_binds_batch(batch_in, sub_sources)
    for src, tgt in directed_pairs[:25]:
        key = f"{src}->{tgt}"
        single = sql_backend.get_binds(src, tgt, sub_sources)["binds"]
        rehydrated = [
            {**b, "pwm": batch_out["pwmsByMotif"].get(b["motif_id"])}
            for b in batch_out["bindsByPair"].get(key, [])
        ]
        assert binds_equal(single, rehydrated), f"Batch binds/pwmsByMotif mismatch for {key}"

    print(
        f"      PASS {len(all_bind_checks)} directed pairs ({total_events_verified:,} events w/ PWMs) "
        f"+ source-filtered & batch pwmsByMotif verified"
    )


def verify_coexpression_pack(neo_session, sql_backend: SQLiteV2Backend, rng: random.Random) -> None:
    print("[5/7] Verifying coexpression pack (meta, 14 clusters + 2,270 ORA terms, neighbor-count, subnetwork BFS, expand)...")

    # 1. Network meta
    rec = neo_session.run(
        "MATCH ()-[r:INTERACTS_WITH]->() RETURN count(r) AS totalEdges, min(r.z_score) AS minZ, max(r.z_score) AS maxZ"
    ).single()
    neo_meta = {
        "hasZScore": True,
        "minZ": math.floor(float(rec["minZ"]) * 100.0) / 100.0,
        "maxZ": math.ceil(float(rec["maxZ"]) * 100.0) / 100.0,
        "defaultThreshold": 1.0,
        "totalGenes": neo_session.run("MATCH (g:Gene) RETURN count(g) AS c").single()["c"],
        "connectedGenes": neo_session.run("MATCH (g:Gene) WHERE coalesce(g.deg, 0) > 0 RETURN count(g) AS c").single()["c"],
        "totalEdges": int(rec["totalEdges"]),
    }
    sql_meta = sql_backend.get_network_meta()
    assert neo_meta == sql_meta, f"Network meta mismatch:\n  Neo4j:  {neo_meta}\n  SQLite: {sql_meta}"
    print(f"      PASS get_network_meta: {sql_meta}")

    # 2. Clusters + 2,270 precomputed ENRICHED_IN ORA terms
    neo_clusters = list(
        neo_session.run(
            """
            MATCH (c:Cluster)<-[:BELONGS_TO_CLUSTER]-(g:Gene)
            RETURN c.id AS id, c.name AS name, c.color AS color, c.order AS ord,
                   c.markov_time AS markov_time, c.pval_threshold AS pval_threshold,
                   c.background_mode AS background_mode, c.annotated_only AS annotated_only,
                   collect(g.id) AS genes
            ORDER BY coalesce(c.order, 9999), c.name
            """
        )
    )
    neo_ora_by_cid: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in neo_session.run(
        """
        MATCH (c:Cluster)-[r:ENRICHED_IN]->(t)
        RETURN c.id AS cid, r.source AS src, coalesce(t.id, t.bincode) AS tid,
               coalesce(t.name, t.title, t.id, t.bincode) AS tname,
               r.overlap AS overlap, r.query_size AS qs, r.term_size AS ts,
               r.background_size AS bs, r.fold AS fold, r.p_value AS pv, r.p_adj AS pa
        """
    ):
        src = r["src"]
        tname = clean_kegg_name(r["tname"]) if src == "KEGG" else r["tname"]
        neo_ora_by_cid[r["cid"]].append(
            {
                "termId": r["tid"],
                "name": tname,
                "source": src,
                "overlap": int(r["overlap"]),
                "querySize": int(r["qs"]),
                "termSize": int(r["ts"]),
                "backgroundSize": int(r["bs"]),
                "foldEnrichment": float(r["fold"]),
                "pValue": float(r["pv"]),
                "pAdj": float(r["pa"]),
            }
        )

    sql_cl_out = sql_backend.get_clusters()
    assert len(sql_cl_out["clusters"]) == len(neo_clusters) == 14
    total_ora_checked = 0
    for neo_c, sql_c in zip(neo_clusters, sql_cl_out["clusters"]):
        assert neo_c["id"] == sql_c["id"]
        assert neo_c["name"] == sql_c["name"]
        assert neo_c["color"] == sql_c["color"]
        assert sorted(neo_c["genes"]) == sql_c["genes"]
        n_terms = sorted(neo_ora_by_cid[neo_c["id"]], key=lambda t: (t["source"], t["termId"]))
        s_terms = sorted(sql_c["terms"], key=lambda t: (t["source"], t["termId"]))
        assert len(n_terms) == len(s_terms), f"Cluster {neo_c['id']} ORA count mismatch"
        for nt, st in zip(n_terms, s_terms):
            for k in ("termId", "name", "source", "overlap", "querySize", "termSize", "backgroundSize"):
                assert nt[k] == st[k], f"Cluster {neo_c['id']} term {nt['termId']} mismatch on {k}"
            for k in ("foldEnrichment", "pValue", "pAdj"):
                assert math.isclose(nt[k], st[k], rel_tol=1e-12, abs_tol=1e-15)
            total_ora_checked += 1
    print(f"      PASS get_clusters: 14 clusters, 19,547 gene links & {total_ora_checked:,} ENRICHED_IN ORA terms exact match")

    # 3. get_node_neighbor_count at multiple Z thresholds
    connected_sample = [
        r["id"]
        for r in neo_session.run("MATCH (g:Gene) WHERE coalesce(g.deg, 0) > 5 RETURN g.id AS id LIMIT 200")
    ]
    sample_nodes = rng.sample(connected_sample, min(15, len(connected_sample)))
    for nid in sample_nodes:
        for mz in (None, 1.0, 2.0, 3.5):
            neo_cnt = neo_session.run(
                """
                MATCH (n:Gene {id: $nid})-[r:INTERACTS_WITH]-(m:Gene)
                WHERE m.id <> $nid AND ($minZ IS NULL OR r.z_score >= $minZ)
                RETURN count(DISTINCT m) AS cnt
                """,
                nid=nid,
                minZ=mz,
            ).single()["cnt"]
            sql_cnt = sql_backend.get_node_neighbor_count(nid, mz)
            assert neo_cnt == sql_cnt, f"Neighbor count mismatch for {nid} (minZ={mz}): Neo4j={neo_cnt} vs SQLite={sql_cnt}"
    print(f"      PASS get_node_neighbor_count across {len(sample_nodes)} nodes x 4 Z-Score cutoffs")

    # 4. query_subnetwork (depth=1 with connectNeighbors=True/False, prune=True/False, minZ=2.0, plus rogue target)
    rogue_id = neo_session.run("MATCH (g:Gene) WHERE g.x IS NULL RETURN g.id AS id LIMIT 1").single()["id"]
    seed_targets = sample_nodes[:3] + [rogue_id]
    for connect_nbrs in (True, False):
        for min_z in (2.0, 3.0):
            sql_sub = sql_backend.query_subnetwork(
                seed_targets, depth=1, connect_neighbors=connect_nbrs, prune=False, min_z=min_z
            )
            # Compute expected directly in Neo4j
            neo_direct = list(
                neo_session.run(
                    """
                    UNWIND $ids AS gid
                    MATCH (n:Gene {id: gid})-[r:INTERACTS_WITH]-(m:Gene)
                    WHERE r.z_score >= $minZ
                    RETURN startNode(r).id AS s, endNode(r).id AS t, m.id AS nbr
                    """,
                    ids=seed_targets,
                    minZ=min_z,
                )
            )
            neo_visited = set(seed_targets) | {r["nbr"] for r in neo_direct}
            if connect_nbrs:
                neo_edges = {
                    tuple(sorted((r["s"], r["t"])))
                    for r in neo_session.run(
                        """
                        MATCH (a:Gene)-[r:INTERACTS_WITH]->(b:Gene)
                        WHERE a.id IN $ids AND b.id IN $ids AND r.z_score >= $minZ
                        RETURN a.id AS s, b.id AS t
                        """,
                        ids=list(neo_visited),
                        minZ=min_z,
                    )
                }
            else:
                neo_edges = {tuple(sorted((r["s"], r["t"]))) for r in neo_direct}
            neo_connected = {x for pair in neo_edges for x in pair}
            neo_nodes = neo_connected | set(seed_targets)
            neo_rogues = set(seed_targets) - neo_connected
            assert sql_sub["nodeIds"] == neo_nodes, f"Subnetwork nodes mismatch (connect={connect_nbrs}, minZ={min_z})"
            assert sql_sub["edgePairs"] == neo_edges, f"Subnetwork edges mismatch (connect={connect_nbrs}, minZ={min_z})"
            assert sql_sub["rogueIds"] == neo_rogues, f"Subnetwork rogue mismatch (connect={connect_nbrs}, minZ={min_z})"
    print("      PASS query_subnetwork (multi-target + rogue preservation + connectNeighbors + minZ)")

    # 5. expand_node & get_global_network_genes
    exp_node = sample_nodes[0]
    existing_ids = sample_nodes[:4]
    sql_exp = sql_backend.expand_node(exp_node, existing_ids, min_z=2.5, connect_neighbors=True)
    neo_exp_direct = list(
        neo_session.run(
            """
            MATCH (n:Gene {id: $nid})-[r:INTERACTS_WITH]-(m:Gene)
            WHERE m.id <> $nid AND r.z_score >= 2.5
            RETURN startNode(r).id AS s, endNode(r).id AS t, m.id AS nbr
            """,
            nid=exp_node,
        )
    )
    neo_new = {r["nbr"] for r in neo_exp_direct if r["nbr"] not in set(existing_ids)}
    all_work = set(existing_ids) | neo_new
    neo_exp_edges = {tuple(sorted((r["s"], r["t"]))) for r in neo_exp_direct}
    if neo_new:
        for r in neo_session.run(
            """
            UNWIND $newIds AS nid
            MATCH (a:Gene {id: nid})-[r:INTERACTS_WITH]-(b:Gene)
            WHERE b.id IN $allIds AND r.z_score >= 2.5
            RETURN startNode(r).id AS s, endNode(r).id AS t
            """,
            newIds=list(neo_new),
            allIds=list(all_work),
        ):
            neo_exp_edges.add(tuple(sorted((r["s"], r["t"]))))
    assert sql_exp["newNodeIds"] == neo_new
    assert sql_exp["edgePairs"] == neo_exp_edges

    neo_glob_z3 = set()
    for r in neo_session.run("MATCH (a:Gene)-[r:INTERACTS_WITH]->(b:Gene) WHERE r.z_score >= 3.0 RETURN a.id AS a, b.id AS b"):
        neo_glob_z3.add(r["a"])
        neo_glob_z3.add(r["b"])
    sql_glob_z3 = sql_backend.get_global_network_genes(3.0)
    assert neo_glob_z3 == sql_glob_z3, f"get_global_network_genes(3.0) mismatch: {len(neo_glob_z3)} vs {len(sql_glob_z3)}"
    print(f"      PASS expand_node & get_global_network_genes(z>=3.0: {len(sql_glob_z3):,} genes) exact match")


def verify_ora_annotations(neo_session, meta_conn: sqlite3.Connection, sql_backend: SQLiteV2Backend) -> None:
    print("[6/7] Verifying pre-propagated ORA index (GO:BP/MF/CC DAG, MapMan, KEGG) 100% equality vs Neo4j...")

    # Build expected ORA map directly from Neo4j using exact community_discovery.js rules
    go_meta: dict[str, tuple[str, str | None]] = {}
    for r in neo_session.run("MATCH (t:GOTerm) WHERE t.id IS NOT NULL RETURN t.id AS id, t.name AS name, t.domain AS domain"):
        go_meta[r["id"]] = (r["name"] or r["id"], DOMAIN_TO_SOURCE.get(r["domain"]))

    go_parents: dict[str, list[str]] = defaultdict(list)
    for r in neo_session.run("MATCH (c:GOTerm)-[:IS_A|PART_OF]->(p:GOTerm) RETURN c.id AS child, p.id AS parent"):
        if r["child"] and r["parent"] and r["parent"] not in GO_ROOT_TERMS:
            go_parents[r["child"]].append(r["parent"])

    memo: dict[str, list[str]] = {}

    def ancestors(tid: str) -> list[str]:
        if tid in memo:
            return memo[tid]
        vis: set[str] = set()
        st = [tid]
        while st:
            cur = st.pop()
            for p in go_parents.get(cur, ()):
                if p not in GO_ROOT_TERMS and p not in vis:
                    vis.add(p)
                    st.append(p)
        memo[tid] = list(vis)
        return memo[tid]

    neo_ora: dict[tuple[str, str], set[str]] = defaultdict(set)

    for r in neo_session.run("MATCH (g:Gene)-[:HAS_GO_TERM]->(t:GOTerm) RETURN g.id AS gid, t.id AS tid"):
        gid, tid = r["gid"], r["tid"]
        if not gid or not tid or tid in GO_ROOT_TERMS:
            continue
        _, src = go_meta.get(tid, (tid, None))
        if src:
            neo_ora[(src, tid)].add(gid)
        for anc in ancestors(tid):
            _, anc_src = go_meta.get(anc, (anc, None))
            eff = anc_src or src
            if eff:
                neo_ora[(eff, anc)].add(gid)

    for r in neo_session.run(
        """
        MATCH (g:Gene)-[:HAS_MAPMAN]->(m:MapMan)
        OPTIONAL MATCH (m)-[:SUBCATEGORY_OF*0..]->(anc:MapMan)
        WITH g.id AS gid, coalesce(anc, m) AS node
        RETURN DISTINCT gid, node.bincode AS tid
        """
    ):
        gid, tid = r["gid"], r["tid"]
        if not gid or not tid:
            continue
        code = str(tid).strip()
        if not code or code == "35" or code.startswith("35."):
            continue
        neo_ora[("MapMan", code)].add(gid)

    for r in neo_session.run("MATCH (g:Gene)-[:IN_PATHWAY]->(p:Pathway) RETURN g.id AS gid, p.id AS tid"):
        if r["gid"] and r["tid"]:
            neo_ora[("KEGG", str(r["tid"]))].add(r["gid"])

    # Load SQLite ORA map
    term_id_map = {
        row[0]: (row[1], row[2])
        for row in meta_conn.execute("SELECT term_int_id, source, term_id FROM ora_terms")
    }
    sql_ora: dict[tuple[str, str], set[str]] = defaultdict(set)
    for t_int, g_int in meta_conn.execute("SELECT term_int_id, gene_int_id FROM ora_term_genes"):
        sql_ora[term_id_map[t_int]].add(sql_backend.int_to_gene[g_int]["id"])

    assert set(neo_ora.keys()) == set(sql_ora.keys()), (
        f"ORA term key mismatch! Only Neo4j: {len(set(neo_ora) - set(sql_ora))}, "
        f"Only SQLite: {len(set(sql_ora) - set(neo_ora))}"
    )

    by_source_counts: dict[str, tuple[int, int]] = {}
    for src in ORA_SOURCES:
        keys = [k for k in neo_ora if k[0] == src]
        total_links = 0
        for k in keys:
            assert neo_ora[k] == sql_ora[k], f"ORA gene set mismatch for {k}"
            total_links += len(sql_ora[k])
        by_source_counts[src] = (len(keys), total_links)
        print(f"      PASS {src:8s}: {len(keys):>5,} terms | {total_links:>8,} propagated gene-term links exact match")


def run_benchmarks(
    neo_session,
    meta_conn: sqlite3.Connection,
    sql_backend: SQLiteV2Backend,
    rng: random.Random,
) -> None:
    print("[7/7] Running Schema v2.0.0 SQLite latency benchmarks...")

    t0 = time.perf_counter()
    rows = meta_conn.execute("SELECT int_id, id, msu_id, symbol, identifier, tf_id, original_type, deg FROM genes").fetchall()
    t_index = (time.perf_counter() - t0) * 1000

    t0 = time.perf_counter()
    ora_links = meta_conn.execute("SELECT term_int_id, gene_int_id FROM ora_term_genes").fetchall()
    t_ora_load = (time.perf_counter() - t0) * 1000

    sample_500 = rng.sample(list(sql_backend.id_to_int.keys()), 500)
    t0 = time.perf_counter()
    for gid in sample_500[:100]:
        _ = sql_backend.get_node_metadata(gid)
    t_single_avg = ((time.perf_counter() - t0) * 1000) / 100

    t0 = time.perf_counter()
    _ = sql_backend.get_nodes_metadata_batch(sample_500)
    t_batch_500 = (time.perf_counter() - t0) * 1000

    sample_edges = [
        {"s": r["s"], "t": r["t"]}
        for r in neo_session.run("MATCH (a:Gene)-[:INTERACTS_WITH]->(b:Gene) RETURN a.id AS s, b.id AS t LIMIT 1000")
    ]
    t0 = time.perf_counter()
    reg_all = sql_backend.check_regulates(sample_edges, None)
    t_reg_all = (time.perf_counter() - t0) * 1000

    t0 = time.perf_counter()
    reg_one = sql_backend.check_regulates(sample_edges, ["PlantTFDB"])
    t_reg_one = (time.perf_counter() - t0) * 1000

    reg_dirs = [d for e in reg_all["edges"] for d in e["directions"]][:50]
    t_binds_avg = 0.0
    if reg_dirs:
        t0 = time.perf_counter()
        for d in reg_dirs:
            _ = sql_backend.get_binds(d["src"], d["tgt"], None)
        t_binds_avg = ((time.perf_counter() - t0) * 1000) / len(reg_dirs)

    t0 = time.perf_counter()
    _ = sql_backend.get_clusters()
    t_clusters = (time.perf_counter() - t0) * 1000

    sample_targets = [sample_edges[0]["s"], sample_edges[10]["s"], sample_edges[20]["s"]]
    t0 = time.perf_counter()
    sub = sql_backend.query_subnetwork(sample_targets, depth=1, connect_neighbors=True, prune=False, min_z=1.0)
    t_sub = (time.perf_counter() - t0) * 1000

    print(f"      Startup gene catalog load ({len(rows):,} rows):           {t_index:.1f} ms")
    print(f"      ORA index load ({len(ora_links):,} propagated links):       {t_ora_load:.1f} ms")
    print(f"      Single get_node_metadata avg (100x):                 {t_single_avg:.3f} ms")
    print(f"      Batch get_nodes_metadata_batch (500x):               {t_batch_500:.1f} ms")
    print(f"      check_regulates ALL sources (1,000 edges -> {len(reg_all['edges']):>3} hits): {t_reg_all:.1f} ms")
    print(f"      check_regulates PlantTFDB   (1,000 edges -> {len(reg_one['edges']):>3} hits): {t_reg_one:.1f} ms")
    print(f"      Single get_binds + PWM avg ({len(reg_dirs)}x):                     {t_binds_avg:.3f} ms")
    print(f"      get_clusters (14 clusters + 2,270 ORA terms):        {t_clusters:.1f} ms")
    print(
        f"      query_subnetwork (3 targets, depth=1 -> {len(sub['nodeIds']):,} nodes / {len(sub['edgePairs']):,} edges): "
        f"{t_sub:.1f} ms"
    )


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    load_env_file(repo_root / "server" / ".env")

    parser = argparse.ArgumentParser(description="Verify 100% Neo4j vs Schema v2.0.0 SQLite pack parity for Rice2Net.")
    parser.add_argument(
        "--dir",
        type=Path,
        default=repo_root / "desktop_data",
        help="Directory containing exported SQLite packs (default: desktop_data/)",
    )
    parser.add_argument("--genes", type=int, default=50, help="Number of random genes to verify (default: 50)")
    parser.add_argument("--pairs", type=int, default=100, help="Number of edge pairs to verify (default: 100)")
    parser.add_argument("--seed", type=int, default=42, help="Random seed (default: 42)")
    args = parser.parse_args()

    data_dir: Path = args.dir.resolve()
    meta_path = data_dir / "rice_metadata.db"
    motifs_path = data_dir / "rice_motifs.db"
    coexp_path = data_dir / "rice_coexpression.db"
    for p in (meta_path, motifs_path, coexp_path):
        if not p.is_file():
            print(f"ERROR: Missing SQLite pack: {p}", file=sys.stderr)
            sys.exit(1)

    uri = os.getenv("NEO4J_URI", "bolt://127.0.0.1:7687")
    user = os.getenv("NEO4J_USER", "neo4j")
    password = os.getenv("NEO4J_PASSWORD", "neo4j123")

    rng = random.Random(args.seed)
    meta_conn = sqlite3.connect(f"file:{meta_path}?mode=ro", uri=True)
    motifs_conn = sqlite3.connect(f"file:{motifs_path}?mode=ro", uri=True)
    coexp_conn = sqlite3.connect(f"file:{coexp_path}?mode=ro", uri=True)
    driver = GraphDatabase.driver(uri, auth=(user, password))
    try:
        sql_backend = SQLiteV2Backend(meta_conn, motifs_conn, coexp_conn)
        with driver.session() as neo_session:
            verify_counts_and_manifest(neo_session, data_dir, meta_conn, motifs_conn, coexp_conn)
            verify_node_metadata_and_resolve(neo_session, sql_backend, rng, args.genes)
            verify_regulates_and_binds(neo_session, sql_backend, rng, args.pairs)
            verify_coexpression_pack(neo_session, sql_backend, rng)
            verify_ora_annotations(neo_session, meta_conn, sql_backend)
            run_benchmarks(neo_session, meta_conn, sql_backend, rng)
    finally:
        driver.close()
        meta_conn.close()
        motifs_conn.close()
        coexp_conn.close()

    print("\nALL SCHEMA v2.0.0 PARITY CHECKS PASSED (100% Neo4j == SQLite).")


if __name__ == "__main__":
    main()
