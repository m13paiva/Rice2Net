pub mod catalog;
pub mod coexpression;
pub mod db;
pub mod io;
pub mod motifs;
pub mod ora;
pub mod packs;

use catalog::{
    query_node_metadata, query_nodes_metadata_batch, BatchNodesMetadataResponse,
    ResolveNodesResponse,
};
use coexpression::{
    query_clusters, query_expand_node, query_global_network_gene_ints, query_init_network,
    query_network_meta, query_node_neighbor_count, query_subnetwork, ClustersResponse,
    CompactNetworkResponse, ExpandNodeParams, ExpandNodeResponse, NeighborCountResponse,
    NetworkMetaDto, SubnetworkParams,
};
use db::AppState;
use io::{
    open_external_url_in_browser, open_text_file_with_dialog, pick_pack_file_with_dialog,
    save_file_with_dialog, OpenTextFileResponse, SaveFileResponse,
};
use motifs::{BindsBatchResponse, BindsPairInput, BindsResponse, EdgePairInput, RegulatesResponse};
use ora::{
    execute_get_term_genes, execute_ora_for_clusters, execute_ora_for_modules, OraResponseDto,
    RunOraForModulesPayload, RunOraPayload, TermGenesPayload, TermGenesResponseDto,
};
use packs::{
    build_packs_status, download_pack_blocking, extract_bundled_motifs_blocking,
    import_pack_from_path_blocking, remove_pack_blocking, AllPacksStatus,
};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

type SharedState = Arc<AppState>;

fn require_coexp_conn(state: &AppState) -> Result<Arc<std::sync::Mutex<rusqlite::Connection>>, String> {
    state
        .coexp_conn
        .read()
        .map_err(|_| "coexpression lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| {
            "COEXPRESSION_PACK_MISSING: The optional Reference Coexpression Network & Clusters pack is not installed yet. Open 'Data Packs' to download or import rice_coexpression.db.gz."
                .to_string()
        })
}

fn require_motifs(
    state: &AppState,
) -> Result<(Arc<std::sync::Mutex<rusqlite::Connection>>, Arc<motifs::MotifIndex>), String> {
    if state.motifs_extracting.read().map(|g| *g).unwrap_or(false) {
        return Err(
            "MOTIFS_PACK_EXTRACTING: The Promoter-Binding Motifs database is finishing first-time setup. Please wait a few seconds and try again."
                .to_string(),
        );
    }
    let conn = state
        .motifs_conn
        .read()
        .map_err(|_| "motifs conn lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| {
            "MOTIFS_PACK_MISSING: Promoter-Binding Motifs database is not ready yet. Check 'Data Packs' for details."
                .to_string()
        })?;
    let idx = state
        .motif_index
        .read()
        .map_err(|_| "motifs index lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "MOTIFS_PACK_MISSING: Motif index unavailable.".to_string())?;
    Ok((conn, idx))
}

fn resolve_server_global_ints(
    state: &AppState,
    background_mode: Option<&str>,
    supplied_bg: Option<&[String]>,
    z_score_threshold: Option<f64>,
) -> Result<Option<HashSet<i64>>, String> {
    if background_mode != Some("global") {
        return Ok(None);
    }
    if supplied_bg.map(|s| !s.is_empty()).unwrap_or(false) {
        return Ok(None);
    }
    let maybe_conn = state
        .coexp_conn
        .read()
        .map_err(|_| "coexp lock poisoned".to_string())?
        .clone();
    let Some(conn_arc) = maybe_conn else {
        return Ok(None);
    };
    let conn = conn_arc
        .lock()
        .map_err(|_| "coexp conn lock poisoned".to_string())?;
    let ints = query_global_network_gene_ints(&conn, z_score_threshold)?;
    Ok(Some(ints))
}

// =========================================================================
// Tauri v2 IPC Commands (All 16 RICE2NET_API Methods + Packs + Native IO)
// =========================================================================

#[tauri::command]
async fn get_network_meta(state: State<'_, SharedState>) -> Result<NetworkMetaDto, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let coexp_arc = st
            .coexp_conn
            .read()
            .map_err(|_| "coexp lock poisoned".to_string())?
            .clone();
        let motifs_ok = st.is_motifs_installed();
        match coexp_arc {
            Some(c_arc) => {
                let conn = c_arc
                    .lock()
                    .map_err(|_| "coexp conn lock poisoned".to_string())?;
                query_network_meta(Some(&conn), &st.catalog, motifs_ok)
            }
            None => query_network_meta(None, &st.catalog, motifs_ok),
        }
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn init_network(state: State<'_, SharedState>) -> Result<CompactNetworkResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let c_arc = require_coexp_conn(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "coexp conn lock poisoned".to_string())?;
        query_init_network(&conn, &st.catalog)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn resolve_nodes(
    state: State<'_, SharedState>,
    ids: Vec<String>,
) -> Result<ResolveNodesResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || Ok(st.catalog.resolve_nodes_batch(&ids)))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_node_neighbor_count(
    state: State<'_, SharedState>,
    node_id: String,
    min_z: Option<f64>,
) -> Result<NeighborCountResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let c_arc = require_coexp_conn(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "coexp conn lock poisoned".to_string())?;
        query_node_neighbor_count(&conn, &st.catalog, &node_id, min_z)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_subnetwork_cmd(
    state: State<'_, SharedState>,
    params: SubnetworkParams,
) -> Result<CompactNetworkResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let c_arc = require_coexp_conn(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "coexp conn lock poisoned".to_string())?;
        query_subnetwork(&conn, &st.catalog, &params)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn expand_node_cmd(
    state: State<'_, SharedState>,
    params: ExpandNodeParams,
) -> Result<ExpandNodeResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let c_arc = require_coexp_conn(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "coexp conn lock poisoned".to_string())?;
        query_expand_node(&conn, &st.catalog, &params)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_global_network_genes(
    state: State<'_, SharedState>,
    min_z: Option<f64>,
) -> Result<Vec<String>, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let maybe_conn = st
            .coexp_conn
            .read()
            .map_err(|_| "coexp lock poisoned".to_string())?
            .clone();
        let Some(c_arc) = maybe_conn else {
            return Ok(Vec::new());
        };
        let conn = c_arc
            .lock()
            .map_err(|_| "coexp conn lock poisoned".to_string())?;
        let ints = query_global_network_gene_ints(&conn, min_z)?;
        Ok(ints
            .into_iter()
            .filter_map(|i| st.catalog.get_by_int(i).map(|g| g.id.clone()))
            .collect())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_clusters(state: State<'_, SharedState>) -> Result<ClustersResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let c_arc = require_coexp_conn(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "coexp conn lock poisoned".to_string())?;
        query_clusters(&conn, &st.catalog)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_node_metadata(
    state: State<'_, SharedState>,
    id: String,
) -> Result<Option<Value>, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = st
            .meta_conn
            .lock()
            .map_err(|_| "metadata lock poisoned".to_string())?;
        query_node_metadata(&conn, &st.catalog, &id)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_nodes_metadata_batch(
    state: State<'_, SharedState>,
    ids: Vec<String>,
) -> Result<BatchNodesMetadataResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = st
            .meta_conn
            .lock()
            .map_err(|_| "metadata lock poisoned".to_string())?;
        query_nodes_metadata_batch(&conn, &st.catalog, &ids)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn check_regulates(
    state: State<'_, SharedState>,
    pairs: Vec<EdgePairInput>,
    sources: Option<Vec<String>>,
) -> Result<RegulatesResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let (c_arc, idx) = require_motifs(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "motifs conn lock poisoned".to_string())?;
        idx.check_regulates(&conn, &st.catalog, &pairs, sources.as_deref())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_binds(
    state: State<'_, SharedState>,
    source: String,
    target: String,
    sources: Option<Vec<String>>,
) -> Result<BindsResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let (c_arc, idx) = require_motifs(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "motifs conn lock poisoned".to_string())?;
        let binds = idx.get_binds(&conn, &st.catalog, &source, &target, sources.as_deref(), true)?;
        Ok(BindsResponse { binds })
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_binds_batch(
    state: State<'_, SharedState>,
    pairs: Vec<BindsPairInput>,
    sources: Option<Vec<String>>,
) -> Result<BindsBatchResponse, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let (c_arc, idx) = require_motifs(&st)?;
        let conn = c_arc
            .lock()
            .map_err(|_| "motifs conn lock poisoned".to_string())?;
        idx.get_binds_batch(&conn, &st.catalog, &pairs, sources.as_deref())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn run_ora_for_modules(
    state: State<'_, SharedState>,
    payload: RunOraForModulesPayload,
) -> Result<OraResponseDto, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let ora_idx = st.get_or_load_ora_index()?;
        let server_global = resolve_server_global_ints(
            &st,
            payload.background_mode.as_deref(),
            payload.global_background.as_deref(),
            payload.z_score_threshold,
        )?;
        execute_ora_for_modules(&payload, server_global.as_ref(), &st.catalog, &ora_idx)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn run_ora(
    state: State<'_, SharedState>,
    payload: RunOraPayload,
) -> Result<OraResponseDto, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let ora_idx = st.get_or_load_ora_index()?;
        let server_global = resolve_server_global_ints(
            &st,
            payload.background_mode.as_deref(),
            payload.global_background.as_deref(),
            payload.z_score_threshold,
        )?;
        execute_ora_for_clusters(&payload, server_global.as_ref(), &st.catalog, &ora_idx)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn get_term_genes(
    state: State<'_, SharedState>,
    payload: TermGenesPayload,
) -> Result<TermGenesResponseDto, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let ora_idx = st.get_or_load_ora_index()?;
        let server_global = resolve_server_global_ints(
            &st,
            payload.background_mode.as_deref(),
            payload.background_genes.as_deref(),
            payload.z_score_threshold,
        )?;
        execute_get_term_genes(&payload, server_global.as_ref(), &st.catalog, &ora_idx)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

// =========================================================================
// Data Pack Management & Native IO Commands
// =========================================================================

#[tauri::command]
fn get_pack_status(state: State<'_, SharedState>) -> Result<AllPacksStatus, String> {
    Ok(build_packs_status(&state))
}

#[tauri::command]
async fn ensure_bundled_motifs_ready(
    app: AppHandle,
    state: State<'_, SharedState>,
) -> Result<AllPacksStatus, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        extract_bundled_motifs_blocking(Arc::clone(&st), Some(app))?;
        Ok(build_packs_status(&st))
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn import_pack_from_file(
    app: AppHandle,
    state: State<'_, SharedState>,
    pack_id: String,
) -> Result<Option<AllPacksStatus>, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected_path) = pick_pack_file_with_dialog(&app)? else {
            return Ok(None);
        };
        let status = import_pack_from_path_blocking(st, Some(app), &pack_id, &selected_path)?;
        Ok(Some(status))
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn download_pack(
    app: AppHandle,
    state: State<'_, SharedState>,
    pack_id: String,
    url_override: Option<String>,
) -> Result<AllPacksStatus, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        download_pack_blocking(st, Some(app), &pack_id, url_override)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn remove_pack(
    state: State<'_, SharedState>,
    pack_id: String,
) -> Result<AllPacksStatus, String> {
    let st = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || remove_pack_blocking(&st, &pack_id))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn save_export_file(
    app: AppHandle,
    default_filename: String,
    content_base64: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<SaveFileResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_file_with_dialog(
            &app,
            &default_filename,
            &content_base64,
            &filter_name,
            &extensions,
        )
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn open_text_file(
    app: AppHandle,
    title: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<OpenTextFileResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_text_file_with_dialog(&app, &title, &filter_name, &extensions)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    open_external_url_in_browser(&app, &url)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let resource_dir = app
                .path()
                .resource_dir()
                .unwrap_or_else(|_| std::path::PathBuf::from("."));
            let packs_dir = app
                .path()
                .app_data_dir()
                .map(|d| d.join("packs"))
                .unwrap_or_else(|_| std::path::PathBuf::from("packs"));

            let state = Arc::new(
                AppState::initialize(resource_dir, packs_dir)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?,
            );

            // Auto-extract bundled rice_motifs.db.gz in the background on first launch
            if !state.is_motifs_installed() {
                let st_bg = Arc::clone(&state);
                let handle_bg = app.handle().clone();
                std::thread::spawn(move || {
                    if let Err(err) = extract_bundled_motifs_blocking(st_bg, Some(handle_bg)) {
                        eprintln!("[Rice2Net] Background motifs extraction warning: {err}");
                    }
                });
            }

            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_network_meta,
            init_network,
            resolve_nodes,
            get_node_neighbor_count,
            query_subnetwork_cmd,
            expand_node_cmd,
            get_global_network_genes,
            get_clusters,
            get_node_metadata,
            get_nodes_metadata_batch,
            check_regulates,
            get_binds,
            get_binds_batch,
            run_ora_for_modules,
            run_ora,
            get_term_genes,
            get_pack_status,
            ensure_bundled_motifs_ready,
            import_pack_from_file,
            download_pack,
            remove_pack,
            save_export_file,
            open_text_file,
            open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Rice2Net Desktop");
}

// =========================================================================
// Rust Integration Tests Against Real Exported Schema v2.0.0 SQLite Packs
// =========================================================================
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn desktop_data_dir() -> PathBuf {
        let p1 = PathBuf::from("../desktop_data");
        if p1.is_dir() {
            return p1;
        }
        PathBuf::from("desktop_data")
    }

    #[test]
    fn test_full_sqlite_v2_backend_and_ora_math_parity() {
        let data_dir = desktop_data_dir();
        if !data_dir.join("rice_metadata.db").is_file() {
            eprintln!("Skipping integration test: desktop_data/ not found");
            return;
        }

        let tmp_packs = std::env::temp_dir().join("rice2net_rust_test_packs");
        let _ = std::fs::remove_dir_all(&tmp_packs);
        std::fs::create_dir_all(&tmp_packs).unwrap();

        let state = AppState::initialize(data_dir.clone(), tmp_packs.clone())
            .expect("AppState::initialize should succeed");

        assert_eq!(state.catalog.total_genes, 46_036);
        assert_eq!(state.catalog.connected_genes, 21_169);

        // Attach motifs & coexpression directly for test verification
        state
            .attach_motifs_pack(data_dir.join("rice_motifs.db"))
            .expect("attach motifs");
        state
            .attach_coexp_pack(data_dir.join("rice_coexpression.db"))
            .expect("attach coexp");

        // 1. Catalog & multi-format alias resolve
        let res = state.catalog.resolve_nodes_batch(&[
            "Os01g0174000".to_string(),
            "Os01t0174000-01".to_string(),
            "LOC_Os01g07880.1".to_string(),
            "Os01g07880".to_string(),
        ]);
        assert_eq!(res.resolved_by_id.len(), 4);
        for dto in res.resolved_by_id.values() {
            assert_eq!(dto.id, "Os01g0174000");
        }

        // 2. Single & batch node metadata
        {
            let m_conn = state.meta_conn.lock().unwrap();
            let meta = query_node_metadata(&m_conn, &state.catalog, "Os01g0174000")
                .unwrap()
                .expect("gene should exist");
            assert_eq!(meta["id"], "Os01g0174000");
            let batch = query_nodes_metadata_batch(
                &m_conn,
                &state.catalog,
                &["Os01g0174000".to_string(), "LOC_Os01g07880.1".to_string()],
            )
            .unwrap();
            assert_eq!(batch.nodes_by_id.len(), 2);
        }

        // 3. Coexpression meta, clusters (14 clusters + 2,270 ORA terms), subnetwork & expand
        let c_arc = require_coexp_conn(&state).unwrap();
        let clusters_res = {
            let c_conn = c_arc.lock().unwrap();
            let net_meta = query_network_meta(Some(&c_conn), &state.catalog, true).unwrap();
            assert_eq!(net_meta.total_edges, 1_556_409);
            assert_eq!(net_meta.connected_genes, 21_169);
            assert!((net_meta.min_z - 1.0).abs() < 1e-9);

            let sub = query_subnetwork(
                &c_conn,
                &state.catalog,
                &SubnetworkParams {
                    targets: vec!["Os01g0174000".to_string()],
                    depth: Some(1),
                    connect_neighbors: Some(true),
                    prune: Some(false),
                    min_z: Some(2.0),
                },
            )
            .unwrap();
            assert!(!sub.nodes.is_empty());

            let nbr_cnt = query_node_neighbor_count(&c_conn, &state.catalog, "Os01g0174000", Some(2.0)).unwrap();
            assert_eq!(nbr_cnt.count + 1, sub.nodes.len());

            query_clusters(&c_conn, &state.catalog).unwrap()
        };
        assert_eq!(clusters_res.clusters.len(), 14);
        let total_precomputed_terms: usize = clusters_res.clusters.iter().map(|c| c.terms_count).sum();
        assert_eq!(total_precomputed_terms, 2_270);

        // 4. Motifs + PWMs + 4-source filtering
        {
            let (mot_conn_arc, mot_idx) = require_motifs(&state).unwrap();
            let mot_conn = mot_conn_arc.lock().unwrap();
            assert_eq!(mot_idx.by_int.iter().flatten().count(), 501);
            // Verify every motif has a PWM
            assert!(mot_idx.by_int.iter().flatten().all(|m| m.pwm.is_some()));

            // Pick a known TF with motifs and check self-or-target binds
            let tf_int = *mot_idx.tf_motifs.keys().next().unwrap();
            let tf_id = state.catalog.get_by_int(tf_int).unwrap().id.clone();
            let tgt_int: i64 = mot_conn
                .query_row(
                    "SELECT target_gene_int_id FROM binds WHERE motif_int_id = ?1 LIMIT 1",
                    [mot_idx.tf_motifs[&tf_int][0].0],
                    |r| r.get(0),
                )
                .unwrap();
            let tgt_id = state.catalog.get_by_int(tgt_int).unwrap().id.clone();

            let reg = mot_idx
                .check_regulates(
                    &mot_conn,
                    &state.catalog,
                    &[EdgePairInput {
                        s: tf_id.clone(),
                        t: tgt_id.clone(),
                    }],
                    None,
                )
                .unwrap();
            assert_eq!(reg.edges.len(), 1);
            let binds = mot_idx
                .get_binds(&mot_conn, &state.catalog, &tf_id, &tgt_id, None, true)
                .unwrap();
            assert!(!binds.is_empty());
            assert!(binds[0].pwm.is_some());
        }

        // 5. Native Rust ORA statistical parity vs Neo4j's precomputed Cluster 1 ENRICHED_IN!
        let ora_idx = state.get_or_load_ora_index().unwrap();
        let c1 = &clusters_res.clusters[0];
        let global_ints = {
            let c_conn = c_arc.lock().unwrap();
            query_global_network_gene_ints(&c_conn, None).unwrap()
        };
        let ora_out = execute_ora_for_clusters(
            &RunOraPayload {
                nodes: Some(c1.genes.clone()),
                clusters: vec![ora::InputClusterDto {
                    id: Some(c1.id.clone()),
                    name: Some(c1.name.clone()),
                    color: c1.color.clone(),
                    custom_color: Some(true),
                    genes: c1.genes.clone(),
                }],
                background_mode: Some("global".to_string()),
                custom_background: None,
                global_background: None,
                z_score_threshold: None,
                annotated_only: Some(true),
                pval_threshold: Some(0.05),
            },
            Some(&global_ints),
            &state.catalog,
            &ora_idx,
        )
        .unwrap();

        let rust_c1 = &ora_out.clusters[0];
        assert_eq!(
            rust_c1.terms_count, c1.terms_count,
            "Rust ORA term count ({}) must exactly match Neo4j precomputed ENRICHED_IN count ({}) for Cluster 1!",
            rust_c1.terms_count, c1.terms_count
        );

        let neo_by_key: std::collections::HashMap<(&str, &str), &coexpression::ClusterOraTermDto> =
            c1.terms
                .iter()
                .map(|t| ((t.source.as_str(), t.term_id.as_str()), t))
                .collect();

        for rt in &rust_c1.terms {
            let nt = neo_by_key
                .get(&(rt.source.as_str(), rt.term_id.as_str()))
                .unwrap_or_else(|| panic!("Unexpected Rust ORA term: {}:{}", rt.source, rt.term_id));
            assert_eq!(rt.overlap as i64, nt.overlap);
            assert_eq!(rt.query_size as i64, nt.query_size);
            assert_eq!(rt.term_size as i64, nt.term_size);
            assert_eq!(rt.background_size as i64, nt.background_size);
            assert!((rt.fold_enrichment - nt.fold_enrichment).abs() <= 0.002);
            let p_rel = (rt.p_value - nt.p_value).abs() / nt.p_value.abs().max(1e-300);
            assert!(
                p_rel < 1e-9 || (rt.p_value - nt.p_value).abs() < 1e-15,
                "p_value drift for {}:{} -> rust={} vs neo={}",
                rt.source,
                rt.term_id,
                rt.p_value,
                nt.p_value
            );
            let padj_rel = (rt.p_adj - nt.p_adj).abs() / nt.p_adj.abs().max(1e-300);
            assert!(
                padj_rel < 1e-9 || (rt.p_adj - nt.p_adj).abs() < 1e-15,
                "p_adj drift for {}:{} -> rust={} vs neo={}",
                rt.source,
                rt.term_id,
                rt.p_adj,
                nt.p_adj
            );
        }

        // 6. Test get_term_genes (X overlap & Y background term)
        let top = &rust_c1.terms[0];
        let x_res = execute_get_term_genes(
            &TermGenesPayload {
                source: top.source.clone(),
                term_id: top.term_id.clone(),
                mode: Some("overlap".to_string()),
                cluster_genes: Some(c1.genes.clone()),
                background_mode: Some("global".to_string()),
                background_genes: None,
                z_score_threshold: None,
            },
            Some(&global_ints),
            &state.catalog,
            &ora_idx,
        )
        .unwrap();
        assert_eq!(x_res.genes.len(), top.overlap);

        let y_res = execute_get_term_genes(
            &TermGenesPayload {
                source: top.source.clone(),
                term_id: top.term_id.clone(),
                mode: Some("term".to_string()),
                cluster_genes: Some(c1.genes.clone()),
                background_mode: Some("global".to_string()),
                background_genes: None,
                z_score_threshold: None,
            },
            Some(&global_ints),
            &state.catalog,
            &ora_idx,
        )
        .unwrap();
        assert_eq!(y_res.genes.len(), top.term_size);

        let _ = std::fs::remove_dir_all(&tmp_packs);
    }

    #[test]
    fn test_coexpression_gz_pack_import_and_remove() {
        let data_dir = desktop_data_dir();
        let coexp_gz = data_dir.join("rice_coexpression.db.gz");
        if !coexp_gz.is_file() || !data_dir.join("rice_metadata.db").is_file() {
            return;
        }

        let tmp_packs = std::env::temp_dir().join("rice2net_rust_pack_import_test");
        let _ = std::fs::remove_dir_all(&tmp_packs);
        std::fs::create_dir_all(&tmp_packs).unwrap();

        let state = Arc::new(
            AppState::initialize(data_dir.clone(), tmp_packs.clone())
                .expect("AppState::initialize should succeed"),
        );
        assert!(!state.is_coexp_installed());

        // Import rice_coexpression.db.gz offline -> auto-inflates, validates schema_version & gene_id_sha256, hot-attaches
        let status_after = packs::import_pack_from_path_blocking(
            Arc::clone(&state),
            None,
            "coexpression",
            &coexp_gz,
        )
        .expect("import_pack_from_path_blocking should succeed");
        assert!(status_after.coexpression.installed);
        assert!(state.is_coexp_installed());

        // Verify hot-attached coexpression DB serves all 14 clusters immediately
        {
            let c_arc = require_coexp_conn(&state).unwrap();
            let c_conn = c_arc.lock().unwrap();
            let cl = query_clusters(&c_conn, &state.catalog).unwrap();
            assert_eq!(cl.clusters.len(), 14);
        }

        // Remove pack cleanly
        let status_removed = packs::remove_pack_blocking(&state, "coexpression").unwrap();
        assert!(!status_removed.coexpression.installed);
        assert!(!state.is_coexp_installed());
        assert!(!tmp_packs.join("rice_coexpression.db").exists());

        let _ = std::fs::remove_dir_all(&tmp_packs);
    }
}
