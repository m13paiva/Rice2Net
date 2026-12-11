use crate::catalog::GeneCatalog;
use rusqlite::{params_from_iter, Connection, ToSql};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct MotifEntry {
    pub int_id: i64,
    pub motif_id: String,
    pub source: String,
    pub pwm: Option<String>,
}

pub struct MotifIndex {
    /// 1-indexed by motif `int_id`
    pub by_int: Vec<Option<MotifEntry>>,
    /// Maps TF `gene_int_id` -> Vec<(motif_int_id, motif_source)>
    pub tf_motifs: HashMap<i64, Vec<(i64, String)>>,
}

#[derive(Debug, Deserialize)]
pub struct EdgePairInput {
    pub s: String,
    pub t: String,
}

#[derive(Debug, Deserialize)]
pub struct BindsPairInput {
    pub source: Option<String>,
    pub target: Option<String>,
    pub s: Option<String>,
    pub t: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DirectionDto {
    pub src: String,
    pub tgt: String,
}

#[derive(Debug, Serialize)]
pub struct RegulatesEdgeDto {
    pub original_s: String,
    pub original_t: String,
    pub directions: Vec<DirectionDto>,
    pub has_regulates: bool,
}

#[derive(Debug, Serialize)]
pub struct RegulatesResponse {
    pub edges: Vec<RegulatesEdgeDto>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BindEventDto {
    pub motif_id: String,
    pub motif_source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pwm: Option<String>,
    pub strand: Option<String>,
    pub score: Option<f64>,
    pub p_value: Option<f64>,
    pub q_value: Option<f64>,
    pub matched_sequence: Option<String>,
    pub start: Option<i64>,
    pub stop: Option<i64>,
    pub occurrence: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct BindsResponse {
    pub binds: Vec<BindEventDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindsBatchResponse {
    pub binds_by_pair: HashMap<String, Vec<BindEventDto>>,
    pub pwms_by_motif: HashMap<String, String>,
}

pub fn canonicalize_motif_sources(raw_sources: Option<&[String]>) -> Option<HashSet<String>> {
    let list = raw_sources?;
    let mut out = HashSet::new();
    for item in list {
        let canon = match item.trim() {
            "PlantTFDB" => Some("PlantTFDB"),
            "JASPAR Core" | "JASPAR_Core" => Some("JASPAR Core"),
            "JASPAR Unvalidated" | "JASPAR_Unvalidated" => Some("JASPAR Unvalidated"),
            "CIS-BP" | "CIS_BP" => Some("CIS-BP"),
            _ => None,
        };
        if let Some(c) = canon {
            out.insert(c.to_string());
        }
    }
    Some(out)
}

impl MotifIndex {
    pub fn load_from_db(conn: &Connection) -> Result<Self, String> {
        let mut stmt = conn
            .prepare("SELECT int_id, motif_id, source, pwm FROM motifs ORDER BY int_id")
            .map_err(|e| format!("Failed to prepare motifs query: {e}"))?;

        let rows = stmt
            .query_map([], |r| {
                Ok(MotifEntry {
                    int_id: r.get(0)?,
                    motif_id: r.get(1)?,
                    source: r.get(2)?,
                    pwm: r.get(3)?,
                })
            })
            .map_err(|e| format!("Failed to query motifs: {e}"))?;

        let mut by_int: Vec<Option<MotifEntry>> = Vec::with_capacity(520);
        for rec in rows {
            let m = rec.map_err(|e| format!("Failed to read motif row: {e}"))?;
            let idx = m.int_id as usize;
            if by_int.len() <= idx {
                by_int.resize(idx + 1, None);
            }
            by_int[idx] = Some(m);
        }

        let mut hm_stmt = conn
            .prepare("SELECT tf_gene_int_id, motif_int_id FROM has_motif")
            .map_err(|e| format!("Failed to prepare has_motif query: {e}"))?;
        let hm_rows = hm_stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
            .map_err(|e| format!("Failed to query has_motif: {e}"))?;

        let mut tf_motifs: HashMap<i64, Vec<(i64, String)>> = HashMap::with_capacity(900);
        for rec in hm_rows {
            let (tf_int, m_int) = rec.map_err(|e| format!("has_motif row error: {e}"))?;
            if let Some(Some(m)) = by_int.get(m_int as usize) {
                tf_motifs
                    .entry(tf_int)
                    .or_default()
                    .push((m_int, m.source.clone()));
            }
        }

        Ok(Self { by_int, tf_motifs })
    }

    fn motifs_for_tf(&self, tf_int: i64, source_set: Option<&HashSet<String>>) -> Vec<i64> {
        let Some(entries) = self.tf_motifs.get(&tf_int) else {
            return Vec::new();
        };
        match source_set {
            None => entries.iter().map(|(m, _)| *m).collect(),
            Some(allowed) => entries
                .iter()
                .filter(|(_, src)| allowed.contains(src))
                .map(|(m, _)| *m)
                .collect(),
        }
    }

    fn tf_binds_target(
        &self,
        conn: &Connection,
        tf_int: i64,
        target_int: i64,
        source_set: Option<&HashSet<String>>,
    ) -> Result<bool, String> {
        let motifs = self.motifs_for_tf(tf_int, source_set);
        if motifs.is_empty() {
            return Ok(false);
        }
        if motifs.len() == 1 {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT 1 FROM binds WHERE motif_int_id = ?1 AND target_gene_int_id = ?2 LIMIT 1",
                )
                .map_err(|e| format!("binds exists prepare error: {e}"))?;
            let found = stmt
                .query_row([motifs[0], target_int], |_| Ok(()))
                .is_ok();
            return Ok(found);
        }
        let placeholders = std::iter::repeat("?")
            .take(motifs.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT 1 FROM binds WHERE motif_int_id IN ({placeholders}) AND target_gene_int_id = ? LIMIT 1"
        );
        let mut params: Vec<i64> = Vec::with_capacity(motifs.len() + 1);
        params.extend_from_slice(&motifs);
        params.push(target_int);
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("binds IN prepare error: {e}"))?;
        let found = stmt
            .query_row(params_from_iter(params.iter()), |_| Ok(()))
            .is_ok();
        Ok(found)
    }

    pub fn check_regulates(
        &self,
        conn: &Connection,
        catalog: &GeneCatalog,
        pairs: &[EdgePairInput],
        sources: Option<&[String]>,
    ) -> Result<RegulatesResponse, String> {
        let source_set = canonicalize_motif_sources(sources);
        if let Some(ref s) = source_set {
            if s.is_empty() {
                return Ok(RegulatesResponse { edges: Vec::new() });
            }
        }

        let mut edges = Vec::new();
        for p in pairs {
            let s_id = p.s.trim();
            let t_id = p.t.trim();
            let Some(a_gene) = catalog.resolve_single(s_id) else {
                continue;
            };
            let Some(b_gene) = catalog.resolve_single(t_id) else {
                continue;
            };

            let mut directions = Vec::new();
            if self.tf_binds_target(conn, a_gene.int_id, b_gene.int_id, source_set.as_ref())? {
                directions.push(DirectionDto {
                    src: s_id.to_string(),
                    tgt: t_id.to_string(),
                });
            }
            if a_gene.int_id != b_gene.int_id
                && self.tf_binds_target(conn, b_gene.int_id, a_gene.int_id, source_set.as_ref())?
            {
                directions.push(DirectionDto {
                    src: t_id.to_string(),
                    tgt: s_id.to_string(),
                });
            }

            if !directions.is_empty() {
                edges.push(RegulatesEdgeDto {
                    original_s: s_id.to_string(),
                    original_t: t_id.to_string(),
                    directions,
                    has_regulates: true,
                });
            }
        }

        Ok(RegulatesResponse { edges })
    }

    pub fn get_binds(
        &self,
        conn: &Connection,
        catalog: &GeneCatalog,
        source: &str,
        target: &str,
        sources: Option<&[String]>,
        include_pwm: bool,
    ) -> Result<Vec<BindEventDto>, String> {
        let source_set = canonicalize_motif_sources(sources);
        if let Some(ref s) = source_set {
            if s.is_empty() {
                return Ok(Vec::new());
            }
        }

        let Some(s_gene) = catalog.resolve_single(source.trim()) else {
            return Ok(Vec::new());
        };
        let Some(t_gene) = catalog.resolve_single(target.trim()) else {
            return Ok(Vec::new());
        };

        let motifs = self.motifs_for_tf(s_gene.int_id, source_set.as_ref());
        if motifs.is_empty() {
            return Ok(Vec::new());
        }

        let placeholders = std::iter::repeat("?")
            .take(motifs.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT motif_int_id, strand, score, p_value, q_value, matched_sequence, start, stop, occurrence \
             FROM binds \
             WHERE motif_int_id IN ({placeholders}) AND target_gene_int_id = ?"
        );

        let mut params: Vec<i64> = Vec::with_capacity(motifs.len() + 1);
        params.extend_from_slice(&motifs);
        params.push(t_gene.int_id);

        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("get_binds prepare error: {e}"))?;
        let param_refs: Vec<&dyn ToSql> = params.iter().map(|v| v as &dyn ToSql).collect();
        let rows = stmt
            .query_map(param_refs.as_slice(), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<f64>>(2)?,
                    r.get::<_, Option<f64>>(3)?,
                    r.get::<_, Option<f64>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<i64>>(6)?,
                    r.get::<_, Option<i64>>(7)?,
                    r.get::<_, Option<i64>>(8)?,
                ))
            })
            .map_err(|e| format!("get_binds query error: {e}"))?;

        let mut binds = Vec::new();
        for rec in rows {
            let (m_int, strand, score, p_value, q_value, matched_sequence, start, stop, occurrence) =
                rec.map_err(|e| format!("get_binds row error: {e}"))?;
            if let Some(Some(m)) = self.by_int.get(m_int as usize) {
                binds.push(BindEventDto {
                    motif_id: m.motif_id.clone(),
                    motif_source: m.source.clone(),
                    pwm: if include_pwm { m.pwm.clone() } else { None },
                    strand,
                    score,
                    p_value,
                    q_value,
                    matched_sequence,
                    start,
                    stop,
                    occurrence,
                });
            }
        }
        Ok(binds)
    }

    pub fn get_binds_batch(
        &self,
        conn: &Connection,
        catalog: &GeneCatalog,
        pairs: &[BindsPairInput],
        sources: Option<&[String]>,
    ) -> Result<BindsBatchResponse, String> {
        let mut binds_by_pair: HashMap<String, Vec<BindEventDto>> = HashMap::new();
        let mut pwms_by_motif: HashMap<String, String> = HashMap::new();

        for p in pairs {
            let src = p
                .source
                .as_deref()
                .or(p.s.as_deref())
                .unwrap_or("")
                .trim();
            let tgt = p
                .target
                .as_deref()
                .or(p.t.as_deref())
                .unwrap_or("")
                .trim();
            if src.is_empty() || tgt.is_empty() {
                continue;
            }
            let raw_binds = self.get_binds(conn, catalog, src, tgt, sources, true)?;
            if raw_binds.is_empty() {
                continue;
            }
            let key = format!("{src}->{tgt}");
            let mut stripped = Vec::with_capacity(raw_binds.len());
            for mut b in raw_binds {
                if let Some(pwm_val) = b.pwm.take() {
                    pwms_by_motif.entry(b.motif_id.clone()).or_insert(pwm_val);
                }
                stripped.push(b);
            }
            binds_by_pair.insert(key, stripped);
        }

        Ok(BindsBatchResponse {
            binds_by_pair,
            pwms_by_motif,
        })
    }
}
