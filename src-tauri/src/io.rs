use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Default, Serialize, Deserialize)]
struct DialogDirs {
    last_save_dir: Option<String>,
    last_import_dir: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub enum DialogKind {
    Save,
    Import,
}

fn dialog_prefs_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("dialog_dirs.json"))
}

fn load_dialog_dirs(app: &AppHandle) -> DialogDirs {
    dialog_prefs_path(app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<DialogDirs>(&s).ok())
        .unwrap_or_default()
}

fn save_dialog_dirs(app: &AppHandle, prefs: &DialogDirs) {
    if let Some(path) = dialog_prefs_path(app) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(prefs) {
            let _ = fs::write(path, json);
        }
    }
}

/// Resolves the starting folder for native Save/Import dialogs cross-platform:
/// 1. Last directory used for that dialog kind (persisted across sessions), if it still exists
/// 2. The user's OS Desktop directory (Linux XDG Desktop / macOS ~/Desktop / Windows Desktop)
/// 3. Documents or Home directory fallback if Desktop does not exist
pub fn resolve_default_dialog_dir(app: &AppHandle, kind: DialogKind) -> Option<PathBuf> {
    let prefs = load_dialog_dirs(app);
    let remembered = match kind {
        DialogKind::Save => prefs.last_save_dir.as_deref(),
        DialogKind::Import => prefs.last_import_dir.as_deref(),
    };
    if let Some(dir_str) = remembered {
        let p = PathBuf::from(dir_str);
        if p.is_dir() {
            return Some(p);
        }
    }
    if let Ok(desktop) = app.path().desktop_dir() {
        if desktop.is_dir() {
            return Some(desktop);
        }
    }
    if let Ok(docs) = app.path().document_dir() {
        if docs.is_dir() {
            return Some(docs);
        }
    }
    app.path().home_dir().ok().filter(|p| p.is_dir())
}

pub fn record_dialog_dir_from_file(app: &AppHandle, kind: DialogKind, file_path: &Path) {
    let Some(parent) = file_path.parent() else {
        return;
    };
    if !parent.is_dir() {
        return;
    }
    let mut prefs = load_dialog_dirs(app);
    let dir_str = parent.to_string_lossy().to_string();
    match kind {
        DialogKind::Save => prefs.last_save_dir = Some(dir_str),
        DialogKind::Import => prefs.last_import_dir = Some(dir_str),
    }
    save_dialog_dirs(app, &prefs);
}

#[derive(Debug, Serialize)]
pub struct SaveFileResponse {
    pub saved: bool,
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTextFileResponse {
    pub canceled: bool,
    pub name: Option<String>,
    pub path: Option<String>,
    pub content: Option<String>,
}

pub fn save_file_with_dialog(
    app: &AppHandle,
    default_filename: &str,
    content_base64: &str,
    filter_name: &str,
    extensions: &[String],
) -> Result<SaveFileResponse, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(content_base64)
        .map_err(|e| format!("Failed decoding file payload: {e}"))?;

    let ext_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
    let mut builder = app.dialog().file().set_file_name(default_filename);
    if let Some(start_dir) = resolve_default_dialog_dir(app, DialogKind::Save) {
        builder = builder.set_directory(start_dir);
    }
    if !ext_refs.is_empty() {
        builder = builder.add_filter(filter_name, &ext_refs);
    }

    let selected = builder.blocking_save_file();
    let Some(file_path) = selected else {
        return Ok(SaveFileResponse {
            saved: false,
            path: None,
        });
    };

    let path_buf = file_path
        .into_path()
        .map_err(|e| format!("Invalid save path: {e}"))?;
    fs::write(&path_buf, &bytes)
        .map_err(|e| format!("Failed writing {}: {e}", path_buf.display()))?;
    record_dialog_dir_from_file(app, DialogKind::Save, &path_buf);

    Ok(SaveFileResponse {
        saved: true,
        path: Some(path_buf.to_string_lossy().to_string()),
    })
}

pub fn open_text_file_with_dialog(
    app: &AppHandle,
    title: &str,
    filter_name: &str,
    extensions: &[String],
) -> Result<OpenTextFileResponse, String> {
    let ext_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
    let mut builder = app.dialog().file().set_title(title);
    if let Some(start_dir) = resolve_default_dialog_dir(app, DialogKind::Import) {
        builder = builder.set_directory(start_dir);
    }
    if !ext_refs.is_empty() {
        builder = builder.add_filter(filter_name, &ext_refs);
    }

    let selected = builder.blocking_pick_file();
    let Some(file_path) = selected else {
        return Ok(OpenTextFileResponse {
            canceled: true,
            name: None,
            path: None,
            content: None,
        });
    };

    let path_buf = file_path
        .into_path()
        .map_err(|e| format!("Invalid file path: {e}"))?;
    let content = fs::read_to_string(&path_buf)
        .map_err(|e| format!("Failed reading {}: {e}", path_buf.display()))?;
    record_dialog_dir_from_file(app, DialogKind::Import, &path_buf);

    let name = path_buf
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "imported_file".to_string());

    Ok(OpenTextFileResponse {
        canceled: false,
        name: Some(name),
        path: Some(path_buf.to_string_lossy().to_string()),
        content: Some(content),
    })
}

pub fn pick_pack_file_with_dialog(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let mut builder = app
        .dialog()
        .file()
        .set_title("Select Rice2Net SQLite Data Pack (.db or .db.gz)")
        .add_filter("Rice2Net Data Pack", &["gz", "db"]);
    if let Some(start_dir) = resolve_default_dialog_dir(app, DialogKind::Import) {
        builder = builder.set_directory(start_dir);
    }

    let selected = builder.blocking_pick_file();

    match selected {
        None => Ok(None),
        Some(fp) => {
            let path = fp
                .into_path()
                .map_err(|e| format!("Invalid file path: {e}"))?;
            record_dialog_dir_from_file(app, DialogKind::Import, &path);
            Ok(Some(path))
        }
    }
}

pub fn open_external_url_in_browser(app: &AppHandle, url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("Only http:// and https:// URLs can be opened externally.".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("Failed to open URL in system browser: {e}"))
}
