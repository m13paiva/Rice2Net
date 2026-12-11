use rusqlite::{params_from_iter, Connection};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct GeneSummary {
    pub int_id: i64,
    pub id: String,
    pub msu_id: Option<String>,
    pub symbol: Option<String>,
    pub identifier: Option<String>,
    pub tf_id: Option<String>,
    pub original_type: String,
    pub deg: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedNodeDto {
    pub id: String,
    pub original_type: String,
    pub symbol: Option<String>,
    #[serde(rename = "msu_id")]
    pub msu_id: Option<String>,
    pub identifier: Option<String>,
    pub deg: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveNodesResponse {
    pub resolved_by_id: HashMap<String, ResolvedNodeDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchNodesMetadataResponse {
    pub nodes_by_id: HashMap<String, Value>,
}

pub struct GeneCatalog {
    /// 1-indexed by `int_id` (slot 0 is None).
    pub by_int: Vec<Option<GeneSummary>>,
    pub id_to_int: HashMap<String, i64>,
    pub alias_map: HashMap<String, Vec<i64>>,
    pub msu_map: HashMap<String, Vec<i64>>,
    pub total_genes: usize,
    pub connected_genes: usize,
}

pub fn is_placeholder_val(val: &str) -> bool {
    let s = val.trim();
    if s.is_empty() {
        return true;
    }
    matches!(s.to_ascii_lowercase().as_str(), "." | "-" | "null" | "none")
}

pub fn norm_gene_key(val: &str) -> String {
    val.trim().to_ascii_lowercase()
}

/// Converts RAP transcript ID (e.g. `os01t0100900-01`) -> RAP gene ID (`os01g0100900`).
pub fn norm_rap_key(val: &str) -> String {
    let low = norm_gene_key(val);
    let bytes = low.as_bytes();
    // Pattern: ^os\d{2}t\d{7}(-\d+)?$
    if bytes.len() >= 12
        && bytes[0] == b'o'
        && bytes[1] == b's'
        && bytes[2].is_ascii_digit()
        && bytes[3].is_ascii_digit()
        && bytes[4] == b't'
        && bytes[5..12].iter().all(|b| b.is_ascii_digit())
    {
        let valid_suffix = bytes.len() == 12
            || (bytes[12] == b'-'
                && bytes.len() > 13
                && bytes[13..].iter().all(|b| b.is_ascii_digit()));
        if valid_suffix {
            return format!("os{}{}g{}", bytes[2] as char, bytes[3] as char, &low[5..12]);
        }
    }
    low
}

/// Strips leading `loc_` and trailing `.\d+` isoform suffix from MSU-like tokens.
pub fn norm_msu_key(val: &str) -> String {
    let low = norm_gene_key(val);
    let stripped = low.strip_prefix("loc_").unwrap_or(&low);
    if let Some(dot_idx) = stripped.rfind('.') {
        let suffix = &stripped[dot_idx + 1..];
        if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
            return stripped[..dot_idx].to_string();
        }
    }
    stripped.to_string()
}

pub fn is_os_locus_id(low: &str) -> bool {
    // Matches ^os\d{2}[gt]\d+
    let b = low.as_bytes();
    b.len() >= 6
        && b[0] == b'o'
        && b[1] == b's'
        && b[2].is_ascii_digit()
        && b[3].is_ascii_digit()
        && (b[4] == b'g' || b[4] == b't')
        && b[5].is_ascii_digit()
}

fn is_msu_like(low: &str) -> bool {
    if low.starts_with("loc_os") {
        return true;
    }
    // Matches ^os\d{2}g\d{5}(\.\d+)?$
    let b = low.as_bytes();
    if b.len() >= 10
        && b[0] == b'o'
        && b[1] == b's'
        && b[2].is_ascii_digit()
        && b[3].is_ascii_digit()
        && b[4] == b'g'
        && b[5..10].iter().all(|c| c.is_ascii_digit())
    {
        if b.len() == 10 {
            return true;
        }
        if b[10] == b'.' && b.len() > 11 && b[11..].iter().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    false
}

fn add_unique(map: &mut HashMap<String, Vec<i64>>, key: String, int_id: i64) {
    if key.is_empty() || is_placeholder_val(&key) {
        return;
    }
    let list = map.entry(key).or_default();
    if !list.contains(&int_id) {
        list.push(int_id);
    }
}

fn register_field(
    alias_map: &mut HashMap<String, Vec<i64>>,
    msu_map: &mut HashMap<String, Vec<i64>>,
    val: Option<&str>,
    int_id: i64,
    is_msu_field: bool,
) {
    let Some(raw) = val else { return };
    if is_placeholder_val(raw) {
        return;
    }
    let trimmed = raw.trim();
    let parts: Vec<&str> = if is_msu_field {
        trimmed
            .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        vec![trimmed]
    };

    for part in parts {
        if is_placeholder_val(part) {
            continue;
        }
        let low = norm_gene_key(part);
        add_unique(alias_map, low.clone(), int_id);

        let rap = norm_rap_key(&low);
        if rap != low {
            add_unique(alias_map, rap, int_id);
        }

        if low.starts_with("os") && low.len() > 3 && !is_os_locus_id(&low) {
            add_unique(alias_map, low[2..].to_string(), int_id);
        }

        if is_msu_field || is_msu_like(&low) {
            let mk = norm_msu_key(&low);
            add_unique(msu_map, mk, int_id);
        }
    }
}

impl GeneCatalog {
    pub fn load_from_db(conn: &Connection) -> Result<Self, String> {
        let mut stmt = conn
            .prepare(
                "SELECT int_id, id, msu_id, symbol, identifier, tf_id, original_type, deg \
                 FROM genes ORDER BY int_id",
            )
            .map_err(|e| format!("Failed to prepare gene catalog query: {e}"))?;

        let rows = stmt
            .query_map([], |row| {
                Ok(GeneSummary {
                    int_id: row.get(0)?,
                    id: row.get(1)?,
                    msu_id: row.get(2)?,
                    symbol: row.get(3)?,
                    identifier: row.get(4)?,
                    tf_id: row.get(5)?,
                    original_type: row
                        .get::<_, Option<String>>(6)?
                        .unwrap_or_else(|| "Gene".to_string()),
                    deg: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
                })
            })
            .map_err(|e| format!("Failed to query gene catalog: {e}"))?;

        let mut by_int: Vec<Option<GeneSummary>> = Vec::with_capacity(46100);
        let mut id_to_int = HashMap::with_capacity(46100);
        let mut alias_map: HashMap<String, Vec<i64>> = HashMap::with_capacity(140000);
        let mut msu_map: HashMap<String, Vec<i64>> = HashMap::with_capacity(50000);
        let mut total_genes = 0usize;
        let mut connected_genes = 0usize;

        for rec in rows {
            let g = rec.map_err(|e| format!("Failed to read gene row: {e}"))?;
            let idx = g.int_id as usize;
            if by_int.len() <= idx {
                by_int.resize(idx + 1, None);
            }
            if g.deg > 0 {
                connected_genes += 1;
            }
            total_genes += 1;

            id_to_int.insert(g.id.clone(), g.int_id);
            register_field(&mut alias_map, &mut msu_map, Some(&g.id), g.int_id, false);
            register_field(
                &mut alias_map,
                &mut msu_map,
                g.msu_id.as_deref(),
                g.int_id,
                true,
            );
            register_field(
                &mut alias_map,
                &mut msu_map,
                g.identifier.as_deref(),
                g.int_id,
                false,
            );
            register_field(
                &mut alias_map,
                &mut msu_map,
                g.symbol.as_deref(),
                g.int_id,
                false,
            );
            register_field(
                &mut alias_map,
                &mut msu_map,
                g.tf_id.as_deref(),
                g.int_id,
                true,
            );

            by_int[idx] = Some(g);
        }

        Ok(Self {
            by_int,
            id_to_int,
            alias_map,
            msu_map,
            total_genes,
            connected_genes,
        })
    }

    pub fn get_by_int(&self, int_id: i64) -> Option<&GeneSummary> {
        if int_id <= 0 {
            return None;
        }
        self.by_int.get(int_id as usize).and_then(|o| o.as_ref())
    }

    pub fn resolve_tokens(&self, raw_tokens: &[String]) -> HashSet<i64> {
        let mut resolved = HashSet::new();
        for raw in raw_tokens {
            if is_placeholder_val(raw) {
                continue;
            }
            let low = norm_gene_key(raw);
            if let Some(list) = self.alias_map.get(&low) {
                resolved.extend(list.iter().copied());
            }
            let rap = norm_rap_key(&low);
            if rap != low {
                if let Some(list) = self.alias_map.get(&rap) {
                    resolved.extend(list.iter().copied());
                }
            }
            if low.starts_with("os") && low.len() > 3 && !is_os_locus_id(&low) {
                if let Some(list) = self.alias_map.get(&low[2..]) {
                    resolved.extend(list.iter().copied());
                }
            }
            let msu = norm_msu_key(&low);
            if !msu.is_empty() {
                if let Some(list) = self.msu_map.get(&msu) {
                    resolved.extend(list.iter().copied());
                }
            }
        }
        resolved
    }

    pub fn resolve_single(&self, raw_token: &str) -> Option<&GeneSummary> {
        if is_placeholder_val(raw_token) {
            return None;
        }
        let trimmed = raw_token.trim();
        if let Some(&int_id) = self.id_to_int.get(trimmed) {
            return self.get_by_int(int_id);
        }
        let low = norm_gene_key(trimmed);
        if let Some(list) = self.alias_map.get(&low) {
            if let Some(&int_id) = list.first() {
                return self.get_by_int(int_id);
            }
        }
        let rap = norm_rap_key(&low);
        if rap != low {
            if let Some(list) = self.alias_map.get(&rap) {
                if let Some(&int_id) = list.first() {
                    return self.get_by_int(int_id);
                }
            }
        }
        let msu = norm_msu_key(&low);
        if !msu.is_empty() {
            if let Some(list) = self.msu_map.get(&msu) {
                if let Some(&int_id) = list.first() {
                    return self.get_by_int(int_id);
                }
            }
        }
        if low.starts_with("os") && low.len() > 3 && !is_os_locus_id(&low) {
            if let Some(list) = self.alias_map.get(&low[2..]) {
                if let Some(&int_id) = list.first() {
                    return self.get_by_int(int_id);
                }
            }
        }
        None
    }

    pub fn resolve_nodes_batch(&self, ids: &[String]) -> ResolveNodesResponse {
        let mut resolved_by_id = HashMap::new();
        for raw in ids.iter().take(10_000) {
            let key = raw.trim();
            if key.is_empty() || key.len() > 128 || resolved_by_id.contains_key(key) {
                continue;
            }
            if let Some(hit) = self.resolve_single(key) {
                resolved_by_id.insert(
                    key.to_string(),
                    ResolvedNodeDto {
                        id: hit.id.clone(),
                        original_type: hit.original_type.clone(),
                        symbol: hit.symbol.clone(),
                        msu_id: hit.msu_id.clone(),
                        identifier: hit.identifier.clone(),
                        deg: hit.deg,
                    },
                );
            }
        }
        ResolveNodesResponse { resolved_by_id }
    }
}

pub fn query_node_metadata(
    conn: &Connection,
    catalog: &GeneCatalog,
    node_id: &str,
) -> Result<Option<Value>, String> {
    let trimmed = node_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    // Fast path: direct primary key via catalog
    if let Some(&int_id) = catalog.id_to_int.get(trimmed) {
        let raw_json: Option<String> = conn
            .query_row(
                "SELECT metadata_json FROM genes WHERE int_id = ?1",
                [int_id],
                |r| r.get(0),
            )
            .ok();
        if let Some(s) = raw_json {
            let v: Value =
                serde_json::from_str(&s).map_err(|e| format!("Invalid metadata_json: {e}"))?;
            return Ok(Some(v));
        }
    }

    // Exact match fallback on msu_id / symbol / identifier (matches GET /api/network/node/:id)
    let raw_fallback: Option<String> = conn
        .query_row(
            "SELECT metadata_json FROM genes WHERE msu_id = ?1 OR symbol = ?1 OR identifier = ?1 LIMIT 1",
            [trimmed],
            |r| r.get(0),
        )
        .ok();
    if let Some(s) = raw_fallback {
        let v: Value =
            serde_json::from_str(&s).map_err(|e| format!("Invalid metadata_json: {e}"))?;
        return Ok(Some(v));
    }

    // Normalized alias fallback (RAP transcript, stripped MSU, Os-prefix, tf_id)
    if let Some(hit) = catalog.resolve_single(trimmed) {
        let raw_json: Option<String> = conn
            .query_row(
                "SELECT metadata_json FROM genes WHERE int_id = ?1",
                [hit.int_id],
                |r| r.get(0),
            )
            .ok();
        if let Some(s) = raw_json {
            let v: Value =
                serde_json::from_str(&s).map_err(|e| format!("Invalid metadata_json: {e}"))?;
            return Ok(Some(v));
        }
    }

    Ok(None)
}

pub fn query_nodes_metadata_batch(
    conn: &Connection,
    catalog: &GeneCatalog,
    ids: &[String],
) -> Result<BatchNodesMetadataResponse, String> {
    let mut unique_req: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for raw in ids {
        let k = raw.trim();
        if k.is_empty() || k.len() > 128 {
            continue;
        }
        if seen.insert(k.to_string()) {
            unique_req.push(k.to_string());
        }
    }

    let mut nodes_by_id: HashMap<String, Value> = HashMap::with_capacity(unique_req.len());
    if unique_req.is_empty() {
        return Ok(BatchNodesMetadataResponse { nodes_by_id });
    }

    // Map every request token to an int_id using catalog
    let mut req_to_int: Vec<(String, i64)> = Vec::with_capacity(unique_req.len());
    let mut distinct_ints: Vec<i64> = Vec::with_capacity(unique_req.len());
    let mut seen_ints = HashSet::new();
    for req in &unique_req {
        if let Some(g) = catalog.resolve_single(req) {
            req_to_int.push((req.clone(), g.int_id));
            if seen_ints.insert(g.int_id) {
                distinct_ints.push(g.int_id);
            }
        }
    }

    // Query SQLite in chunks of 500 integer PKs
    let mut meta_by_int: HashMap<i64, Value> = HashMap::with_capacity(distinct_ints.len());
    for chunk in distinct_ints.chunks(500) {
        let placeholders = std::iter::repeat("?")
            .take(chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("SELECT int_id, metadata_json FROM genes WHERE int_id IN ({placeholders})");
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Batch metadata prepare failed: {e}"))?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Batch metadata query failed: {e}"))?;
        for rec in rows {
            let (int_id, json_str) = rec.map_err(|e| format!("Batch row error: {e}"))?;
            if let Ok(val) = serde_json::from_str::<Value>(&json_str) {
                meta_by_int.insert(int_id, val);
            }
        }
    }

    for (req, int_id) in req_to_int {
        if let Some(val) = meta_by_int.get(&int_id) {
            nodes_by_id.insert(req, val.clone());
        }
    }

    Ok(BatchNodesMetadataResponse { nodes_by_id })
}
