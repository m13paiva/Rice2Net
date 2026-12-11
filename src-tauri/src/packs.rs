use crate::db::{
    locate_bundled_resource, validate_pack_db, AppState, DEFAULT_PACK_BASE_URL,
};
use flate2::read::GzDecoder;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackProgressEvent {
    pub pack_id: String,
    pub phase: String, // "downloading" | "extracting" | "verifying" | "ready" | "error"
    pub percent: f64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackItemStatus {
    pub id: String,
    pub name: String,
    pub description: String,
    pub bundled: bool,
    pub removable: bool,
    pub installed: bool,
    pub busy: bool,
    pub error: Option<String>,
    pub path: Option<String>,
    pub installed_bytes: Option<u64>,
    pub expected_raw_bytes: Option<u64>,
    pub expected_gz_bytes: Option<u64>,
    pub download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllPacksStatus {
    pub schema_version: String,
    pub packs_dir: String,
    pub metadata: PackItemStatus,
    pub motifs: PackItemStatus,
    pub coexpression: PackItemStatus,
}

fn emit_progress(app: &AppHandle, ev: PackProgressEvent) {
    let _ = app.emit("pack-progress", ev);
}

fn hex_digest(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

fn is_gzip_file(path: &Path) -> Result<bool, String> {
    let mut f = File::open(path).map_err(|e| format!("Cannot open {}: {e}", path.display()))?;
    let mut magic = [0u8; 2];
    let n = f
        .read(&mut magic)
        .map_err(|e| format!("Cannot read header of {}: {e}", path.display()))?;
    Ok(n == 2 && magic == [0x1f, 0x8b])
}

fn extract_or_copy_stream<R: Read>(
    mut reader: R,
    dst_tmp: &Path,
    expected_raw_bytes: u64,
    expected_raw_sha256: Option<&str>,
    app: Option<&AppHandle>,
    pack_id: &str,
    phase: &str,
    label: &str,
) -> Result<(u64, String), String> {
    let out_file = File::create(dst_tmp)
        .map_err(|e| format!("Failed creating {}: {e}", dst_tmp.display()))?;
    let mut writer = BufWriter::with_capacity(1024 * 1024, out_file);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 512 * 1024];
    let mut written: u64 = 0;
    let mut last_pct: i32 = -1;

    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("Stream read error while {phase} {pack_id}: {e}"))?;
        if n == 0 {
            break;
        }
        writer
            .write_all(&buf[..n])
            .map_err(|e| format!("Disk write error while {phase} {pack_id}: {e}"))?;
        hasher.update(&buf[..n]);
        written += n as u64;

        if let Some(handle) = app {
            let pct = if expected_raw_bytes > 0 {
                ((written as f64 / expected_raw_bytes as f64) * 100.0).min(99.0)
            } else {
                0.0
            };
            let pct_int = pct as i32;
            if pct_int != last_pct {
                last_pct = pct_int;
                emit_progress(
                    handle,
                    PackProgressEvent {
                        pack_id: pack_id.to_string(),
                        phase: phase.to_string(),
                        percent: pct,
                        bytes_done: written,
                        bytes_total: expected_raw_bytes,
                        message: format!("{label} ({pct_int}%)..."),
                    },
                );
            }
        }
    }

    writer
        .flush()
        .map_err(|e| format!("Flush error for {}: {e}", dst_tmp.display()))?;
    drop(writer);

    let computed_sha = hex_digest(&hasher.finalize());
    if let Some(expected_sha) = expected_raw_sha256 {
        if !expected_sha.is_empty() && computed_sha != expected_sha {
            let _ = fs::remove_file(dst_tmp);
            return Err(format!(
                "SHA-256 checksum mismatch for {pack_id} (got {computed_sha}, expected {expected_sha})."
            ));
        }
    }

    Ok((written, computed_sha))
}

/// Automatically extracts bundled `rice_motifs.db.gz` on first launch into
/// `app_data_dir()/packs/rice_motifs.db` and hot-attaches it.
pub fn extract_bundled_motifs_blocking(
    state: Arc<AppState>,
    app: Option<AppHandle>,
) -> Result<(), String> {
    if state.is_motifs_installed() {
        return Ok(());
    }

    {
        let mut busy = state
            .motifs_extracting
            .write()
            .map_err(|_| "motifs lock poisoned".to_string())?;
        if *busy {
            return Ok(());
        }
        *busy = true;
    }

    let result = (|| -> Result<(), String> {
        let Some(gz_src) = locate_bundled_resource(&state.resource_dir, "rice_motifs.db.gz") else {
            // Dev fallback: check if uncompressed rice_motifs.db is present in desktop_data/
            if let Some(raw_src) = locate_bundled_resource(&state.resource_dir, "rice_motifs.db") {
                state.attach_motifs_pack(raw_src)?;
                return Ok(());
            }
            return Err(
                "Bundled promoter motifs pack (rice_motifs.db.gz) not found in application resources."
                    .to_string(),
            );
        };

        let expected_raw_bytes = state
            .manifest
            .as_ref()
            .and_then(|m| m.packs.get("motifs"))
            .map(|p| p.raw_bytes)
            .unwrap_or(724_127_744);
        let expected_raw_sha = state
            .manifest
            .as_ref()
            .and_then(|m| m.packs.get("motifs"))
            .map(|p| p.raw_sha256.clone());

        let dst_final = state.packs_dir.join("rice_motifs.db");
        let dst_tmp = state.packs_dir.join("rice_motifs.db.tmp");
        let _ = fs::remove_file(&dst_tmp);

        if let Some(ref handle) = app {
            emit_progress(
                handle,
                PackProgressEvent {
                    pack_id: "motifs".to_string(),
                    phase: "extracting".to_string(),
                    percent: 0.0,
                    bytes_done: 0,
                    bytes_total: expected_raw_bytes,
                    message: "First-time setup: unpacking Promoter-Binding Motifs database...".to_string(),
                },
            );
        }

        let in_file =
            File::open(&gz_src).map_err(|e| format!("Failed opening {}: {e}", gz_src.display()))?;
        let decoder = GzDecoder::new(BufReader::with_capacity(512 * 1024, in_file));

        extract_or_copy_stream(
            decoder,
            &dst_tmp,
            expected_raw_bytes,
            expected_raw_sha.as_deref(),
            app.as_ref(),
            "motifs",
            "extracting",
            "Unpacking Promoter-Binding Motifs database",
        )?;

        if let Some(ref handle) = app {
            emit_progress(
                handle,
                PackProgressEvent {
                    pack_id: "motifs".to_string(),
                    phase: "verifying".to_string(),
                    percent: 99.0,
                    bytes_done: expected_raw_bytes,
                    bytes_total: expected_raw_bytes,
                    message: "Verifying Promoter-Binding Motifs database...".to_string(),
                },
            );
        }

        // Validate schema & gene_id_sha256 before atomic swap
        let _ = validate_pack_db(&dst_tmp, "motifs", &state.gene_id_sha256).inspect_err(|_| {
            let _ = fs::remove_file(&dst_tmp);
        })?;

        fs::rename(&dst_tmp, &dst_final).map_err(|e| {
            let _ = fs::remove_file(&dst_tmp);
            format!("Failed finalizing rice_motifs.db: {e}")
        })?;

        state.attach_motifs_pack(dst_final)?;

        if let Some(ref handle) = app {
            emit_progress(
                handle,
                PackProgressEvent {
                    pack_id: "motifs".to_string(),
                    phase: "ready".to_string(),
                    percent: 100.0,
                    bytes_done: expected_raw_bytes,
                    bytes_total: expected_raw_bytes,
                    message: "Promoter-Binding Motifs database ready.".to_string(),
                },
            );
        }
        Ok(())
    })();

    if let Ok(mut busy) = state.motifs_extracting.write() {
        *busy = false;
    }
    if let Err(ref err_msg) = result {
        if let Ok(mut e) = state.motifs_error.write() {
            *e = Some(err_msg.clone());
        }
        if let Some(ref handle) = app {
            emit_progress(
                handle,
                PackProgressEvent {
                    pack_id: "motifs".to_string(),
                    phase: "error".to_string(),
                    percent: 0.0,
                    bytes_done: 0,
                    bytes_total: 0,
                    message: err_msg.clone(),
                },
            );
        }
    }

    result
}

pub fn import_pack_from_path_blocking(
    state: Arc<AppState>,
    app: Option<AppHandle>,
    pack_id: &str,
    src_path: &Path,
) -> Result<AllPacksStatus, String> {
    let (target_filename, expected_type, label) = match pack_id {
        "coexpression" => (
            "rice_coexpression.db",
            "coexpression",
            "Installing Reference Coexpression & Clusters pack",
        ),
        "motifs" => (
            "rice_motifs.db",
            "motifs",
            "Installing Promoter-Binding Motifs pack",
        ),
        _ => return Err(format!("Unsupported pack_id: {pack_id}")),
    };

    if !src_path.is_file() {
        return Err(format!("Selected file does not exist: {}", src_path.display()));
    }

    let expected_raw_bytes = state
        .manifest
        .as_ref()
        .and_then(|m| m.packs.get(pack_id))
        .map(|p| p.raw_bytes)
        .unwrap_or_else(|| fs::metadata(src_path).map(|m| m.len()).unwrap_or(0));

    let dst_final = state.packs_dir.join(target_filename);
    let dst_tmp = state.packs_dir.join(format!("{target_filename}.tmp"));
    let _ = fs::remove_file(&dst_tmp);

    let gzipped = is_gzip_file(src_path)?;
    let in_file =
        File::open(src_path).map_err(|e| format!("Failed opening {}: {e}", src_path.display()))?;
    let buf_reader = BufReader::with_capacity(512 * 1024, in_file);

    if gzipped {
        let decoder = GzDecoder::new(buf_reader);
        extract_or_copy_stream(
            decoder,
            &dst_tmp,
            expected_raw_bytes,
            None, // Validated via db_meta schema_version + gene_id_sha256 right below
            app.as_ref(),
            pack_id,
            "extracting",
            label,
        )?;
    } else {
        extract_or_copy_stream(
            buf_reader,
            &dst_tmp,
            expected_raw_bytes,
            None,
            app.as_ref(),
            pack_id,
            "extracting",
            label,
        )?;
    }

    if let Some(ref handle) = app {
        emit_progress(
            handle,
            PackProgressEvent {
                pack_id: pack_id.to_string(),
                phase: "verifying".to_string(),
                percent: 99.0,
                bytes_done: expected_raw_bytes,
                bytes_total: expected_raw_bytes,
                message: "Verifying SQLite schema & gene catalog compatibility...".to_string(),
            },
        );
    }

    let _ = validate_pack_db(&dst_tmp, expected_type, &state.gene_id_sha256).inspect_err(|_| {
        let _ = fs::remove_file(&dst_tmp);
    })?;

    if pack_id == "coexpression" {
        state.detach_coexp_pack();
    }

    fs::rename(&dst_tmp, &dst_final).map_err(|e| {
        let _ = fs::remove_file(&dst_tmp);
        format!("Failed installing {target_filename}: {e}")
    })?;

    match pack_id {
        "coexpression" => state.attach_coexp_pack(dst_final)?,
        "motifs" => state.attach_motifs_pack(dst_final)?,
        _ => {}
    }

    if let Some(ref handle) = app {
        emit_progress(
            handle,
            PackProgressEvent {
                pack_id: pack_id.to_string(),
                phase: "ready".to_string(),
                percent: 100.0,
                bytes_done: expected_raw_bytes,
                bytes_total: expected_raw_bytes,
                message: "Data pack installed and ready.".to_string(),
            },
        );
    }

    Ok(build_packs_status(&state))
}

pub fn download_pack_blocking(
    state: Arc<AppState>,
    app: Option<AppHandle>,
    pack_id: &str,
    url_override: Option<String>,
) -> Result<AllPacksStatus, String> {
    let manifest_entry = state
        .manifest
        .as_ref()
        .and_then(|m| m.packs.get(pack_id));
    let expected_gz_bytes = manifest_entry.and_then(|e| e.gz_bytes);
    let expected_gz_sha = manifest_entry.and_then(|e| e.gz_sha256.clone());

    let env_base = std::env::var("RICE2NET_PACK_BASE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| s.starts_with("https://") || s.starts_with("http://"));
    let base_url = env_base.as_deref().unwrap_or(DEFAULT_PACK_BASE_URL);

    let has_override = url_override
        .as_deref()
        .map(|u| !u.trim().is_empty())
        .unwrap_or(false);
    let url = url_override
        .filter(|u| !u.trim().is_empty())
        .or_else(|| {
            env_base.as_ref().map(|base| match pack_id {
                "coexpression" => format!("{base}/rice_coexpression.db.gz"),
                "motifs" => format!("{base}/rice_motifs.db.gz"),
                _ => String::new(),
            })
        })
        .or_else(|| manifest_entry.and_then(|e| e.download_url.clone()))
        .unwrap_or_else(|| match pack_id {
            "coexpression" => format!("{base_url}/rice_coexpression.db.gz"),
            "motifs" => format!("{base_url}/rice_motifs.db.gz"),
            _ => String::new(),
        });

    if url.is_empty() || (!url.starts_with("https://") && !url.starts_with("http://")) {
        return Err(format!("No valid download URL configured for pack '{pack_id}'."));
    }

    let dl_tmp: PathBuf = state.packs_dir.join(format!("{pack_id}.download.tmp"));
    let _ = fs::remove_file(&dl_tmp);

    if let Some(ref handle) = app {
        emit_progress(
            handle,
            PackProgressEvent {
                pack_id: pack_id.to_string(),
                phase: "downloading".to_string(),
                percent: 0.0,
                bytes_done: 0,
                bytes_total: expected_gz_bytes.unwrap_or(0),
                message: format!("Connecting to download {pack_id} pack..."),
            },
        );
    }

    let result: Result<AllPacksStatus, String> = (|| {
        let client = reqwest::blocking::Client::builder()
            .user_agent("Rice2Net-Desktop/2.1.0")
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;

        let mut resp = client
            .get(&url)
            .send()
            .map_err(|e| format!("Download failed ({url}): {e}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            if status.as_u16() == 404 {
                return Err(format!(
                    "Online pack file is not published yet (HTTP 404 at {url}). Once rice_coexpression.db.gz is uploaded to GitHub Releases this button will download it automatically; meanwhile you can use 'Import Local File'."
                ));
            }
            return Err(format!(
                "Download failed with HTTP {} from {}. You can also import the .db.gz file offline via 'Import Local File'.",
                status, url
            ));
        }

        let total_bytes = resp
            .content_length()
            .or(expected_gz_bytes)
            .unwrap_or(0);

        let out_file = File::create(&dl_tmp)
            .map_err(|e| format!("Failed creating temp download file: {e}"))?;
        let mut writer = BufWriter::with_capacity(512 * 1024, out_file);
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 256 * 1024];
        let mut downloaded: u64 = 0;
        let mut last_pct: i32 = -1;

        loop {
            let n = resp
                .read(&mut buf)
                .map_err(|e| format!("Network read error while downloading {pack_id}: {e}"))?;
            if n == 0 {
                break;
            }
            writer
                .write_all(&buf[..n])
                .map_err(|e| format!("Disk write error: {e}"))?;
            hasher.update(&buf[..n]);
            downloaded += n as u64;

            if let Some(ref handle) = app {
                let pct = if total_bytes > 0 {
                    ((downloaded as f64 / total_bytes as f64) * 100.0).min(99.0)
                } else {
                    0.0
                };
                let pct_int = pct as i32;
                if pct_int != last_pct {
                    last_pct = pct_int;
                    emit_progress(
                        handle,
                        PackProgressEvent {
                            pack_id: pack_id.to_string(),
                            phase: "downloading".to_string(),
                            percent: pct,
                            bytes_done: downloaded,
                            bytes_total: total_bytes,
                            message: format!(
                                "Downloading {pack_id} pack ({:.1} / {:.1} MB)...",
                                downloaded as f64 / (1024.0 * 1024.0),
                                total_bytes as f64 / (1024.0 * 1024.0)
                            ),
                        },
                    );
                }
            }
        }
        writer.flush().map_err(|e| format!("Flush error: {e}"))?;
        drop(writer);

        // Verify compressed SHA-256 if downloading the manifest-pinned file (no custom override)
        if !has_override {
            if let Some(ref exp_sha) = expected_gz_sha {
                let got = hex_digest(&hasher.finalize());
                if got != *exp_sha {
                    return Err(format!(
                        "Downloaded archive checksum mismatch for {pack_id} (got {got}, expected {exp_sha})."
                    ));
                }
            }
        }

        import_pack_from_path_blocking(state, app.clone(), pack_id, &dl_tmp)
    })();

    let _ = fs::remove_file(&dl_tmp);

    if let Err(ref err_msg) = result {
        if let Some(ref handle) = app {
            emit_progress(
                handle,
                PackProgressEvent {
                    pack_id: pack_id.to_string(),
                    phase: "error".to_string(),
                    percent: 0.0,
                    bytes_done: 0,
                    bytes_total: 0,
                    message: err_msg.clone(),
                },
            );
        }
    }

    result
}

pub fn remove_pack_blocking(state: &AppState, pack_id: &str) -> Result<AllPacksStatus, String> {
    if pack_id != "coexpression" {
        return Err("Only optional extra packs (coexpression) can be removed.".to_string());
    }
    state.detach_coexp_pack();
    let target = state.packs_dir.join("rice_coexpression.db");
    if target.is_file() {
        fs::remove_file(&target)
            .map_err(|e| format!("Failed deleting {}: {e}", target.display()))?;
    }
    Ok(build_packs_status(state))
}

pub fn build_packs_status(state: &AppState) -> AllPacksStatus {
    let manifest_pack = |key: &str| {
        state
            .manifest
            .as_ref()
            .and_then(|m| m.packs.get(key))
    };

    let meta_size = fs::metadata(&state.meta_path).ok().map(|m| m.len());
    let motifs_path = state.motifs_path.read().ok().and_then(|g| g.clone());
    let motifs_size = motifs_path
        .as_ref()
        .and_then(|p| fs::metadata(p).ok().map(|m| m.len()));
    let motifs_busy = state.motifs_extracting.read().map(|g| *g).unwrap_or(false);
    let motifs_err = state.motifs_error.read().ok().and_then(|g| g.clone());

    let coexp_path = state.coexp_path.read().ok().and_then(|g| g.clone());
    let coexp_size = coexp_path
        .as_ref()
        .and_then(|p| fs::metadata(p).ok().map(|m| m.len()));

    let coexp_m = manifest_pack("coexpression");
    let coexp_url = coexp_m
        .and_then(|e| e.download_url.clone())
        .unwrap_or_else(|| format!("{DEFAULT_PACK_BASE_URL}/rice_coexpression.db.gz"));

    AllPacksStatus {
        schema_version: crate::db::REQUIRED_SCHEMA_VERSION.to_string(),
        packs_dir: state.packs_dir.to_string_lossy().to_string(),
        metadata: PackItemStatus {
            id: "metadata".to_string(),
            name: "Core Rice Genome Annotations & ORA".to_string(),
            description: "46,036 rice genes, multi-format aliases, GO/MapMan/KEGG/UniProt annotations, and pre-propagated GO DAG ORA index.".to_string(),
            bundled: true,
            removable: false,
            installed: true,
            busy: false,
            error: None,
            path: Some(state.meta_path.to_string_lossy().to_string()),
            installed_bytes: meta_size,
            expected_raw_bytes: manifest_pack("metadata").map(|e| e.raw_bytes).or(meta_size),
            expected_gz_bytes: None,
            download_url: None,
        },
        motifs: PackItemStatus {
            id: "motifs".to_string(),
            name: "Promoter-Binding Motifs & PWMs".to_string(),
            description: "501 motifs with PWM sequence logos, 984 TF–motif links, and 11.58M promoter binding sites across PlantTFDB, JASPAR & CIS-BP.".to_string(),
            bundled: true,
            removable: false,
            installed: state.is_motifs_installed(),
            busy: motifs_busy,
            error: motifs_err,
            path: motifs_path.map(|p| p.to_string_lossy().to_string()),
            installed_bytes: motifs_size,
            expected_raw_bytes: manifest_pack("motifs").map(|e| e.raw_bytes),
            expected_gz_bytes: manifest_pack("motifs").and_then(|e| e.gz_bytes),
            download_url: None,
        },
        coexpression: PackItemStatus {
            id: "coexpression".to_string(),
            name: "Reference Coexpression Network & Clusters".to_string(),
            description: "Optional extra pack: 1,556,409 signed z ≥ 1.0 coexpression edges, 21,169 precomputed layouts, 14 curated functional clusters & 2,270 precomputed ORA terms.".to_string(),
            bundled: false,
            removable: true,
            installed: state.is_coexp_installed(),
            busy: false,
            error: None,
            path: coexp_path.map(|p| p.to_string_lossy().to_string()),
            installed_bytes: coexp_size,
            expected_raw_bytes: coexp_m.map(|e| e.raw_bytes),
            expected_gz_bytes: coexp_m.and_then(|e| e.gz_bytes),
            download_url: Some(coexp_url),
        },
    }
}
