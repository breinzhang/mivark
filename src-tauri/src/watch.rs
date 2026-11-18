use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

use crate::error::{FileError, FileErrorCode};
use crate::files;

struct Inner {
    watcher: Mutex<Option<RecommendedWatcher>>,
    /// path -> hash of the content we last wrote ourselves; an event whose
    /// current hash matches is our own write echo, not an external change.
    self_writes: Mutex<HashMap<PathBuf, (String, Instant)>>,
    last_emitted: Mutex<HashMap<PathBuf, Instant>>,
}

/// Watches authorized document files and emits `mivark://external-change`
/// to the frontend. Notifications are advisory only: the authoritative
/// conflict check is the token comparison performed at save time
/// (02-ARCHITECTURE.md §5).
pub struct WatchService {
    inner: Arc<Inner>,
    app: AppHandle,
}

const SELF_WRITE_GRACE: Duration = Duration::from_secs(10);
/// Coalesce bursts of FS events for the same path.
const DEBOUNCE: Duration = Duration::from_millis(400);

impl WatchService {
    pub fn new(app: AppHandle) -> Result<Self, FileError> {
        let inner: Arc<Inner> = Arc::new(Inner {
            watcher: Mutex::new(None),
            self_writes: Mutex::new(HashMap::new()),
            last_emitted: Mutex::new(HashMap::new()),
        });
        let app_for_events = app.clone();
        let inner_for_closure = inner.clone();

        let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let Ok(event) = res else { return };
            if !matches!(
                event.kind,
                EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
            ) {
                return;
            }
            for path in event.paths {
                if path.is_dir() {
                    continue;
                }
                // Swallow the echo of our own recent atomic write.
                let current = files::current_token(&path)
                    .unwrap_or_else(|_| files::MISSING_FILE_TOKEN.to_string());
                {
                    let mut self_writes = inner_for_closure
                        .self_writes
                        .lock()
                        .expect("self writes poisoned");
                    if self_writes.len() > 32 {
                        let now = Instant::now();
                        self_writes.retain(|_, (_, at)| now.duration_since(*at) < SELF_WRITE_GRACE);
                    }
                    if let Some((token, at)) = self_writes.get(&path).cloned()
                        && token == current
                        && at.elapsed() < SELF_WRITE_GRACE
                    {
                        continue;
                    }
                }
                let mut last = inner_for_closure
                    .last_emitted
                    .lock()
                    .expect("watch state poisoned");
                let now = Instant::now();
                if last
                    .get(&path)
                    .is_some_and(|t| now.duration_since(*t) < DEBOUNCE)
                {
                    continue;
                }
                last.insert(path.clone(), now);
                let _ = app_for_events.emit(
                    "mivark://external-change",
                    serde_json::json!({ "path": path.to_string_lossy() }),
                );
            }
        })
        .map_err(|e| FileError::new(FileErrorCode::Unknown, format!("watcher init: {e}"), true))?;

        *inner.watcher.lock().expect("watcher poisoned") = Some(watcher);

        Ok(Self { inner, app })
    }

    /// Record the token of content WE just wrote, so the FS event echo of our
    /// own atomic save is not reported as an external change (N2: this table
    /// was previously never populated — every save raised a false banner).
    pub fn record_self_write(&self, path: &Path, token: &str) {
        let mut self_writes = self.inner.self_writes.lock().expect("self writes poisoned");
        let now = Instant::now();
        self_writes.retain(|_, (_, at)| now.duration_since(*at) < SELF_WRITE_GRACE);
        self_writes.insert(path.to_path_buf(), (token.to_string(), now));
    }

    pub fn watch(&self, path: &Path) -> Result<(), FileError> {
        let mut guard = self.inner.watcher.lock().expect("watcher poisoned");
        let watcher = guard.as_mut().expect("watcher not initialized");
        // Always (re-)arm: after an atomic replace, inode-based backends are
        // still watching the dead inode, so a repeat watch is required to keep
        // following the file (N15). Path-based backends treat this as a no-op.
        watcher
            .watch(path, RecursiveMode::NonRecursive)
            .map_err(|e| FileError::new(FileErrorCode::Unknown, format!("watch: {e}"), true))?;
        Ok(())
    }

    #[allow(dead_code)]
    pub fn app_handle(&self) -> &AppHandle {
        &self.app
    }
}
