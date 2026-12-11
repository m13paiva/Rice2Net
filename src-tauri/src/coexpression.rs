use crate::catalog::GeneCatalog;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkMetaDto {
    pub has_z_score: bool,
    pub min_z: f64,
    pub max_z: f64,
    pub default_threshold: f64,
    pub total_genes: usize,
    pub connected_genes: usize,
    pub total_edges: usize,
    pub coexpression_installed: bool,
    pub motifs_installed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactNodeDto {
    pub id: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub deg: i64,
    pub original_type: String,
    pub symbol: Option<String>,
    #[serde(rename = "msu_id")]
    pub msu_id: Option<String>,
    pub identifier: Option<String>,
    pub is_rogue: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_target: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactNetworkResponse {
    pub format: &'static str,
    pub nodes: Vec<CompactNodeDto>,
    /// Tuples `[sIdx, tIdx, weight, z_score, signCode]` matching app/api.js unpackCompactNetwork
    pub edges: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_target_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubnetworkParams {
    pub targets: Vec<String>,
    pub depth: Option<i64>,
    pub connect_neighbors: Option<bool>,
    pub prune: Option<bool>,
    pub min_z: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandNodeParams {
    pub node_id: String,
    pub existing_node_ids: Option<Vec<String>>,
    pub min_z: Option<f64>,
    pub connect_neighbors: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ExpandEdgeDto {
    pub source: String,
    pub target: String,
    pub weight: f64,
    pub z_score: Option<f64>,
    pub sign: Option<&'static str>,
    pub has_interacts: bool,
    pub has_regulates: bool,
}

#[derive(Debug, Serialize)]
pub struct ExpandNodeResponse {
    pub nodes: Vec<CompactNodeDto>,
    pub edges: Vec<ExpandEdgeDto>,
}

#[derive(Debug, Serialize)]
pub struct NeighborCountResponse {
    pub id: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterOraTermDto {
    pub term_id: String,
    pub name: String,
    pub source: String,
    pub overlap: i64,
    pub query_size: i64,
    pub term_size: i64,
    pub background_size: i64,
    pub fold_enrichment: f64,
    pub p_value: f64,
    pub p_adj: f64,
    pub genes: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbClusterDto {
    pub id: String,
    pub name: String,
    pub color: Option<String>,
    pub order: i64,
    pub size: usize,
    pub genes: Vec<String>,
    pub terms_count: usize,
    pub top_term: Option<ClusterOraTermDto>,
    pub terms: Vec<ClusterOraTermDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClustersMetaDto {
    pub markov_time: f64,
    pub pval_threshold: f64,
    pub background_mode: String,
    pub annotated_only: bool,
}

#[derive(Debug, Serialize)]
pub struct ClustersResponse {
    pub clusters: Vec<DbClusterDto>,
    pub meta: Option<ClustersMetaDto>,
}

pub fn query_network_meta(
    coexp_conn: Option<&Connection>,
    catalog: &GeneCatalog,
    motifs_installed: bool,
) -> Result<NetworkMetaDto, String> {
    let Some(conn) = coexp_conn else {
        return Ok(NetworkMetaDto {
            has_z_score: false,
            min_z: 0.0,
            max_z: 1.0,
            default_threshold: 1.0,
            total_genes: catalog.total_genes,
            connected_genes: 0,
            total_edges: 0,
            coexpression_installed: false,
            motifs_installed,
        });
    };

    let mut stmt = conn
        .prepare("SELECT key, value FROM db_meta")
        .map_err(|e| format!("coexp db_meta prepare error: {e}"))?;
    let mut meta: HashMap<String, String> = HashMap::new();
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| format!("coexp db_meta query error: {e}"))?;
    for rec in rows {
        let (k, v) = rec.map_err(|e| format!("coexp db_meta row error: {e}"))?;
        meta.insert(k, v);
    }

    Ok(NetworkMetaDto {
        has_z_score: meta.get("has_z_score").map(|s| s == "1").unwrap_or(false),
        min_z: meta.get("min_z").and_then(|s| s.parse().ok()).unwrap_or(0.0),
        max_z: meta.get("max_z").and_then(|s| s.parse().ok()).unwrap_or(1.0),
        default_threshold: meta
            .get("default_threshold")
            .and_then(|s| s.parse().ok())
            .unwrap_or(1.0),
        total_genes: meta
            .get("gene_count")
            .and_then(|s| s.parse().ok())
            .unwrap_or(catalog.total_genes),
        connected_genes: meta
            .get("connected_genes")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        total_edges: meta
            .get("total_edges")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        coexpression_installed: true,
        motifs_installed,
    })
}

pub fn query_init_network(
    conn: &Connection,
    catalog: &GeneCatalog,
) -> Result<CompactNetworkResponse, String> {
    let mut node_stmt = conn
        .prepare("SELECT gene_int_id, x, y, deg, is_rogue FROM coexp_nodes ORDER BY gene_int_id")
        .map_err(|e| format!("coexp_nodes prepare error: {e}"))?;
    let node_rows = node_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<f64>>(1)?,
                r.get::<_, Option<f64>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| format!("coexp_nodes query error: {e}"))?;

    let mut nodes: Vec<CompactNodeDto> = Vec::with_capacity(catalog.total_genes);
    let mut int_to_idx: HashMap<i64, usize> = HashMap::with_capacity(catalog.total_genes);

    for rec in node_rows {
        let (g_int, x, y, deg, is_rogue) =
            rec.map_err(|e| format!("coexp_nodes row error: {e}"))?;
        let Some(g) = catalog.get_by_int(g_int) else {
            continue;
        };
        int_to_idx.insert(g_int, nodes.len());
        nodes.push(CompactNodeDto {
            id: g.id.clone(),
            x,
            y,
            deg,
            original_type: g.original_type.clone(),
            symbol: g.symbol.clone(),
            msu_id: g.msu_id.clone(),
            identifier: g.identifier.clone(),
            is_rogue: is_rogue != 0,
            is_target: None,
        });
    }

    let mut edge_stmt = conn
        .prepare("SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges")
        .map_err(|e| format!("coexp_edges prepare error: {e}"))?;
    let edge_rows = edge_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, f64>(2)?,
                r.get::<_, Option<f64>>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| format!("coexp_edges query error: {e}"))?;

    let mut edges: Vec<Value> = Vec::with_capacity(1_560_000);
    for rec in edge_rows {
        let (s_int, t_int, w, z, sign_code) =
            rec.map_err(|e| format!("coexp_edges row error: {e}"))?;
        let (Some(&s_idx), Some(&t_idx)) = (int_to_idx.get(&s_int), int_to_idx.get(&t_int)) else {
            continue;
        };
        edges.push(json!([s_idx, t_idx, w, z, sign_code]));
    }

    Ok(CompactNetworkResponse {
        format: "compact-v1",
        nodes,
        edges,
        resolved_target_ids: None,
    })
}

fn incident_edges(
    conn: &Connection,
    node_int: i64,
    min_z: Option<f64>,
) -> Result<Vec<(i64, i64, f64, Option<f64>, i64)>, String> {
    let mut out = Vec::new();
    match min_z {
        None => {
            let mut s1 = conn
                .prepare_cached(
                    "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE src_int_id = ?1",
                )
                .map_err(|e| format!("incident src prepare: {e}"))?;
            let r1 = s1
                .query_map([node_int], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| format!("incident src query: {e}"))?;
            for row in r1 {
                out.push(row.map_err(|e| format!("incident src row: {e}"))?);
            }

            let mut s2 = conn
                .prepare_cached(
                    "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE tgt_int_id = ?1",
                )
                .map_err(|e| format!("incident tgt prepare: {e}"))?;
            let r2 = s2
                .query_map([node_int], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| format!("incident tgt query: {e}"))?;
            for row in r2 {
                out.push(row.map_err(|e| format!("incident tgt row: {e}"))?);
            }
        }
        Some(mz) => {
            let mut s1 = conn
                .prepare_cached(
                    "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE src_int_id = ?1 AND z_score >= ?2",
                )
                .map_err(|e| format!("incident src z prepare: {e}"))?;
            let r1 = s1
                .query_map(rusqlite::params![node_int, mz], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| format!("incident src z query: {e}"))?;
            for row in r1 {
                out.push(row.map_err(|e| format!("incident src z row: {e}"))?);
            }

            let mut s2 = conn
                .prepare_cached(
                    "SELECT src_int_id, tgt_int_id, weight, z_score, sign FROM coexp_edges WHERE tgt_int_id = ?1 AND z_score >= ?2",
                )
                .map_err(|e| format!("incident tgt z prepare: {e}"))?;
            let r2 = s2
                .query_map(rusqlite::params![node_int, mz], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| format!("incident tgt z query: {e}"))?;
            for row in r2 {
                out.push(row.map_err(|e| format!("incident tgt z row: {e}"))?);
            }
        }
    }
    Ok(out)
}

pub fn query_node_neighbor_count(
    conn: &Connection,
    catalog: &GeneCatalog,
    node_id: &str,
    min_z: Option<f64>,
) -> Result<NeighborCountResponse, String> {
    let trimmed = node_id.trim();
    let Some(g) = catalog.resolve_single(trimmed) else {
        return Ok(NeighborCountResponse {
            id: trimmed.to_string(),
            count: 0,
        });
    };

    let count: i64 = match min_z {
        None => {
            let c1: i64 = conn
                .query_row(
                    "SELECT count(*) FROM coexp_edges WHERE src_int_id = ?1",
                    [g.int_id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("neighbor count src error: {e}"))?;
            let c2: i64 = conn
                .query_row(
                    "SELECT count(*) FROM coexp_edges WHERE tgt_int_id = ?1",
                    [g.int_id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("neighbor count tgt error: {e}"))?;
            c1 + c2
        }
        Some(mz) => {
            let c1: i64 = conn
                .query_row(
                    "SELECT count(*) FROM coexp_edges WHERE src_int_id = ?1 AND z_score >= ?2",
                    rusqlite::params![g.int_id, mz],
                    |r| r.get(0),
                )
                .map_err(|e| format!("neighbor count src z error: {e}"))?;
            let c2: i64 = conn
                .query_row(
                    "SELECT count(*) FROM coexp_edges WHERE tgt_int_id = ?1 AND z_score >= ?2",
                    rusqlite::params![g.int_id, mz],
                    |r| r.get(0),
                )
                .map_err(|e| format!("neighbor count tgt z error: {e}"))?;
            c1 + c2
        }
    };

    Ok(NeighborCountResponse {
        id: trimmed.to_string(),
        count: count.max(0) as usize,
    })
}

pub fn query_subnetwork(
    conn: &Connection,
    catalog: &GeneCatalog,
    params: &SubnetworkParams,
) -> Result<CompactNetworkResponse, String> {
    let start_ints = catalog.resolve_tokens(&params.targets);
    if start_ints.is_empty() {
        return Ok(CompactNetworkResponse {
            format: "compact-v1",
            nodes: Vec::new(),
            edges: Vec::new(),
            resolved_target_ids: Some(Vec::new()),
        });
    }

    let depth = params.depth.unwrap_or(1).clamp(0, 6) as usize;
    let connect_neighbors = params.connect_neighbors.unwrap_or(true);
    let prune = params.prune.unwrap_or(false);
    let min_z = params.min_z.filter(|v| v.is_finite());

    let mut edge_map: HashMap<(i64, i64), (i64, i64, f64, Option<f64>, i64)> = HashMap::new();
    let mut visited: HashSet<i64> = start_ints.clone();
    let mut layer: Vec<i64> = start_ints.iter().copied().collect();

    for _ in 0..depth {
        if layer.is_empty() {
            break;
        }
        let mut next_layer: Vec<i64> = Vec::new();
        for &u in &layer {
            for (s, t, w, z, sign_code) in incident_edges(conn, u, min_z)? {
                let nbr = if s == u { t } else { s };
                if !connect_neighbors {
                    edge_map.entry((s, t)).or_insert((s, t, w, z, sign_code));
                }
                if visited.insert(nbr) {
                    next_layer.push(nbr);
                }
            }
        }
        layer = next_layer;
    }

    if connect_neighbors && visited.len() > 1 {
        for &u in &visited {
            for (s, t, w, z, sign_code) in incident_edges(conn, u, min_z)? {
                if visited.contains(&s) && visited.contains(&t) {
                    edge_map.entry((s, t)).or_insert((s, t, w, z, sign_code));
                }
            }
        }
    }

    let mut kept_edges: Vec<(i64, i64, f64, Option<f64>, i64)> = edge_map.into_values().collect();

    // Iterative degree-1 leaf pruning (protecting target start_ints)
    if prune && !kept_edges.is_empty() {
        let mut local_adj: HashMap<i64, HashSet<i64>> = HashMap::new();
        for &(s, t, _, _, _) in &kept_edges {
            local_adj.entry(s).or_default().insert(t);
            local_adj.entry(t).or_default().insert(s);
        }
        let mut queue: VecDeque<i64> = local_adj
            .iter()
            .filter(|(nid, nbrs)| nbrs.len() == 1 && !start_ints.contains(nid))
            .map(|(&nid, _)| nid)
            .collect();
        let mut removed: HashSet<i64> = HashSet::new();
        while let Some(u) = queue.pop_front() {
            removed.insert(u);
            if let Some(nbrs) = local_adj.get(&u).cloned() {
                for v in nbrs {
                    if removed.contains(&v) {
                        continue;
                    }
                    if let Some(vn) = local_adj.get_mut(&v) {
                        vn.remove(&u);
                        if vn.len() == 1 && !start_ints.contains(&v) {
                            queue.push_back(v);
                        }
                    }
                }
            }
        }
        if !removed.is_empty() {
            kept_edges.retain(|(s, t, _, _, _)| !removed.contains(s) && !removed.contains(t));
        }
    }

    let mut connected_ints: HashSet<i64> = HashSet::new();
    for &(s, t, _, _, _) in &kept_edges {
        connected_ints.insert(s);
        connected_ints.insert(t);
    }

    let mut out_nodes: Vec<CompactNodeDto> = Vec::with_capacity(connected_ints.len() + start_ints.len());
    let mut node_idx_by_int: HashMap<i64, usize> = HashMap::new();

    let mut push_node = |g_int: i64, is_rogue: bool| {
        if node_idx_by_int.contains_key(&g_int) {
            return;
        }
        let Some(base) = catalog.get_by_int(g_int) else {
            return;
        };
        node_idx_by_int.insert(g_int, out_nodes.len());
        out_nodes.push(CompactNodeDto {
            id: base.id.clone(),
            x: None,
            y: None,
            deg: base.deg,
            original_type: base.original_type.clone(),
            symbol: base.symbol.clone(),
            msu_id: base.msu_id.clone(),
            identifier: base.identifier.clone(),
            is_rogue,
            is_target: Some(start_ints.contains(&g_int)),
        });
    };

    for &g_int in &connected_ints {
        push_node(g_int, false);
    }
    for &g_int in &start_ints {
        if !connected_ints.contains(&g_int) {
            push_node(g_int, true);
        }
    }

    let mut out_edges: Vec<Value> = Vec::with_capacity(kept_edges.len());
    for (s, t, w, z, sign_code) in kept_edges {
        let (Some(&s_idx), Some(&t_idx)) = (node_idx_by_int.get(&s), node_idx_by_int.get(&t)) else {
            continue;
        };
        out_edges.push(json!([s_idx, t_idx, w, z, sign_code]));
    }

    let resolved_target_ids: Vec<String> = start_ints
        .iter()
        .filter_map(|&i| catalog.get_by_int(i).map(|g| g.id.clone()))
        .collect();

    Ok(CompactNetworkResponse {
        format: "compact-v1",
        nodes: out_nodes,
        edges: out_edges,
        resolved_target_ids: Some(resolved_target_ids),
    })
}

pub fn query_expand_node(
    conn: &Connection,
    catalog: &GeneCatalog,
    params: &ExpandNodeParams,
) -> Result<ExpandNodeResponse, String> {
    let Some(u_gene) = catalog.resolve_single(params.node_id.trim()) else {
        return Ok(ExpandNodeResponse {
            nodes: Vec::new(),
            edges: Vec::new(),
        });
    };
    let u = u_gene.int_id;
    let connect_neighbors = params.connect_neighbors.unwrap_or(true);
    let min_z = params.min_z.filter(|v| v.is_finite());

    let mut existing_ints: HashSet<i64> = HashSet::new();
    existing_ints.insert(u);
    if let Some(ref existing) = params.existing_node_ids {
        for id in existing {
            if let Some(g) = catalog.resolve_single(id.trim()) {
                existing_ints.insert(g.int_id);
            }
        }
    }

    let mut new_neighbor_ints: HashSet<i64> = HashSet::new();
    let mut edge_map: HashMap<(i64, i64), (i64, i64, f64, Option<f64>, i64)> = HashMap::new();

    for (s, t, w, z, sign_code) in incident_edges(conn, u, min_z)? {
        edge_map.entry((s, t)).or_insert((s, t, w, z, sign_code));
        let nbr = if s == u { t } else { s };
        if !existing_ints.contains(&nbr) {
            new_neighbor_ints.insert(nbr);
        }
    }

    if connect_neighbors && !new_neighbor_ints.is_empty() {
        let mut all_working = existing_ints;
        all_working.extend(new_neighbor_ints.iter().copied());
        for &nid in &new_neighbor_ints {
            for (s, t, w, z, sign_code) in incident_edges(conn, nid, min_z)? {
                if all_working.contains(&s) && all_working.contains(&t) {
                    edge_map.entry((s, t)).or_insert((s, t, w, z, sign_code));
                }
            }
        }
    }

    let mut out_nodes = Vec::with_capacity(new_neighbor_ints.len());
    for &g_int in &new_neighbor_ints {
        if let Some(base) = catalog.get_by_int(g_int) {
            out_nodes.push(CompactNodeDto {
                id: base.id.clone(),
                x: None,
                y: None,
                deg: base.deg,
                original_type: base.original_type.clone(),
                symbol: base.symbol.clone(),
                msu_id: base.msu_id.clone(),
                identifier: base.identifier.clone(),
                is_rogue: false,
                is_target: None,
            });
        }
    }

    let mut out_edges = Vec::with_capacity(edge_map.len());
    for (s, t, w, z, sign_code) in edge_map.into_values() {
        let (Some(sg), Some(tg)) = (catalog.get_by_int(s), catalog.get_by_int(t)) else {
            continue;
        };
        let sign = match sign_code {
            1 => Some("+"),
            -1 => Some("-"),
            _ => None,
        };
        out_edges.push(ExpandEdgeDto {
            source: sg.id.clone(),
            target: tg.id.clone(),
            weight: w,
            z_score: z,
            sign,
            has_interacts: true,
            has_regulates: false,
        });
    }

    Ok(ExpandNodeResponse {
        nodes: out_nodes,
        edges: out_edges,
    })
}

pub fn query_global_network_gene_ints(
    conn: &Connection,
    min_z: Option<f64>,
) -> Result<HashSet<i64>, String> {
    let raw_min_z: Option<f64> = conn
        .query_row(
            "SELECT value FROM db_meta WHERE key = 'raw_min_z'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|s| s.parse().ok());

    let effective_all = match (min_z.filter(|v| v.is_finite()), raw_min_z) {
        (None, _) => true,
        (Some(mz), Some(db_min)) if mz <= db_min + 1e-9 => true,
        _ => false,
    };

    let mut set = HashSet::with_capacity(22_000);
    if effective_all {
        let mut stmt = conn
            .prepare_cached("SELECT gene_int_id FROM coexp_nodes WHERE deg > 0")
            .map_err(|e| format!("global genes all prepare: {e}"))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, i64>(0))
            .map_err(|e| format!("global genes all query: {e}"))?;
        for rec in rows {
            set.insert(rec.map_err(|e| format!("global genes all row: {e}"))?);
        }
    } else if let Some(mz) = min_z {
        let mut stmt = conn
            .prepare_cached("SELECT src_int_id, tgt_int_id FROM coexp_edges WHERE z_score >= ?1")
            .map_err(|e| format!("global genes z prepare: {e}"))?;
        let rows = stmt
            .query_map([mz], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
            .map_err(|e| format!("global genes z query: {e}"))?;
        for rec in rows {
            let (s, t) = rec.map_err(|e| format!("global genes z row: {e}"))?;
            set.insert(s);
            set.insert(t);
        }
    }
    Ok(set)
}

pub fn query_clusters(
    conn: &Connection,
    catalog: &GeneCatalog,
) -> Result<ClustersResponse, String> {
    let mut terms_by_cid: HashMap<String, Vec<ClusterOraTermDto>> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT cluster_id, source, term_id, term_name, overlap, query_size, \
                 term_size, background_size, fold, p_value, p_adj \
                 FROM cluster_ora_terms",
            )
            .map_err(|e| format!("cluster_ora_terms prepare error: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    ClusterOraTermDto {
                        source: r.get(1)?,
                        term_id: r.get(2)?,
                        name: r.get(3)?,
                        overlap: r.get(4)?,
                        query_size: r.get(5)?,
                        term_size: r.get(6)?,
                        background_size: r.get(7)?,
                        fold_enrichment: r.get(8)?,
                        p_value: r.get(9)?,
                        p_adj: r.get(10)?,
                        genes: None,
                    },
                ))
            })
            .map_err(|e| format!("cluster_ora_terms query error: {e}"))?;
        for rec in rows {
            let (cid, term) = rec.map_err(|e| format!("cluster_ora_terms row error: {e}"))?;
            terms_by_cid.entry(cid).or_default().push(term);
        }
    }

    let mut genes_by_cid: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT cluster_id, gene_int_id FROM cluster_genes")
            .map_err(|e| format!("cluster_genes prepare error: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(|e| format!("cluster_genes query error: {e}"))?;
        for rec in rows {
            let (cid, g_int) = rec.map_err(|e| format!("cluster_genes row error: {e}"))?;
            if let Some(g) = catalog.get_by_int(g_int) {
                genes_by_cid.entry(cid).or_default().push(g.id.clone());
            }
        }
    }

    let mut clusters = Vec::new();
    let mut meta: Option<ClustersMetaDto> = None;

    let mut stmt = conn
        .prepare(
            "SELECT id, name, color, ord, markov_time, pval_threshold, background_mode, annotated_only \
             FROM clusters ORDER BY ord, name",
        )
        .map_err(|e| format!("clusters prepare error: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<f64>>(4)?,
                r.get::<_, Option<f64>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })
        .map_err(|e| format!("clusters query error: {e}"))?;

    for rec in rows {
        let (cid, name, color, order, mt, pt, bg_mode, ao) =
            rec.map_err(|e| format!("clusters row error: {e}"))?;
        let genes = genes_by_cid.remove(&cid).unwrap_or_default();
        let mut terms = terms_by_cid.remove(&cid).unwrap_or_default();
        terms.sort_by(|a, b| {
            a.p_adj
                .total_cmp(&b.p_adj)
                .then_with(|| b.fold_enrichment.total_cmp(&a.fold_enrichment))
                .then_with(|| b.overlap.cmp(&a.overlap))
        });
        if meta.is_none() {
            meta = Some(ClustersMetaDto {
                markov_time: mt.unwrap_or(1.5),
                pval_threshold: pt.unwrap_or(0.05),
                background_mode: bg_mode.unwrap_or_else(|| "network".to_string()),
                annotated_only: ao != 0,
            });
        }
        let top_term = terms.first().cloned();
        let terms_count = terms.len();
        let size = genes.len();
        clusters.push(DbClusterDto {
            id: cid,
            name,
            color,
            order,
            size,
            genes,
            terms_count,
            top_term,
            terms,
        });
    }

    Ok(ClustersResponse { clusters, meta })
}
