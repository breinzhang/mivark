use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

use crate::error::{FileError, FileErrorCode};

/// Watches the parent directories of authorized documents so a file remains
/// watched when another editor replaces it by renaming a temporary file.
pub struct WatchService {
    watcher: Mutex<RecommendedWatcher>,
    paths: Arc<Mutex<HashSet<PathBuf>>>,
}

impl WatchService {
    pub fn new(app: AppHandle) -> Result<Self, FileError> {
        Self::with_callback(move |path| {
            // Each window compares the current token to its own buffer,
            // including when another Mivark window wrote the file.
            let _ = app.emit(
                "mivark://external-change",
                serde_json::json!({ "path": path.to_string_lossy() }),
            );
        })
    }

    fn with_callback(on_change: impl Fn(&Path) + Send + 'static) -> Result<Self, FileError> {
        let paths = Arc::new(Mutex::new(HashSet::<PathBuf>::new()));
        let watched = paths.clone();
        let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let Ok(event) = res else { return };
            if !matches!(
                event.kind,
                EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
            ) {
                return;
            }
            for path in event.paths {
                if watched
                    .lock()
                    .expect("watch paths poisoned")
                    .contains(&path)
                {
                    on_change(&path);
                }
            }
        })
        .map_err(|e| FileError::new(FileErrorCode::Unknown, format!("watcher init: {e}"), true))?;
        Ok(Self {
            watcher: Mutex::new(watcher),
            paths,
        })
    }

    pub fn watch(&self, path: &Path) -> Result<(), FileError> {
        let parent = path.parent().ok_or_else(|| {
            FileError::new(
                FileErrorCode::InvalidPath,
                crate::locale::text("documentParentMissing"),
                false,
            )
        })?;
        let mut watcher = self.watcher.lock().expect("watcher poisoned");
        {
            let mut paths = self.paths.lock().expect("watch paths poisoned");
            if paths.iter().any(|entry| entry.parent() == Some(parent)) {
                paths.insert(path.to_path_buf());
                return Ok(());
            }
        }
        watcher
            .watch(parent, RecursiveMode::NonRecursive)
            .map_err(|e| FileError::new(FileErrorCode::Unknown, format!("watch: {e}"), true))?;
        self.paths
            .lock()
            .expect("watch paths poisoned")
            .insert(path.to_path_buf());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn follows_the_same_path_across_atomic_replacements() {
        let dir = std::env::temp_dir().join(format!("mivark-watch-{:x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.canonicalize().unwrap().join("watched.md");
        std::fs::write(&file, b"first").unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let watcher = WatchService::with_callback(move |path| {
            if let Ok(bytes) = std::fs::read(path) {
                let _ = send.send(bytes);
            }
        })
        .unwrap();
        watcher.watch(&file).unwrap();
        let observations = [b"second".as_slice(), b"third".as_slice()].map(|bytes| {
            crate::files::atomic_write(&file, bytes, crate::files::AtomicWrite::Replace, || Ok(()))
                .unwrap();
            std::iter::from_fn(|| receive.recv_timeout(Duration::from_secs(5)).ok())
                .any(|observed| observed == bytes)
        });
        drop(watcher);
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(observations, [true, true]);
    }
}
