use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter, EventTarget};

use crate::error::{FileError, FileErrorCode};

/// Watches parent directories so atomic replacements at a document path are
/// still observable. Each window supplies the paths of its current tabs.
pub struct WatchService {
    backend: Mutex<WatchBackend>,
    windows: Arc<Mutex<WindowPaths>>,
}

type WindowPaths = HashMap<String, HashSet<PathBuf>>;

struct WatchBackend {
    watcher: RecommendedWatcher,
    directories: HashSet<PathBuf>,
}

impl WatchService {
    pub fn new(app: AppHandle) -> Result<Self, FileError> {
        Self::with_callback(move |path, windows| {
            // Each subscribed window compares the disk token to its own buffer,
            // including when another Mivark window wrote the file.
            let _ = app.emit_filter(
                "mivark://external-change",
                serde_json::json!({ "path": path.to_string_lossy() }),
                |target| matches!(target, EventTarget::WebviewWindow { label } if windows.contains(label)),
            );
        })
    }

    fn with_callback(
        on_change: impl Fn(&Path, &[String]) + Send + 'static,
    ) -> Result<Self, FileError> {
        let windows = Arc::new(Mutex::new(WindowPaths::new()));
        let subscribed = windows.clone();
        let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let Ok(event) = res else { return };
            if !matches!(
                event.kind,
                EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
            ) {
                return;
            }
            for path in event.paths {
                let targets: Vec<_> = subscribed
                    .lock()
                    .expect("watch windows poisoned")
                    .iter()
                    .filter(|(_, paths)| paths.contains(&path))
                    .map(|(label, _)| label.clone())
                    .collect();
                if !targets.is_empty() {
                    on_change(&path, &targets);
                }
            }
        })
        .map_err(|e| FileError::new(FileErrorCode::Unknown, format!("watcher init: {e}"), true))?;
        Ok(Self {
            backend: Mutex::new(WatchBackend {
                watcher,
                directories: HashSet::new(),
            }),
            windows,
        })
    }

    pub fn sync_window(
        &self,
        label: &str,
        paths: HashSet<PathBuf>,
        is_live: impl FnOnce() -> bool,
    ) -> Vec<PathBuf> {
        // Serialize the liveness check with both subscription updates and the
        // cleanup after Tauri removes a destroyed window from its manager.
        let mut backend = self.backend.lock().expect("watch backend poisoned");
        if !is_live() {
            return Vec::new();
        }
        let (added, needed) = {
            let mut windows = self.windows.lock().expect("watch windows poisoned");
            let added = match windows.get(label) {
                Some(previous) => paths.difference(previous).cloned().collect(),
                None => paths.iter().cloned().collect(),
            };
            if paths.is_empty() {
                windows.remove(label);
            } else {
                windows.insert(label.to_owned(), paths);
            }
            let needed = windows
                .values()
                .flatten()
                .filter_map(|path| path.parent().map(Path::to_path_buf))
                .collect::<HashSet<_>>();
            (added, needed)
        };
        // notify may wait for callbacks while updating its directories. The
        // callback can read window paths without taking the backend lock.
        backend.sync_directories(&needed);
        added
    }

    pub fn remove_window(&self, label: &str) {
        self.sync_window(label, HashSet::new(), || true);
    }
}

impl WatchBackend {
    fn sync_directories(&mut self, needed: &HashSet<PathBuf>) {
        let added: Vec<_> = needed.difference(&self.directories).cloned().collect();
        let removed: Vec<_> = self.directories.difference(needed).cloned().collect();
        for directory in added {
            match self.watcher.watch(&directory, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    self.directories.insert(directory);
                }
                Err(error) => eprintln!("watch unavailable for {}: {error}", directory.display()),
            }
        }
        for directory in removed {
            match self.watcher.unwatch(&directory) {
                Ok(()) => {
                    self.directories.remove(&directory);
                }
                Err(error) if matches!(error.kind, notify::ErrorKind::WatchNotFound) => {
                    self.directories.remove(&directory);
                }
                Err(error) => eprintln!("unwatch failed for {}: {error}", directory.display()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::mpsc::{self, Receiver};
    use std::time::{Duration, Instant};

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("mivark-watch-{:x}", rand::random::<u64>()));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }

        fn file(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, b"initial").unwrap();
            path
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Debug)]
    struct Observation {
        path: PathBuf,
        windows: Vec<String>,
        bytes: Option<Vec<u8>>,
    }

    fn observer() -> (WatchService, Receiver<Observation>) {
        let (send, receive) = mpsc::channel();
        let watcher = WatchService::with_callback(move |path, windows| {
            let mut windows = windows.to_vec();
            windows.sort();
            let _ = send.send(Observation {
                path: path.to_owned(),
                windows,
                bytes: fs::read(path).ok(),
            });
        })
        .unwrap();
        (watcher, receive)
    }

    fn update(watcher: &WatchService, label: &str, paths: &[&Path]) {
        watcher.sync_window(
            label,
            paths.iter().map(|path| path.to_path_buf()).collect(),
            || true,
        );
    }

    fn directories(watcher: &WatchService) -> HashSet<PathBuf> {
        watcher.backend.lock().unwrap().directories.clone()
    }

    fn replace(path: &Path, bytes: &[u8]) {
        crate::files::atomic_write(path, bytes, crate::files::AtomicWrite::Replace, || Ok(()))
            .unwrap();
    }

    fn expect_event(
        receive: &Receiver<Observation>,
        path: &Path,
        bytes: Option<&[u8]>,
        windows: &[&str],
    ) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while let Ok(event) =
            receive.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if event.path == path && event.bytes.as_deref() == bytes {
                assert_eq!(event.windows, windows);
                return;
            }
        }
        panic!("no event for {} with bytes {bytes:?}", path.display());
    }

    #[test]
    fn shares_real_directory_watches_across_documents_and_windows() {
        let first = TestDirectory::new();
        let second = TestDirectory::new();
        let a = first.file("a.md");
        let b = first.file("b.md");
        let c = second.file("c.md");
        let (watcher, receive) = observer();
        update(&watcher, "main", &[&a, &b, &c]);
        update(&watcher, "main-1", &[&a]);
        assert_eq!(
            directories(&watcher),
            HashSet::from([first.0.clone(), second.0.clone()])
        );

        replace(&a, b"both windows");
        expect_event(&receive, &a, Some(b"both windows"), &["main", "main-1"]);
        update(&watcher, "main", &[&b, &c]);
        replace(&a, b"second window only");
        expect_event(&receive, &a, Some(b"second window only"), &["main-1"]);
        watcher.remove_window("main-1");

        update(&watcher, "main", &[&b]);
        assert_eq!(directories(&watcher), HashSet::from([first.0.clone()]));
        replace(&a, b"closed path");
        replace(&b, b"remaining tab");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let event = receive
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            assert_ne!(event.bytes.as_deref(), Some(b"closed path".as_slice()));
            if event.path == b && event.bytes.as_deref() == Some(b"remaining tab") {
                assert_eq!(event.windows, ["main"]);
                break;
            }
        }
        update(&watcher, "main", &[]);
        assert!(directories(&watcher).is_empty());
        assert!(watcher.windows.lock().unwrap().is_empty());
    }

    #[test]
    fn follows_rename_atomic_replacements_and_reopens_in_the_old_directory() {
        let first = TestDirectory::new();
        let second = TestDirectory::new();
        let a = first.file("initial.md");
        let renamed = first.0.join("renamed.md");
        let copy = second.file("copy.md");
        let (watcher, receive) = observer();
        update(&watcher, "main", &[&a]);
        fs::rename(&a, &renamed).unwrap();
        expect_event(&receive, &a, None, &["main"]);
        update(&watcher, "main", &[&renamed]);
        for bytes in [b"after rename".as_slice(), b"second replacement"] {
            replace(&renamed, bytes);
            expect_event(&receive, &renamed, Some(bytes), &["main"]);
        }

        update(&watcher, "main", &[&copy]);
        assert_eq!(directories(&watcher), HashSet::from([second.0.clone()]));
        replace(&copy, b"after Save As");
        expect_event(&receive, &copy, Some(b"after Save As"), &["main"]);
        for _ in 0..10 {
            update(&watcher, "main", &[]);
            assert!(directories(&watcher).is_empty());
            update(&watcher, "main", &[&renamed]);
            assert_eq!(directories(&watcher), HashSet::from([first.0.clone()]));
        }
        replace(&renamed, b"back in the old directory");
        expect_event(
            &receive,
            &renamed,
            Some(b"back in the old directory"),
            &["main"],
        );
    }

    #[test]
    fn destruction_clears_an_in_flight_subscription_and_rejects_late_updates() {
        let dir = TestDirectory::new();
        let path = dir.file("a.md");
        let paths = HashSet::from([path.clone()]);
        let (watcher, _) = observer();
        let (entered, wait_for_update) = mpsc::channel();
        let (resume, wait_for_close) = mpsc::channel();

        std::thread::scope(|scope| {
            scope.spawn(|| {
                watcher.sync_window("main", paths.clone(), move || {
                    entered.send(()).unwrap();
                    wait_for_close.recv().unwrap();
                    true
                });
            });
            wait_for_update
                .recv_timeout(Duration::from_secs(5))
                .unwrap();
            scope.spawn(|| watcher.remove_window("main"));
            resume.send(()).unwrap();
        });
        assert!(directories(&watcher).is_empty());
        assert!(watcher.sync_window("main", paths, || false).is_empty());
        assert!(directories(&watcher).is_empty());
        assert!(watcher.windows.lock().unwrap().is_empty());
    }
}
