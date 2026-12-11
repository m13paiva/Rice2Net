use crate::catalog::GeneCatalog;
use crate::motifs::MotifIndex;
use crate::ora::OraIndex;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

pub const REQUIRED_SCHEMA_VERSION: &str = "2.0.0";

/// Default GitHub Releases base URL for optional data pack downloads.
/// Temporarily pinned to `v2.1.0dev` for pre-release testing with colleagues;
/// switch back to `.../releases/latest/download` for the final production release.
/// Can also be overridden via `RICE2NET_PACK_BASE_URL` or `download_url` in `packs-manifest.json`.
pub const DEFAULT_PACK_BASE_URL: &str =
    "https://github.com/m13paiva/Rice2Net/releases/download/v2.1.0dev";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PackManifestEntry {
    pub filename: String,
    pub raw_bytes: u64,
    pub raw_sha256: String,
    pub gz_filename: Option<String>,
    pub gz_bytes: Option<u64>,
    pub gz_sha256: Option<String>,
    pub download_url: Option<String>,
    pub counts: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PacksManifest {
    pub schema_version: String,
    pub exported_at: Option<String>,
    pub gene_count: usize,
    pub gene_id_sha256: String,
    pub packs: HashMap<String, PackManifestEntry>,
}

pub struct AppState {
    pub resource_dir: PathBuf,
    pub packs_dir: PathBuf,
    pub manifest: Option<PacksManifest>,
    pub gene_id_sha256: String,
    pub meta_path: PathBuf,
    pub catalog: Arc<GeneCatalog>,
    pub meta_conn: Mutex<Connection>,
    pub ora_index: OnceLock<Arc<OraIndex>>,
    pub motifs_path: RwLock<Option<PathBuf>>,
    pub motifs_conn: RwLock<Option<Arc<Mutex<Connection>>>>,
    pub motif_index: RwLock<Option<Arc<MotifIndex>>>,
    pub motifs_extracting: RwLock<bool>,
    pub motifs_error: RwLock<Option<String>>,
    pub coexp_path: RwLock<Option<PathBuf>>,
    pub coexp_conn: RwLock<Option<Arc<Mutex<Connection>>>>,
}

pub fn open_readonly_sqlite(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open SQLite {}: {e}", path.display()))?;
    let _ = conn.execute_batch("PRAGMA cache_size = -32768; PRAGMA temp_store = MEMORY;");
    Ok(conn)
}

pub fn read_db_meta(conn: &Connection) -> Result<HashMap<String, String>, String> {
    let mut stmt = conn
        .prepare("SELECT key, value FROM db_meta")
        .map_err(|e| format!("Invalid Rice2Net database (missing db_meta): {e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| format!("Failed reading db_meta: {e}"))?;
    let mut out = HashMap::new();
    for rec in rows {
        let (k, v) = rec.map_err(|e| format!("db_meta row error: {e}"))?;
        out.insert(k, v);
    }
    Ok(out)
}

pub fn validate_pack_db(
    path: &Path,
    expected_pack_type: &str,
    expected_gene_hash: &str,
) -> Result<Connection, String> {
    let conn = open_readonly_sqlite(path)?;
    let meta = read_db_meta(&conn)?;
    let sv = meta.get("schema_version").map(String::as_str).unwrap_or("");
    if sv != REQUIRED_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported pack schema_version '{sv}' (expected '{REQUIRED_SCHEMA_VERSION}')."
        ));
    }
    let pt = meta.get("pack_type").map(String::as_str).unwrap_or("");
    if pt != expected_pack_type {
        return Err(format!(
            "Wrong pack file: got pack_type='{pt}', expected '{expected_pack_type}'."
        ));
    }
    let gh = meta.get("gene_id_sha256").map(String::as_str).unwrap_or("");
    if !expected_gene_hash.is_empty() && gh != expected_gene_hash {
        return Err(format!(
            "Pack gene_id_sha256 mismatch ({gh} != {expected_gene_hash}). Re-export matching packs."
        ));
    }
    Ok(conn)
}

/// Locates a bundled resource file across Tauri bundle layouts AND local workspace dev builds.
pub fn locate_bundled_resource(resource_dir: &Path, filename: &str) -> Option<PathBuf> {
    let candidates = [
        resource_dir.join("resources").join(filename),
        resource_dir.join(filename),
        // Local `cargo test` / `tauri dev` fallbacks
        PathBuf::from("src-tauri/resources").join(filename),
        PathBuf::from("resources").join(filename),
        PathBuf::from("desktop_data").join(filename),
        PathBuf::from("../desktop_data").join(filename),
    ];
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

impl AppState {
    pub fn initialize(resource_dir: PathBuf, packs_dir: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&packs_dir)
            .map_err(|e| format!("Failed creating packs dir {}: {e}", packs_dir.display()))?;

        let manifest: Option<PacksManifest> =
            locate_bundled_resource(&resource_dir, "packs-manifest.json")
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|s| serde_json::from_str(&s).ok());

        // 1. Core rice_metadata.db (required, bundled directly in installer)
        let meta_path = locate_bundled_resource(&resource_dir, "rice_metadata.db").ok_or_else(
            || {
                format!(
                    "Core database rice_metadata.db not found in resource_dir ({})",
                    resource_dir.display()
                )
            },
        )?;
        let meta_conn = open_readonly_sqlite(&meta_path)?;
        let meta_kv = read_db_meta(&meta_conn)?;
        let sv = meta_kv
            .get("schema_version")
            .map(String::as_str)
            .unwrap_or("");
        if sv != REQUIRED_SCHEMA_VERSION {
            return Err(format!(
                "rice_metadata.db schema_version '{sv}' != expected '{REQUIRED_SCHEMA_VERSION}'"
            ));
        }
        let gene_id_sha256 = meta_kv
            .get("gene_id_sha256")
            .cloned()
            .unwrap_or_default();

        let catalog = Arc::new(GeneCatalog::load_from_db(&meta_conn)?);

        // 2. Check if rice_motifs.db is already extracted in packs_dir
        let mut motifs_path = None;
        let mut motifs_conn = None;
        let mut motif_index = None;
        let candidate_motifs = packs_dir.join("rice_motifs.db");
        if candidate_motifs.is_file() {
            if let Ok(conn) = validate_pack_db(&candidate_motifs, "motifs", &gene_id_sha256) {
                if let Ok(idx) = MotifIndex::load_from_db(&conn) {
                    motifs_path = Some(candidate_motifs);
                    motifs_conn = Some(Arc::new(Mutex::new(conn)));
                    motif_index = Some(Arc::new(idx));
                }
            }
        }

        // 3. Check if optional rice_coexpression.db is installed in packs_dir
        let mut coexp_path = None;
        let mut coexp_conn = None;
        let candidate_coexp = packs_dir.join("rice_coexpression.db");
        if candidate_coexp.is_file() {
            if let Ok(conn) = validate_pack_db(&candidate_coexp, "coexpression", &gene_id_sha256) {
                coexp_path = Some(candidate_coexp);
                coexp_conn = Some(Arc::new(Mutex::new(conn)));
            }
        }

        Ok(Self {
            resource_dir,
            packs_dir,
            manifest,
            gene_id_sha256,
            meta_path,
            catalog,
            meta_conn: Mutex::new(meta_conn),
            ora_index: OnceLock::new(),
            motifs_path: RwLock::new(motifs_path),
            motifs_conn: RwLock::new(motifs_conn),
            motif_index: RwLock::new(motif_index),
            motifs_extracting: RwLock::new(false),
            motifs_error: RwLock::new(None),
            coexp_path: RwLock::new(coexp_path),
            coexp_conn: RwLock::new(coexp_conn),
        })
    }

    pub fn get_or_load_ora_index(&self) -> Result<Arc<OraIndex>, String> {
        if let Some(idx) = self.ora_index.get() {
            return Ok(Arc::clone(idx));
        }
        let conn = self
            .meta_conn
            .lock()
            .map_err(|_| "metadata DB lock poisoned".to_string())?;
        let loaded = Arc::new(OraIndex::load_from_db(&conn)?);
        let _ = self.ora_index.set(Arc::clone(&loaded));
        Ok(loaded)
    }

    pub fn is_motifs_installed(&self) -> bool {
        self.motifs_conn
            .read()
            .map(|g| g.is_some())
            .unwrap_or(false)
    }

    pub fn is_coexp_installed(&self) -> bool {
        self.coexp_conn
            .read()
            .map(|g| g.is_some())
            .unwrap_or(false)
    }

    pub fn attach_motifs_pack(&self, path: PathBuf) -> Result<(), String> {
        let conn = validate_pack_db(&path, "motifs", &self.gene_id_sha256)?;
        let idx = Arc::new(MotifIndex::load_from_db(&conn)?);
        let conn_arc = Arc::new(Mutex::new(conn));
        if let Ok(mut g) = self.motifs_path.write() {
            *g = Some(path);
        }
        if let Ok(mut g) = self.motifs_conn.write() {
            *g = Some(conn_arc);
        }
        if let Ok(mut g) = self.motif_index.write() {
            *g = Some(idx);
        }
        if let Ok(mut g) = self.motifs_error.write() {
            *g = None;
        }
        Ok(())
    }

    pub fn attach_coexp_pack(&self, path: PathBuf) -> Result<(), String> {
        let conn = validate_pack_db(&path, "coexpression", &self.gene_id_sha256)?;
        let conn_arc = Arc::new(Mutex::new(conn));
        if let Ok(mut g) = self.coexp_path.write() {
            *g = Some(path);
        }
        if let Ok(mut g) = self.coexp_conn.write() {
            *g = Some(conn_arc);
        }
        Ok(())
    }

    pub fn detach_coexp_pack(&self) {
        if let Ok(mut g) = self.coexp_conn.write() {
            *g = None;
        }
        if let Ok(mut g) = self.coexp_path.write() {
            *g = None;
        }
    }
}
