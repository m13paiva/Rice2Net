use crate::catalog::GeneCatalog;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

pub const ORA_SOURCES: [&str; 5] = ["GO:BP", "GO:MF", "GO:CC", "KEGG", "MapMan"];

#[derive(Debug, Clone)]
pub struct OraTermMeta {
    pub term_int_id: i64,
    pub source: String,
    pub term_id: String,
    pub name: String,
}

pub struct OraNamespaceIndex {
    pub terms_by_id: HashMap<String, i64>,
    pub term_meta: HashMap<i64, OraTermMeta>,
    pub term_to_genes: HashMap<i64, HashSet<i64>>,
    pub gene_to_terms: HashMap<i64, Vec<i64>>,
    pub annotated_genes: HashSet<i64>,
}

pub struct OraIndex {
    pub namespaces: HashMap<String, OraNamespaceIndex>,
    pub go_dag_propagated: bool,
}

impl OraIndex {
    pub fn load_from_db(conn: &Connection) -> Result<Self, String> {
        let go_dag_propagated = conn
            .query_row(
                "SELECT value FROM db_meta WHERE key = 'go_dag_propagated'",
                [],
                |r| r.get::<_, String>(0),
            )
            .map(|v| v == "1")
            .unwrap_or(true);

        let mut namespaces: HashMap<String, OraNamespaceIndex> = HashMap::new();
        for src in ORA_SOURCES {
            namespaces.insert(
                src.to_string(),
                OraNamespaceIndex {
                    terms_by_id: HashMap::new(),
                    term_meta: HashMap::new(),
                    term_to_genes: HashMap::new(),
                    gene_to_terms: HashMap::new(),
                    annotated_genes: HashSet::new(),
                },
            );
        }

        let mut term_int_to_source: HashMap<i64, String> = HashMap::with_capacity(15_000);
        {
            let mut stmt = conn
                .prepare("SELECT term_int_id, source, term_id, name FROM ora_terms")
                .map_err(|e| format!("ora_terms prepare error: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(OraTermMeta {
                        term_int_id: r.get(0)?,
                        source: r.get(1)?,
                        term_id: r.get(2)?,
                        name: r.get(3)?,
                    })
                })
                .map_err(|e| format!("ora_terms query error: {e}"))?;
            for rec in rows {
                let m = rec.map_err(|e| format!("ora_terms row error: {e}"))?;
                if let Some(ns) = namespaces.get_mut(&m.source) {
                    term_int_to_source.insert(m.term_int_id, m.source.clone());
                    ns.terms_by_id.insert(m.term_id.clone(), m.term_int_id);
                    ns.term_meta.insert(m.term_int_id, m);
                }
            }
        }

        {
            let mut stmt = conn
                .prepare("SELECT term_int_id, gene_int_id FROM ora_term_genes")
                .map_err(|e| format!("ora_term_genes prepare error: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
                .map_err(|e| format!("ora_term_genes query error: {e}"))?;
            for rec in rows {
                let (t_int, g_int) = rec.map_err(|e| format!("ora_term_genes row error: {e}"))?;
                if let Some(src) = term_int_to_source.get(&t_int) {
                    if let Some(ns) = namespaces.get_mut(src) {
                        if ns.term_to_genes.entry(t_int).or_default().insert(g_int) {
                            ns.gene_to_terms.entry(g_int).or_default().push(t_int);
                            ns.annotated_genes.insert(g_int);
                        }
                    }
                }
            }
        }

        Ok(Self {
            namespaces,
            go_dag_propagated,
        })
    }
}

// =========================================================================
// Exact Upper-Tail Hypergeometric PMF & Benjamini-Hochberg FDR
// =========================================================================

const LANCZOS_COEFFS: [f64; 9] = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
];

fn log_gamma(z: f64) -> f64 {
    if z < 0.5 {
        return (std::f64::consts::PI / (std::f64::consts::PI * z).sin()).ln()
            - log_gamma(1.0 - z);
    }
    let x = z - 1.0;
    let mut a = LANCZOS_COEFFS[0];
    for (i, &c) in LANCZOS_COEFFS.iter().enumerate().skip(1) {
        a += c / (x + i as f64);
    }
    let t = x + 7.5;
    0.5 * (2.0 * std::f64::consts::PI).ln() + (x + 0.5) * t.ln() - t + a.ln()
}

fn log_choose(n: usize, k: usize) -> f64 {
    if k > n {
        return f64::NEG_INFINITY;
    }
    if k == 0 || k == n {
        return 0.0;
    }
    log_gamma(n as f64 + 1.0) - log_gamma(k as f64 + 1.0) - log_gamma((n - k) as f64 + 1.0)
}

fn hypergeom_pmf(k: usize, pop_n: usize, succ_m: usize, draws_n: usize) -> f64 {
    let min_k = (draws_n + succ_m).saturating_sub(pop_n);
    let max_k = succ_m.min(draws_n);
    if k < min_k || k > max_k {
        return 0.0;
    }
    let log_p = log_choose(succ_m, k) + log_choose(pop_n - succ_m, draws_n - k)
        - log_choose(pop_n, draws_n);
    log_p.exp()
}

pub fn hypergeom_upper_tail(k: usize, pop_n: usize, succ_m: usize, draws_n: usize) -> f64 {
    if k == 0 || pop_n == 0 || succ_m == 0 || draws_n == 0 {
        return 1.0;
    }
    let max_k = succ_m.min(draws_n);
    if k > max_k {
        return 0.0;
    }
    let mut p = 0.0;
    for i in k..=max_k {
        let v = hypergeom_pmf(i, pop_n, succ_m, draws_n);
        if v.is_finite() {
            p += v;
        }
    }
    p.clamp(0.0, 1.0)
}

pub fn padjust_bh(pvals: &[f64], total_tests: usize) -> Vec<f64> {
    let m = pvals.len();
    if m == 0 {
        return Vec::new();
    }
    let big_m = total_tests.max(m) as f64;
    let mut indexed: Vec<(f64, usize)> = pvals.iter().copied().enumerate().map(|(i, p)| (p, i)).collect();
    indexed.sort_by(|a, b| a.0.total_cmp(&b.0));

    let mut out = vec![0.0; m];
    let mut running_min = 1.0f64;
    for rank in (1..=m).rev() {
        let (p, orig_idx) = indexed[rank - 1];
        let adj = running_min.min((p * big_m) / rank as f64);
        running_min = adj;
        out[orig_idx] = adj.clamp(0.0, 1.0);
    }
    out
}

fn short_cluster_label(source: &str, term_id: &str, name: &str) -> String {
    let mut label = if name.trim().is_empty() {
        term_id.to_string()
    } else {
        name.trim().to_string()
    };
    if source == "MapMan" && label.contains('.') {
        let parts: Vec<&str> = label
            .split('.')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if parts.len() >= 2 {
            let tail2 = format!("{}: {}", parts[parts.len() - 2], parts[parts.len() - 1]);
            label = if tail2.len() <= 48 {
                tail2
            } else {
                parts[parts.len() - 1].to_string()
            };
        }
    }
    if label.chars().count() > 52 {
        let clipped: String = label.chars().take(49).collect();
        label = format!("{}...", clipped.trim_end());
    }
    label
}

// =========================================================================
// Request / Response DTOs (Exact Match with server/community_discovery.js)
// =========================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InfomapModuleInput {
    pub module_id: i64,
    pub graph_node_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOraForModulesPayload {
    pub modules: Vec<InfomapModuleInput>,
    pub visible_nodes: Vec<String>,
    pub visible_edges_count: Option<usize>,
    pub codelength: Option<f64>,
    pub infomap_elapsed_ms: Option<u64>,
    pub markov_time: Option<f64>,
    pub background_mode: Option<String>,
    pub custom_background: Option<Vec<String>>,
    pub global_background: Option<Vec<String>>,
    pub z_score_threshold: Option<f64>,
    pub annotated_only: Option<bool>,
    pub pval_threshold: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputClusterDto {
    pub id: Option<String>,
    pub name: Option<String>,
    pub color: Option<String>,
    pub custom_color: Option<bool>,
    pub genes: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOraPayload {
    pub nodes: Option<Vec<String>>,
    pub clusters: Vec<InputClusterDto>,
    pub background_mode: Option<String>,
    pub custom_background: Option<Vec<String>>,
    pub global_background: Option<Vec<String>>,
    pub z_score_threshold: Option<f64>,
    pub annotated_only: Option<bool>,
    pub pval_threshold: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TermGenesPayload {
    pub source: String,
    pub term_id: String,
    pub mode: Option<String>,
    pub cluster_genes: Option<Vec<String>>,
    pub background_mode: Option<String>,
    pub background_genes: Option<Vec<String>>,
    pub z_score_threshold: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OraTermResultDto {
    pub term_id: String,
    pub name: String,
    pub source: String,
    pub overlap: usize,
    pub query_size: usize,
    pub term_size: usize,
    pub background_size: usize,
    pub fold_enrichment: f64,
    pub p_value: f64,
    pub p_adj: f64,
    pub genes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OraClusterResultDto {
    pub id: String,
    pub module_id: i64,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_color: Option<bool>,
    pub size: usize,
    pub genes: Vec<String>,
    pub top_term: Option<OraTermResultDto>,
    pub terms_count: usize,
    pub terms: Vec<OraTermResultDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomBgStatsDto {
    pub input_count: usize,
    pub resolved_unique_count: usize,
    pub matched_db_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBgCountDto {
    pub universe_size: usize,
    pub tested_terms: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSummaryDto {
    pub mode: String,
    pub annotated_only: bool,
    pub raw_background_size: usize,
    pub custom_stats: Option<CustomBgStatsDto>,
    pub by_source: HashMap<String, SourceBgCountDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimingsDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub infomap: Option<u64>,
    pub ora: u64,
    pub total: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OraStatsDto {
    pub visible_nodes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visible_edges: Option<usize>,
    pub total_modules_detected: usize,
    pub enriched_clusters_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codelength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub markov_time: Option<f64>,
    pub pval_threshold: f64,
    pub go_dag_propagated: bool,
    pub background: BackgroundSummaryDto,
    pub timings_ms: TimingsDto,
}

#[derive(Debug, Serialize)]
pub struct OraResponseDto {
    pub clusters: Vec<OraClusterResultDto>,
    pub stats: OraStatsDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TermGeneInfoDto {
    pub id: String,
    #[serde(rename = "rap_id")]
    pub rap_id: String,
    pub identifier: String,
    pub symbol: String,
    #[serde(rename = "msu_id")]
    pub msu_id: String,
    pub original_type: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TermGenesResponseDto {
    pub genes: Vec<String>,
    pub gene_info: Vec<TermGeneInfoDto>,
    pub total_term_genome_size: usize,
}

/// Internal gene key: recognized DB genes use `Db(int_id)` for fast integer set ops,
/// unrecognized custom IDs use `Custom(String)` so background sizes remain exact.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum BgGene {
    Db(i64),
    Custom(String),
}

fn resolve_to_bg_gene(raw: &str, catalog: &GeneCatalog) -> BgGene {
    if let Some(g) = catalog.resolve_single(raw) {
        BgGene::Db(g.int_id)
    } else {
        BgGene::Custom(raw.trim().to_string())
    }
}

struct CoreOraOutput {
    clusters: Vec<OraClusterResultDto>,
    background_summary: BackgroundSummaryDto,
}

fn run_ora_core(
    modules: &[(i64, Vec<String>)],
    background_mode: &str,
    custom_background: &[String],
    global_background_ids: &[String],
    server_global_ints: Option<&HashSet<i64>>,
    annotated_only: bool,
    pval_threshold: f64,
    visible_nodes: &[String],
    catalog: &GeneCatalog,
    ora_index: &OraIndex,
) -> CoreOraOutput {
    let min_overlap = 2usize;

    let mut graph_to_bg: HashMap<String, BgGene> = HashMap::with_capacity(visible_nodes.len());
    let mut visible_set: HashSet<BgGene> = HashSet::with_capacity(visible_nodes.len());
    for gid in visible_nodes {
        let bg = resolve_to_bg_gene(gid, catalog);
        graph_to_bg.insert(gid.clone(), bg.clone());
        visible_set.insert(bg);
    }

    let mut custom_stats: Option<CustomBgStatsDto> = None;
    let raw_bg_set: HashSet<BgGene> = match background_mode {
        "none" => {
            let mut s = HashSet::with_capacity(catalog.total_genes);
            for g in catalog.by_int.iter().flatten() {
                s.insert(BgGene::Db(g.int_id));
            }
            s
        }
        "global" => {
            if let Some(ints) = server_global_ints {
                ints.iter().map(|&i| BgGene::Db(i)).collect()
            } else if !global_background_ids.is_empty() {
                global_background_ids
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(|s| resolve_to_bg_gene(s, catalog))
                    .collect()
            } else {
                visible_set.clone()
            }
        }
        "custom" => {
            let mut s = HashSet::with_capacity(custom_background.len());
            let mut matched_db_count = 0usize;
            for tok in custom_background {
                let trimmed = tok.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Some(g) = catalog.resolve_single(trimmed) {
                    s.insert(BgGene::Db(g.int_id));
                    matched_db_count += 1;
                } else {
                    s.insert(BgGene::Custom(trimmed.to_string()));
                }
            }
            custom_stats = Some(CustomBgStatsDto {
                input_count: custom_background.len(),
                resolved_unique_count: s.len(),
                matched_db_count,
            });
            s
        }
        _ => visible_set.clone(),
    };

    // Precompute per-namespace background universe & term sizes (shared across all modules)
    struct NsPrep<'a> {
        ns: &'a OraNamespaceIndex,
        universe_db: HashSet<i64>,
        pop_n: usize,
        term_bg_sizes: HashMap<i64, usize>,
        total_tests: usize,
    }

    let mut ns_preps: HashMap<&'static str, NsPrep<'_>> = HashMap::new();
    let mut bg_counts_by_source: HashMap<String, SourceBgCountDto> = HashMap::new();

    for &src in &ORA_SOURCES {
        let ns = &ora_index.namespaces[src];
        let mut universe_db: HashSet<i64> = HashSet::new();
        let pop_n: usize;

        if annotated_only {
            for bg in &raw_bg_set {
                if let BgGene::Db(g_int) = bg {
                    if ns.annotated_genes.contains(g_int) {
                        universe_db.insert(*g_int);
                    }
                }
            }
            pop_n = universe_db.len();
        } else {
            for bg in &raw_bg_set {
                if let BgGene::Db(g_int) = bg {
                    universe_db.insert(*g_int);
                }
            }
            pop_n = raw_bg_set.len();
        }

        let mut term_bg_sizes: HashMap<i64, usize> = HashMap::new();
        if pop_n >= 2 {
            for (&term_int, term_genes) in &ns.term_to_genes {
                let count = if term_genes.len() <= universe_db.len() {
                    term_genes.iter().filter(|g| universe_db.contains(g)).count()
                } else {
                    universe_db.iter().filter(|g| term_genes.contains(g)).count()
                };
                if count >= 2 && count < pop_n {
                    term_bg_sizes.insert(term_int, count);
                }
            }
        }
        let total_tests = term_bg_sizes.len();
        bg_counts_by_source.insert(
            src.to_string(),
            SourceBgCountDto {
                universe_size: pop_n,
                tested_terms: total_tests,
            },
        );
        ns_preps.insert(
            src,
            NsPrep {
                ns,
                universe_db,
                pop_n,
                term_bg_sizes,
                total_tests,
            },
        );
    }

    struct RawCluster {
        module_id: i64,
        genes: Vec<String>,
        terms: Vec<OraTermResultDto>,
    }

    let mut enriched: Vec<RawCluster> = Vec::new();

    for (mod_id, graph_ids) in modules {
        if graph_ids.len() < min_overlap {
            continue;
        }

        let mut mod_db_set: HashSet<i64> = HashSet::new();
        let mut mod_custom_set: HashSet<String> = HashSet::new();
        let mut db_to_graph_ids: HashMap<i64, Vec<String>> = HashMap::new();

        for gid in graph_ids {
            let bg = graph_to_bg
                .get(gid)
                .cloned()
                .unwrap_or_else(|| resolve_to_bg_gene(gid, catalog));
            match bg {
                BgGene::Db(int_id) => {
                    mod_db_set.insert(int_id);
                    db_to_graph_ids.entry(int_id).or_default().push(gid.clone());
                }
                BgGene::Custom(c) => {
                    mod_custom_set.insert(c);
                }
            }
        }

        let mut significant_terms: Vec<OraTermResultDto> = Vec::new();

        for &src in &ORA_SOURCES {
            let prep = &ns_preps[src];
            if prep.pop_n < 2 || prep.total_tests == 0 {
                continue;
            }

            let mut query_db_genes: Vec<i64> = Vec::new();
            for &g_int in &mod_db_set {
                if prep.universe_db.contains(&g_int) {
                    query_db_genes.push(g_int);
                }
            }
            let mut query_size = query_db_genes.len();
            if !annotated_only {
                for c in &mod_custom_set {
                    if raw_bg_set.contains(&BgGene::Custom(c.clone())) {
                        query_size += 1;
                    }
                }
            }
            if query_size < min_overlap {
                continue;
            }

            let mut hit_map: HashMap<i64, Vec<i64>> = HashMap::new();
            for &g_int in &query_db_genes {
                if let Some(g_terms) = prep.ns.gene_to_terms.get(&g_int) {
                    for &t_int in g_terms {
                        if prep.term_bg_sizes.contains_key(&t_int) {
                            hit_map.entry(t_int).or_default().push(g_int);
                        }
                    }
                }
            }
            if hit_map.is_empty() {
                continue;
            }

            let mut hit_entries: Vec<(i64, Vec<i64>, usize, usize, f64)> =
                Vec::with_capacity(hit_map.len());
            let mut raw_pvals: Vec<f64> = Vec::with_capacity(hit_map.len());

            for (t_int, overlap_ints) in hit_map {
                let k = overlap_ints.len();
                let m = prep.term_bg_sizes[&t_int];
                let p_raw = hypergeom_upper_tail(k, prep.pop_n, m, query_size);
                hit_entries.push((t_int, overlap_ints, k, m, p_raw));
                raw_pvals.push(p_raw);
            }

            let adj_pvals = padjust_bh(&raw_pvals, prep.total_tests);

            for (idx, (t_int, overlap_ints, k, m, p_raw)) in hit_entries.into_iter().enumerate() {
                let p_adj = adj_pvals[idx];
                if k >= min_overlap && p_adj <= pval_threshold {
                    let meta = &prep.ns.term_meta[&t_int];
                    let fold = if m > 0 && query_size > 0 {
                        (k as f64 / query_size as f64) / (m as f64 / prep.pop_n as f64)
                    } else {
                        0.0
                    };
                    let fold_rounded = (fold * 1000.0).round() / 1000.0;

                    let mut overlap_graph_ids = Vec::with_capacity(overlap_ints.len());
                    for g_int in overlap_ints {
                        if let Some(gids) = db_to_graph_ids.get(&g_int) {
                            overlap_graph_ids.extend(gids.iter().cloned());
                        }
                    }

                    significant_terms.push(OraTermResultDto {
                        term_id: meta.term_id.clone(),
                        name: meta.name.clone(),
                        source: src.to_string(),
                        overlap: k,
                        query_size,
                        term_size: m,
                        background_size: prep.pop_n,
                        fold_enrichment: fold_rounded,
                        p_value: p_raw,
                        p_adj,
                        genes: overlap_graph_ids,
                    });
                }
            }
        }

        if significant_terms.is_empty() {
            continue;
        }

        significant_terms.sort_by(|a, b| {
            a.p_adj
                .total_cmp(&b.p_adj)
                .then_with(|| b.fold_enrichment.total_cmp(&a.fold_enrichment))
                .then_with(|| b.overlap.cmp(&a.overlap))
        });

        enriched.push(RawCluster {
            module_id: *mod_id,
            genes: graph_ids.clone(),
            terms: significant_terms,
        });
    }

    enriched.sort_by(|a, b| {
        b.genes
            .len()
            .cmp(&a.genes.len())
            .then_with(|| a.terms[0].p_adj.total_cmp(&b.terms[0].p_adj))
    });

    let clusters: Vec<OraClusterResultDto> = enriched
        .into_iter()
        .enumerate()
        .map(|(idx, c)| {
            let top = c.terms[0].clone();
            let label = short_cluster_label(&top.source, &top.term_id, &top.name);
            let terms_count = c.terms.len();
            let size = c.genes.len();
            OraClusterResultDto {
                id: format!("cd_{}", idx + 1),
                module_id: c.module_id,
                name: format!("C{} - {}", idx + 1, label),
                color: None,
                custom_color: None,
                size,
                genes: c.genes,
                top_term: Some(top),
                terms_count,
                terms: c.terms,
            }
        })
        .collect();

    CoreOraOutput {
        clusters,
        background_summary: BackgroundSummaryDto {
            mode: background_mode.to_string(),
            annotated_only,
            raw_background_size: raw_bg_set.len(),
            custom_stats,
            by_source: bg_counts_by_source,
        },
    }
}

pub fn execute_ora_for_modules(
    payload: &RunOraForModulesPayload,
    server_global_ints: Option<&HashSet<i64>>,
    catalog: &GeneCatalog,
    ora_index: &OraIndex,
) -> Result<OraResponseDto, String> {
    let t0 = Instant::now();
    let pval_threshold = payload.pval_threshold.unwrap_or(0.05);
    if !pval_threshold.is_finite() || pval_threshold <= 0.0 || pval_threshold > 1.0 {
        return Err("Adjusted p-value threshold must be between 0 and 1.".to_string());
    }
    let background_mode = match payload.background_mode.as_deref() {
        Some("none") => "none",
        Some("network") => "network",
        Some("global") => "global",
        Some("custom") => "custom",
        _ => "network",
    };
    let custom_bg = payload.custom_background.as_deref().unwrap_or(&[]);
    let global_bg = payload.global_background.as_deref().unwrap_or(&[]);
    let annotated_only = payload.annotated_only.unwrap_or(true);

    if background_mode == "custom" && custom_bg.is_empty() {
        return Err("Custom background mode selected, but no background genes were provided.".to_string());
    }
    if background_mode == "global"
        && global_bg.is_empty()
        && server_global_ints.map(|s| s.len()).unwrap_or(0) < 2
    {
        return Err(
            "Global network background requires either an installed Reference Coexpression pack or a loaded network. Select 'All genes in rice genome' or 'Custom list', or install the Reference Coexpression pack in Data Packs."
                .to_string(),
        );
    }

    let modules: Vec<(i64, Vec<String>)> = payload
        .modules
        .iter()
        .map(|m| (m.module_id, m.graph_node_ids.clone()))
        .collect();

    let res = run_ora_core(
        &modules,
        background_mode,
        custom_bg,
        global_bg,
        server_global_ints,
        annotated_only,
        pval_threshold,
        &payload.visible_nodes,
        catalog,
        ora_index,
    );

    let ora_ms = t0.elapsed().as_millis() as u64;
    let infomap_ms = payload.infomap_elapsed_ms.unwrap_or(0);
    let enriched_count = res.clusters.len();

    Ok(OraResponseDto {
        clusters: res.clusters,
        stats: OraStatsDto {
            visible_nodes: payload.visible_nodes.len(),
            visible_edges: payload.visible_edges_count,
            total_modules_detected: modules.len(),
            enriched_clusters_count: enriched_count,
            codelength: payload.codelength,
            markov_time: payload.markov_time,
            pval_threshold,
            go_dag_propagated: ora_index.go_dag_propagated,
            background: res.background_summary,
            timings_ms: TimingsDto {
                infomap: Some(infomap_ms),
                ora: ora_ms,
                total: infomap_ms + ora_ms,
            },
        },
    })
}

pub fn execute_ora_for_clusters(
    payload: &RunOraPayload,
    server_global_ints: Option<&HashSet<i64>>,
    catalog: &GeneCatalog,
    ora_index: &OraIndex,
) -> Result<OraResponseDto, String> {
    let t0 = Instant::now();
    let visible_nodes = payload.nodes.as_deref().unwrap_or(&[]);
    let pval_threshold = payload.pval_threshold.unwrap_or(0.05);
    let background_mode = match payload.background_mode.as_deref() {
        Some("none") => "none",
        Some("network") => "network",
        Some("global") => "global",
        Some("custom") => "custom",
        _ => "network",
    };
    let annotated_only = payload.annotated_only.unwrap_or(true);

    if payload.clusters.is_empty() {
        return Ok(OraResponseDto {
            clusters: Vec::new(),
            stats: OraStatsDto {
                visible_nodes: visible_nodes.len(),
                visible_edges: None,
                total_modules_detected: 0,
                enriched_clusters_count: 0,
                codelength: None,
                markov_time: None,
                pval_threshold,
                go_dag_propagated: ora_index.go_dag_propagated,
                background: BackgroundSummaryDto {
                    mode: background_mode.to_string(),
                    annotated_only,
                    raw_background_size: visible_nodes.len(),
                    custom_stats: None,
                    by_source: HashMap::new(),
                },
                timings_ms: TimingsDto {
                    infomap: None,
                    ora: 0,
                    total: t0.elapsed().as_millis() as u64,
                },
            },
        });
    }

    if !pval_threshold.is_finite() || pval_threshold <= 0.0 || pval_threshold > 1.0 {
        return Err("Adjusted p-value threshold must be between 0 and 1.".to_string());
    }

    let custom_bg = payload.custom_background.as_deref().unwrap_or(&[]);
    let global_bg = payload.global_background.as_deref().unwrap_or(&[]);

    // For imported clusters when global pack isn't installed, gracefully fall back to rice genome if global_bg is empty
    let eff_bg_mode = if background_mode == "global"
        && global_bg.is_empty()
        && server_global_ints.map(|s| s.len()).unwrap_or(0) < 2
    {
        "none"
    } else {
        background_mode
    };

    let modules: Vec<(i64, Vec<String>)> = payload
        .clusters
        .iter()
        .enumerate()
        .map(|(i, c)| ((i + 1) as i64, c.genes.clone()))
        .collect();

    let ora_res = run_ora_core(
        &modules,
        eff_bg_mode,
        custom_bg,
        global_bg,
        server_global_ints,
        annotated_only,
        pval_threshold,
        visible_nodes,
        catalog,
        ora_index,
    );

    let mut enriched_by_mod: HashMap<i64, OraClusterResultDto> = ora_res
        .clusters
        .into_iter()
        .map(|c| (c.module_id, c))
        .collect();

    let mut merged: Vec<OraClusterResultDto> = Vec::with_capacity(payload.clusters.len());
    for (idx, orig) in payload.clusters.iter().enumerate() {
        let mod_id = (idx + 1) as i64;
        let enriched = enriched_by_mod.remove(&mod_id);
        let terms = enriched.as_ref().map(|e| e.terms.clone()).unwrap_or_default();
        let top_term = terms.first().cloned();
        let terms_count = terms.len();
        let name = orig
            .name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| enriched.map(|e| e.name))
            .unwrap_or_else(|| format!("Cluster {}", idx + 1));
        let custom_color = orig.custom_color.unwrap_or(orig.color.is_some());
        merged.push(OraClusterResultDto {
            id: orig
                .id
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("imp_{}", idx + 1)),
            module_id: mod_id,
            name,
            color: orig.color.clone(),
            custom_color: Some(custom_color),
            size: orig.genes.len(),
            genes: orig.genes.clone(),
            top_term,
            terms_count,
            terms,
        });
    }

    let enriched_count = merged.iter().filter(|c| c.terms_count > 0).count();
    let elapsed = t0.elapsed().as_millis() as u64;

    Ok(OraResponseDto {
        clusters: merged,
        stats: OraStatsDto {
            visible_nodes: visible_nodes.len(),
            visible_edges: None,
            total_modules_detected: payload.clusters.len(),
            enriched_clusters_count: enriched_count,
            codelength: None,
            markov_time: None,
            pval_threshold,
            go_dag_propagated: ora_index.go_dag_propagated,
            background: ora_res.background_summary,
            timings_ms: TimingsDto {
                infomap: None,
                ora: elapsed,
                total: elapsed,
            },
        },
    })
}

pub fn execute_get_term_genes(
    payload: &TermGenesPayload,
    server_global_ints: Option<&HashSet<i64>>,
    catalog: &GeneCatalog,
    ora_index: &OraIndex,
) -> Result<TermGenesResponseDto, String> {
    let source = payload.source.trim();
    let term_id = payload.term_id.trim();
    if term_id.is_empty() {
        return Ok(TermGenesResponseDto {
            genes: Vec::new(),
            gene_info: Vec::new(),
            total_term_genome_size: 0,
        });
    }
    let Some(ns) = ora_index.namespaces.get(source) else {
        return Ok(TermGenesResponseDto {
            genes: Vec::new(),
            gene_info: Vec::new(),
            total_term_genome_size: 0,
        });
    };
    let Some(&term_int) = ns.terms_by_id.get(term_id) else {
        return Ok(TermGenesResponseDto {
            genes: Vec::new(),
            gene_info: Vec::new(),
            total_term_genome_size: 0,
        });
    };
    let Some(term_set) = ns.term_to_genes.get(&term_int) else {
        return Ok(TermGenesResponseDto {
            genes: Vec::new(),
            gene_info: Vec::new(),
            total_term_genome_size: 0,
        });
    };

    let mode = payload
        .mode
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "overlap".to_string());
    let background_mode = match payload.background_mode.as_deref() {
        Some("none") => "none",
        Some("network") => "network",
        Some("global") => "global",
        Some("custom") => "custom",
        _ => "network",
    };

    let build_info = |display_id: String, g_int: i64| -> TermGeneInfoDto {
        if let Some(g) = catalog.get_by_int(g_int) {
            let clean = |opt: &Option<String>| -> String {
                match opt {
                    Some(s) if s != "." => s.trim().to_string(),
                    _ => String::new(),
                }
            };
            TermGeneInfoDto {
                id: display_id,
                rap_id: g.id.clone(),
                identifier: clean(&g.identifier),
                symbol: clean(&g.symbol),
                msu_id: clean(&g.msu_id),
                original_type: g.original_type.clone(),
            }
        } else {
            TermGeneInfoDto {
                id: display_id.clone(),
                rap_id: display_id,
                identifier: String::new(),
                symbol: String::new(),
                msu_id: String::new(),
                original_type: "Gene".to_string(),
            }
        }
    };

    let bg_genes_slice = payload.background_genes.as_deref().unwrap_or(&[]);
    let custom_bg_ints: Option<HashSet<i64>> = if background_mode == "custom" && !bg_genes_slice.is_empty() {
        Some(
            bg_genes_slice
                .iter()
                .filter_map(|t| catalog.resolve_single(t).map(|g| g.int_id))
                .collect(),
        )
    } else if background_mode == "global" {
        server_global_ints.cloned()
    } else {
        None
    };

    let mut seen_ints: HashSet<i64> = HashSet::new();
    let mut matched: Vec<String> = Vec::new();
    let mut gene_info: Vec<TermGeneInfoDto> = Vec::new();

    if mode == "term" {
        if background_mode == "none"
            || (bg_genes_slice.is_empty() && server_global_ints.is_none())
        {
            let mut sorted_ints: Vec<i64> = term_set.iter().copied().collect();
            sorted_ints.sort_unstable();
            for g_int in sorted_ints {
                if let Some(g) = catalog.get_by_int(g_int) {
                    matched.push(g.id.clone());
                    gene_info.push(build_info(g.id.clone(), g_int));
                }
            }
        } else if bg_genes_slice.is_empty() {
            if let Some(s_ints) = server_global_ints {
                let mut sorted_ints: Vec<i64> =
                    term_set.iter().copied().filter(|g| s_ints.contains(g)).collect();
                sorted_ints.sort_unstable();
                for g_int in sorted_ints {
                    if let Some(g) = catalog.get_by_int(g_int) {
                        matched.push(g.id.clone());
                        gene_info.push(build_info(g.id.clone(), g_int));
                    }
                }
            }
        } else {
            for raw in bg_genes_slice {
                let gid = raw.trim();
                if gid.is_empty() {
                    continue;
                }
                let Some(g) = catalog.resolve_single(gid) else {
                    continue;
                };
                if !term_set.contains(&g.int_id) || !seen_ints.insert(g.int_id) {
                    continue;
                }
                matched.push(gid.to_string());
                gene_info.push(build_info(gid.to_string(), g.int_id));
            }
        }
    } else {
        let cluster_genes = payload.cluster_genes.as_deref().unwrap_or(&[]);
        for raw in cluster_genes {
            let gid = raw.trim();
            if gid.is_empty() {
                continue;
            }
            let Some(g) = catalog.resolve_single(gid) else {
                continue;
            };
            if !term_set.contains(&g.int_id) || !seen_ints.insert(g.int_id) {
                continue;
            }
            if let Some(ref bg_set) = custom_bg_ints {
                if !bg_set.contains(&g.int_id) {
                    continue;
                }
            }
            matched.push(gid.to_string());
            gene_info.push(build_info(gid.to_string(), g.int_id));
        }
    }

    Ok(TermGenesResponseDto {
        genes: matched,
        gene_info,
        total_term_genome_size: term_set.len(),
    })
}
