use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const UPDATE_STATE_EVENT: &str = "mivark://update-state";
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);
const MAX_NOTES_CHARS: usize = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStatus {
    Idle,
    Checking,
    Downloading,
    Ready,
    Installing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStateSnapshot {
    pub status: UpdateStatus,
    pub version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
    pub notes: Option<String>,
    pub error: Option<String>,
}

impl UpdateStateSnapshot {
    pub fn idle(error: Option<String>) -> Self {
        Self {
            status: UpdateStatus::Idle,
            version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            notes: None,
            error,
        }
    }

    pub fn checking() -> Self {
        Self {
            status: UpdateStatus::Checking,
            version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            notes: None,
            error: None,
        }
    }
}

struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
}

struct UpdateCheck {
    manual: bool,
    task: JoinHandle<()>,
}

struct UpdaterInner {
    snapshot: UpdateStateSnapshot,
    pending: Option<Arc<PendingUpdate>>,
    check: Option<UpdateCheck>,
    check_id: u64,
    installing: bool,
    startup_check_started: bool,
}

pub struct UpdaterManager {
    inner: Mutex<UpdaterInner>,
}

impl UpdaterManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(UpdaterInner {
                snapshot: UpdateStateSnapshot::idle(None),
                pending: None,
                check: None,
                check_id: 0,
                installing: false,
                startup_check_started: false,
            }),
        }
    }

    fn set_check_snapshot<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        check_id: u64,
        snapshot: UpdateStateSnapshot,
    ) -> bool {
        let mut guard = self.inner.lock().expect("updater state poisoned");
        if guard.check_id != check_id || guard.check.is_none() {
            return false;
        }
        guard.snapshot = snapshot;
        emit_state(app, &guard.snapshot);
        true
    }
}

impl Default for UpdaterManager {
    fn default() -> Self {
        Self::new()
    }
}

pub fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    let clamped = downloaded.min(total);
    let pct = ((u128::from(clamped) * 100) / u128::from(total)) as u8;
    Some(pct.min(100))
}

pub fn should_emit_progress(
    last_percent: Option<u8>,
    next_percent: Option<u8>,
    last_emit: Option<Instant>,
    now: Instant,
    total_appeared: bool,
) -> bool {
    if last_emit.is_none() || total_appeared || next_percent != last_percent {
        return true;
    }
    last_emit.is_some_and(|prev| now.duration_since(prev) >= PROGRESS_EMIT_INTERVAL)
}

pub fn extract_updater_pubkey(config: &tauri::Config) -> Option<String> {
    config
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn normalize_notes(notes: Option<&str>) -> Option<String> {
    let trimmed = notes?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut chars = trimmed.chars();
    let prefix: String = chars.by_ref().take(MAX_NOTES_CHARS).collect();
    if chars.next().is_some() {
        Some(format!("{prefix}…"))
    } else {
        Some(prefix)
    }
}

fn emit_state<R: Runtime>(app: &AppHandle<R>, snapshot: &UpdateStateSnapshot) {
    let _ = app.emit(UPDATE_STATE_EVENT, snapshot);
}

async fn run_check_and_download<R: Runtime>(
    app: &AppHandle<R>,
    check_id: u64,
) -> Result<Option<(UpdateStateSnapshot, Arc<PendingUpdate>)>, String> {
    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };

    let version = update.version.clone();
    let notes = normalize_notes(update.body.as_deref());

    let downloading_snapshot = UpdateStateSnapshot {
        status: UpdateStatus::Downloading,
        version: Some(version.clone()),
        downloaded_bytes: 0,
        total_bytes: None,
        percent: None,
        notes: notes.clone(),
        error: None,
    };
    if !app
        .state::<UpdaterManager>()
        .set_check_snapshot(app, check_id, downloading_snapshot)
    {
        return Ok(None);
    }

    struct ProgressTracker {
        downloaded: u64,
        last_total: Option<u64>,
        last_percent: Option<u8>,
        last_emit: Option<Instant>,
    }

    let tracker = Mutex::new(ProgressTracker {
        downloaded: 0,
        last_total: None,
        last_percent: None,
        last_emit: None,
    });

    let app_for_chunk = app.clone();
    let version_for_chunk = version.clone();
    let notes_for_chunk = notes.clone();

    let bytes = update
        .download(
            move |chunk_len, content_length| {
                let total = content_length.filter(|&t| t > 0);
                let mut prog = tracker.lock().expect("progress tracker poisoned");
                let prev_total = prog.last_total;
                prog.downloaded = prog.downloaded.saturating_add(chunk_len as u64);
                let effective_total = total.or(prev_total);
                let total_appeared = prev_total.is_none() && effective_total.is_some();
                let next_percent = compute_percent(prog.downloaded, effective_total);
                let now = Instant::now();
                let should_emit = should_emit_progress(
                    prog.last_percent,
                    next_percent,
                    prog.last_emit,
                    now,
                    total_appeared,
                );
                prog.last_total = effective_total;
                if should_emit {
                    prog.last_percent = next_percent;
                    prog.last_emit = Some(now);
                    let snap = UpdateStateSnapshot {
                        status: UpdateStatus::Downloading,
                        version: Some(version_for_chunk.clone()),
                        downloaded_bytes: prog.downloaded,
                        total_bytes: effective_total,
                        percent: next_percent,
                        notes: notes_for_chunk.clone(),
                        error: None,
                    };
                    drop(prog);
                    app_for_chunk.state::<UpdaterManager>().set_check_snapshot(
                        &app_for_chunk,
                        check_id,
                        snap,
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;

    let final_bytes = bytes.len() as u64;
    let total_bytes = {
        let manager = app.state::<UpdaterManager>();
        let guard = manager.inner.lock().expect("updater state poisoned");
        guard.snapshot.total_bytes.or(Some(final_bytes))
    };

    let ready_snapshot = UpdateStateSnapshot {
        status: UpdateStatus::Ready,
        version: Some(version),
        downloaded_bytes: final_bytes,
        total_bytes,
        percent: Some(100),
        notes,
        error: None,
    };

    Ok(Some((
        ready_snapshot,
        Arc::new(PendingUpdate { update, bytes }),
    )))
}

#[tauri::command]
pub fn get_update_state(state: State<'_, UpdaterManager>) -> UpdateStateSnapshot {
    state
        .inner
        .lock()
        .expect("updater state poisoned")
        .snapshot
        .clone()
}

#[tauri::command]
pub fn check_for_update(
    app: AppHandle,
    state: State<'_, UpdaterManager>,
    manual: Option<bool>,
) -> Result<UpdateStateSnapshot, String> {
    let manual = manual.unwrap_or(false);
    let mut guard = state.inner.lock().expect("updater state poisoned");
    if !manual {
        if guard.startup_check_started {
            return Ok(guard.snapshot.clone());
        }
        guard.startup_check_started = true;
    }
    if guard.check.is_some()
        || guard.installing
        || guard.pending.is_some()
        || extract_updater_pubkey(app.config()).is_none()
    {
        return Ok(guard.snapshot.clone());
    }
    guard.check_id += 1;
    let check_id = guard.check_id;
    guard.snapshot = UpdateStateSnapshot::checking();
    emit_state(&app, &guard.snapshot);

    let app_handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let outcome = run_check_and_download(&app_handle, check_id).await;
        let manager = app_handle.state::<UpdaterManager>();
        let mut guard = manager.inner.lock().expect("updater state poisoned");
        if guard.check_id != check_id || guard.check.take().is_none() {
            return;
        }
        guard.snapshot = match outcome {
            Ok(Some((snapshot, pending))) => {
                guard.pending = Some(pending);
                snapshot
            }
            Ok(None) => UpdateStateSnapshot::idle(None),
            Err(err) => {
                eprintln!("updater error: {err}");
                UpdateStateSnapshot::idle(manual.then_some(err))
            }
        };
        emit_state(&app_handle, &guard.snapshot);
    });
    guard.check = Some(UpdateCheck { manual, task });

    Ok(guard.snapshot.clone())
}

#[tauri::command]
pub fn cancel_automatic_update(
    app: AppHandle,
    state: State<'_, UpdaterManager>,
) -> UpdateStateSnapshot {
    let mut guard = state.inner.lock().expect("updater state poisoned");
    guard.startup_check_started = false;
    if guard.check.as_ref().is_some_and(|check| !check.manual)
        && let Some(check) = guard.check.take()
    {
        check.task.abort();
        guard.snapshot = UpdateStateSnapshot::idle(None);
        emit_state(&app, &guard.snapshot);
    }
    guard.snapshot.clone()
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, UpdaterManager>,
) -> Result<(), String> {
    let (pending, installing_snapshot) = {
        let mut guard = state.inner.lock().expect("updater state poisoned");
        if guard.installing {
            return Err("Update installation is already in progress.".to_string());
        }
        let Some(pending) = guard.pending.take() else {
            return Err("No downloaded update is ready to install.".to_string());
        };
        guard.installing = true;
        guard.snapshot.status = UpdateStatus::Installing;
        guard.snapshot.error = None;
        (pending, guard.snapshot.clone())
    };
    emit_state(&app, &installing_snapshot);

    let pending_for_install = Arc::clone(&pending);
    let install_result = tauri::async_runtime::spawn_blocking(move || {
        pending_for_install
            .update
            .install(&pending_for_install.bytes)
    })
    .await;

    match install_result {
        Ok(Ok(())) => {
            #[cfg(not(windows))]
            app.request_restart();
            Ok(())
        }
        Ok(Err(err)) => {
            let message = err.to_string();
            let ready_snapshot = {
                let mut guard = state.inner.lock().expect("updater state poisoned");
                guard.installing = false;
                guard.pending = Some(pending);
                guard.snapshot.status = UpdateStatus::Ready;
                guard.snapshot.error = Some(message.clone());
                guard.snapshot.clone()
            };
            emit_state(&app, &ready_snapshot);
            Err(message)
        }
        Err(join_err) => {
            let message = join_err.to_string();
            let ready_snapshot = {
                let mut guard = state.inner.lock().expect("updater state poisoned");
                guard.installing = false;
                guard.pending = Some(pending);
                guard.snapshot.status = UpdateStatus::Ready;
                guard.snapshot.error = Some(message.clone());
                guard.snapshot.clone()
            };
            emit_state(&app, &ready_snapshot);
            Err(message)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_percent_handles_unknown_zero_and_clamped_totals() {
        assert_eq!(compute_percent(1024, None), None);
        assert_eq!(compute_percent(1024, Some(0)), None);
        assert_eq!(compute_percent(0, Some(100)), Some(0));
        assert_eq!(compute_percent(50, Some(200)), Some(25));
        assert_eq!(compute_percent(100, Some(100)), Some(100));
        assert_eq!(compute_percent(150, Some(100)), Some(100));
    }

    #[test]
    fn should_emit_progress_throttles_same_percent_unless_interval_or_total_changes() {
        let t0 = Instant::now();
        assert!(should_emit_progress(None, None, None, t0, false));
        assert!(should_emit_progress(None, Some(1), Some(t0), t0, false));
        assert!(should_emit_progress(None, None, Some(t0), t0, true));
        assert!(!should_emit_progress(
            Some(10),
            Some(10),
            Some(t0),
            t0 + Duration::from_millis(20),
            false
        ));
        assert!(should_emit_progress(
            Some(10),
            Some(10),
            Some(t0),
            t0 + Duration::from_millis(80),
            false
        ));
        assert!(should_emit_progress(
            Some(10),
            Some(11),
            Some(t0),
            t0 + Duration::from_millis(5),
            false
        ));
    }

    #[test]
    fn extract_updater_pubkey_reads_trimmed_non_empty_key() {
        let mut config = tauri::Config::default();
        assert_eq!(extract_updater_pubkey(&config), None);

        config.plugins.0.insert(
            "updater".to_string(),
            serde_json::json!({ "pubkey": "   " }),
        );
        assert_eq!(extract_updater_pubkey(&config), None);

        config.plugins.0.insert(
            "updater".to_string(),
            serde_json::json!({ "pubkey": "  dW50cnVzdGVkIGNvbW1lbnQ=  " }),
        );
        assert_eq!(
            extract_updater_pubkey(&config),
            Some("dW50cnVzdGVkIGNvbW1lbnQ=".to_string())
        );
    }

    #[test]
    fn normalize_notes_trims_and_truncates_utf8_safely() {
        assert_eq!(normalize_notes(None), None);
        assert_eq!(normalize_notes(Some("   \n\t  ")), None);
        assert_eq!(
            normalize_notes(Some("  发布说明  ")),
            Some("发布说明".to_string())
        );

        let long_notes = "中".repeat(MAX_NOTES_CHARS + 10);
        let truncated = normalize_notes(Some(&long_notes)).unwrap();
        assert_eq!(truncated.chars().count(), MAX_NOTES_CHARS + 1);
        assert!(truncated.ends_with('…'));
    }
}
