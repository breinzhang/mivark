use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::commands::AppState;
use crate::error::{FileError, io_error};
use crate::files;

const SESSION_FILE_NAME: &str = "unsaved-session.json";
const SESSION_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsavedTabSnapshot {
    pub kind: String,
    pub path: Option<String>,
    pub display_name: Option<String>,
    pub file_token: Option<String>,
    pub size_bytes: Option<u64>,
    pub modified_at_ms: Option<u64>,
    pub text: String,
    pub eol: String,
    pub has_bom: bool,
    pub mixed_eol: bool,
    pub mode: String,
    pub json_mode: String,
    pub pinned: bool,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsavedSessionSnapshot {
    pub version: u32,
    pub workspace_dir: Option<String>,
    pub tabs: Vec<UnsavedTabSnapshot>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredUnsavedSessions {
    version: u32,
    windows: BTreeMap<String, UnsavedSessionSnapshot>,
}

fn session_file_path(app: &AppHandle) -> Result<PathBuf, FileError> {
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|e| FileError::new(crate::error::FileErrorCode::Unknown, e.to_string(), false))?;
    Ok(base.join("session").join(SESSION_FILE_NAME))
}

fn ensure_private_dir(dir: &Path) -> Result<(), FileError> {
    fs::create_dir_all(dir).map_err(|e| io_error(&dir.to_string_lossy(), &e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn set_private_file_permissions(file: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = file;
}

fn read_stored_sessions(file: &Path) -> StoredUnsavedSessions {
    let Ok(bytes) = fs::read(file) else {
        return StoredUnsavedSessions {
            version: SESSION_VERSION,
            windows: BTreeMap::new(),
        };
    };
    serde_json::from_slice::<StoredUnsavedSessions>(&bytes).unwrap_or_else(|_| {
        StoredUnsavedSessions {
            version: SESSION_VERSION,
            windows: BTreeMap::new(),
        }
    })
}

pub fn save_window_snapshot(
    file: &Path,
    label: &str,
    mut snapshot: UnsavedSessionSnapshot,
) -> Result<(), FileError> {
    let mut stored = read_stored_sessions(file);
    stored.version = SESSION_VERSION;
    snapshot.version = SESSION_VERSION;

    if snapshot.tabs.is_empty() {
        stored.windows.remove(label);
    } else {
        stored.windows.insert(label.to_string(), snapshot);
    }

    if stored.windows.is_empty() {
        match fs::remove_file(file) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(io_error(&file.to_string_lossy(), &err)),
        }
    }

    if let Some(dir) = file.parent() {
        ensure_private_dir(dir)?;
    }
    let bytes = serde_json::to_vec_pretty(&stored)
        .map_err(|e| FileError::new(crate::error::FileErrorCode::Unknown, e.to_string(), false))?;
    files::atomic_write(file, &bytes)?;
    set_private_file_permissions(file);
    Ok(())
}

pub fn load_merged_snapshot(file: &Path) -> Result<Option<UnsavedSessionSnapshot>, FileError> {
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(io_error(&file.to_string_lossy(), &err)),
    };
    let Ok(mut stored) = serde_json::from_slice::<StoredUnsavedSessions>(&bytes) else {
        return Ok(None);
    };
    if stored.windows.is_empty() {
        return Ok(None);
    }

    let mut ordered: Vec<(String, UnsavedSessionSnapshot)> = Vec::new();
    if let Some(main) = stored.windows.remove("main") {
        ordered.push(("main".to_string(), main));
    }
    for (label, session) in stored.windows {
        ordered.push((label, session));
    }

    let mut workspace_dir: Option<String> = None;
    let mut seen_paths = HashSet::new();
    let mut tabs: Vec<UnsavedTabSnapshot> = Vec::new();
    let mut has_active = false;

    for (_label, session) in ordered {
        if workspace_dir.is_none() {
            workspace_dir = session
                .workspace_dir
                .filter(|dir| !dir.trim().is_empty());
        }
        for mut tab in session.tabs {
            if let Some(path) = tab.path.as_ref() {
                if path.is_empty() || path.starts_with("virtual:") {
                    continue;
                }
                if !seen_paths.insert(path.clone()) {
                    continue;
                }
            }
            if tab.active {
                if has_active {
                    tab.active = false;
                } else {
                    has_active = true;
                }
            }
            tabs.push(tab);
        }
    }

    if tabs.is_empty() {
        return Ok(None);
    }

    Ok(Some(UnsavedSessionSnapshot {
        version: SESSION_VERSION,
        workspace_dir,
        tabs,
    }))
}

#[tauri::command]
pub fn save_unsaved_session(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    snapshot: UnsavedSessionSnapshot,
) -> Result<(), FileError> {
    let _guard = state
        .unsaved_session_lock
        .lock()
        .expect("unsaved session lock poisoned");
    let file = session_file_path(&app)?;
    save_window_snapshot(&file, window.label(), snapshot)
}

#[tauri::command]
pub fn load_unsaved_session(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<UnsavedSessionSnapshot>, FileError> {
    let _guard = state
        .unsaved_session_lock
        .lock()
        .expect("unsaved session lock poisoned");
    let file = session_file_path(&app)?;
    load_merged_snapshot(&file)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_session_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mivark_session_{name}_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("session").join(SESSION_FILE_NAME)
    }

    fn tab(path: Option<&str>, text: &str, active: bool) -> UnsavedTabSnapshot {
        UnsavedTabSnapshot {
            kind: "markdown".to_string(),
            path: path.map(str::to_string),
            display_name: path.map(|p| p.rsplit('/').next().unwrap_or(p).to_string()),
            file_token: path.map(|_| "tok-1".to_string()),
            size_bytes: path.map(|_| 10),
            modified_at_ms: path.map(|_| 100),
            text: text.to_string(),
            eol: "lf".to_string(),
            has_bom: false,
            mixed_eol: false,
            mode: "source".to_string(),
            json_mode: "raw".to_string(),
            pinned: false,
            active,
        }
    }

    #[test]
    fn saves_and_loads_single_window_snapshot() {
        let file = temp_session_file("single");
        let snapshot = UnsavedSessionSnapshot {
            version: 1,
            workspace_dir: Some("/work/notes".to_string()),
            tabs: vec![
                tab(Some("/work/notes/a.md"), "# unsaved", true),
                tab(None, "untitled draft", false),
            ],
        };
        save_window_snapshot(&file, "main", snapshot.clone()).unwrap();
        let loaded = load_merged_snapshot(&file).unwrap();
        assert_eq!(loaded, Some(snapshot));
        let _ = fs::remove_dir_all(file.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn merges_multiple_windows_with_main_priority_and_path_dedup() {
        let file = temp_session_file("merge");
        save_window_snapshot(
            &file,
            "main-1",
            UnsavedSessionSnapshot {
                version: 1,
                workspace_dir: Some("/work/other".to_string()),
                tabs: vec![
                    tab(Some("/work/a.md"), "secondary copy", true),
                    tab(Some("/work/b.md"), "second window", false),
                ],
            },
        )
        .unwrap();
        save_window_snapshot(
            &file,
            "main",
            UnsavedSessionSnapshot {
                version: 1,
                workspace_dir: Some("/work/main".to_string()),
                tabs: vec![tab(Some("/work/a.md"), "main copy", true)],
            },
        )
        .unwrap();

        let loaded = load_merged_snapshot(&file).unwrap().unwrap();
        assert_eq!(loaded.workspace_dir.as_deref(), Some("/work/main"));
        assert_eq!(loaded.tabs.len(), 2);
        assert_eq!(loaded.tabs[0].path.as_deref(), Some("/work/a.md"));
        assert_eq!(loaded.tabs[0].text, "main copy");
        assert!(loaded.tabs[0].active);
        assert_eq!(loaded.tabs[1].path.as_deref(), Some("/work/b.md"));
        assert!(!loaded.tabs[1].active);
        let _ = fs::remove_dir_all(file.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn clearing_last_window_removes_session_file() {
        let file = temp_session_file("clear");
        save_window_snapshot(
            &file,
            "main",
            UnsavedSessionSnapshot {
                version: 1,
                workspace_dir: None,
                tabs: vec![tab(None, "draft", true)],
            },
        )
        .unwrap();
        assert!(file.exists());

        save_window_snapshot(
            &file,
            "main",
            UnsavedSessionSnapshot {
                version: 1,
                workspace_dir: None,
                tabs: vec![],
            },
        )
        .unwrap();
        assert!(!file.exists());
        assert_eq!(load_merged_snapshot(&file).unwrap(), None);
        let _ = fs::remove_dir_all(file.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn ignores_corrupted_session_json() {
        let file = temp_session_file("corrupt");
        ensure_private_dir(file.parent().unwrap()).unwrap();
        fs::write(&file, b"{not valid json").unwrap();
        assert_eq!(load_merged_snapshot(&file).unwrap(), None);
        let _ = fs::remove_dir_all(file.parent().unwrap().parent().unwrap());
    }
}
