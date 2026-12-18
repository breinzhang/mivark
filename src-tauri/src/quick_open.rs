use std::collections::HashMap;
use std::ffi::OsStr;
use std::ops::ControlFlow::{self, Break, Continue};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use cap_std::fs::{Dir, ReadDir};
use serde::Serialize;
use tauri::{State, WebviewWindow};

use crate::asset_file::{open_child, open_dir};
use crate::commands::AppState;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::paths::PathRegistry;

#[derive(Default)]
pub struct QuickOpenScans {
    next: AtomicU64,
    windows: Mutex<HashMap<String, Arc<Scan>>>,
}

pub(crate) struct Scan {
    id: String,
    pub(crate) root: PathBuf,
    started: AtomicBool,
    pub(crate) cancelled: AtomicBool,
}

impl QuickOpenScans {
    pub(crate) fn begin(&self, window: &str, root: PathBuf) -> String {
        let id = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        let scan = Arc::new(Scan {
            id: id.clone(),
            root,
            started: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        });
        let old = self
            .windows
            .lock()
            .expect("quick open scans poisoned")
            .insert(window.to_owned(), scan);
        if let Some(old) = old {
            old.cancelled.store(true, Ordering::Relaxed);
        }
        id
    }

    pub(crate) fn start(&self, window: &str, id: &str) -> Option<Arc<Scan>> {
        self.windows
            .lock()
            .expect("quick open scans poisoned")
            .get(window)
            .filter(|scan| scan.id == id && !scan.started.swap(true, Ordering::Relaxed))
            .cloned()
    }

    pub(crate) fn take(&self, window: &str, id: Option<&str>) -> Option<Arc<Scan>> {
        let mut windows = self.windows.lock().expect("quick open scans poisoned");
        if windows
            .get(window)
            .is_some_and(|scan| id.is_none_or(|id| scan.id == id))
        {
            windows.remove(window)
        } else {
            None
        }
    }

    pub fn cancel(&self, window: &str, id: Option<&str>) {
        if let Some(scan) = self.take(window, id) {
            scan.cancelled.store(true, Ordering::Relaxed);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickOpenFile {
    path: String,
    relative_path: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickOpenIndex {
    files: Vec<QuickOpenFile>,
    truncated: bool,
    skipped: usize,
}

#[derive(Clone, Copy)]
struct Limits {
    depth: usize,
    entries: usize,
    files: usize,
    path_bytes: usize,
}

const LIMITS: Limits = Limits {
    depth: 32,
    entries: 50_000,
    files: 10_000,
    path_bytes: 4 * 1024 * 1024,
};

fn authorized_root(paths: &PathRegistry, root: &str) -> Result<PathBuf, FileError> {
    let path = Path::new(root);
    if !path.is_absolute() || !paths.has_directory(path) {
        return Err(FileError::not_authorized(root));
    }
    Ok(path.to_path_buf())
}

#[derive(Default)]
pub(crate) struct WalkStatus {
    pub truncated: bool,
    pub skipped: usize,
}

struct Walker<'a> {
    limits: Limits,
    cancelled: &'a AtomicBool,
    show_hidden_files: bool,
    descend: &'a dyn Fn(&str) -> bool,
    seen: usize,
    status: WalkStatus,
}

impl Walker<'_> {
    fn walk(
        &mut self,
        dir: &Dir,
        mut items: ReadDir,
        parent: &str,
        depth: usize,
        file: &mut impl FnMut(&str) -> ControlFlow<()>,
    ) -> ControlFlow<()> {
        while !self.cancelled.load(Ordering::Relaxed) {
            let Some(item) = items.next() else { break };
            self.seen += 1;
            if self.seen > self.limits.entries {
                self.status.truncated = true;
                return Break(());
            }
            let Ok(item) = item else {
                self.status.skipped += 1;
                continue;
            };
            let name = item.file_name();
            if crate::files::is_always_hidden_name(&name) {
                continue;
            }
            let Some(name) = name.to_str() else {
                self.status.skipped += 1;
                continue;
            };
            let Ok(kind) = item.file_type() else {
                self.status.skipped += 1;
                continue;
            };
            let relative_path = if parent.is_empty() {
                name.to_owned()
            } else {
                format!("{parent}/{name}")
            };
            if kind.is_dir() {
                if !(self.descend)(&relative_path) {
                    continue;
                }
                if depth == self.limits.depth {
                    self.status.truncated = true;
                    continue;
                }
                if let Ok((child, entries)) = open_child(dir, OsStr::new(name))
                    .and_then(|child| child.entries().map(|entries| (child, entries)))
                {
                    self.walk(&child, entries, &relative_path, depth + 1, file)?;
                } else {
                    self.status.skipped += 1;
                }
            } else if kind.is_file() && (self.show_hidden_files || !name.starts_with('.')) {
                file(&relative_path)?;
            }
        }
        Continue(())
    }
}

fn walk_root(
    root: &Path,
    cancelled: &AtomicBool,
    limits: Limits,
    show_hidden_files: bool,
    descend: &dyn Fn(&str) -> bool,
    mut file: impl FnMut(&str) -> ControlFlow<()>,
) -> Result<Option<WalkStatus>, FileError> {
    if cancelled.load(Ordering::Relaxed) {
        return Ok(None);
    }
    let read_error = |error| io_error(&root.to_string_lossy(), &error);
    let dir = open_dir(root).map_err(read_error)?;
    let entries = dir.entries().map_err(read_error)?;
    let mut walker = Walker {
        limits,
        cancelled,
        show_hidden_files,
        descend,
        seen: 0,
        status: WalkStatus::default(),
    };
    if walker.walk(&dir, entries, "", 0, &mut file).is_break() {
        walker.status.truncated = true;
    }
    Ok((!cancelled.load(Ordering::Relaxed)).then_some(walker.status))
}

pub(crate) fn walk_folder(
    root: &Path,
    cancelled: &AtomicBool,
    show_hidden_files: bool,
    descend: &dyn Fn(&str) -> bool,
    file: impl FnMut(&str) -> ControlFlow<()>,
) -> Result<Option<WalkStatus>, FileError> {
    walk_root(root, cancelled, LIMITS, show_hidden_files, descend, file)
}

fn scan_root(
    root: &Path,
    cancelled: &AtomicBool,
    limits: Limits,
    show_hidden_files: bool,
) -> Result<Option<QuickOpenIndex>, FileError> {
    let mut result = QuickOpenIndex::default();
    let mut path_bytes = 0;
    let status = walk_root(
        root,
        cancelled,
        limits,
        show_hidden_files,
        &|path| !path.rsplit('/').next().unwrap_or_default().starts_with('.'),
        |relative_path| {
            let path = root.join(relative_path);
            let Some(path) = path.to_str() else {
                result.skipped += 1;
                return Continue(());
            };
            path_bytes += path.len() + relative_path.len();
            if result.files.len() == limits.files || path_bytes > limits.path_bytes {
                return Break(());
            }
            result.files.push(QuickOpenFile {
                path: path.to_owned(),
                relative_path: relative_path.to_owned(),
            });
            Continue(())
        },
    )?;
    Ok(status.map(|status| {
        result.truncated = status.truncated;
        result.skipped += status.skipped;
        result
    }))
}

#[tauri::command]
pub fn begin_quick_open(
    root: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<String, FileError> {
    let root = authorized_root(&state.paths, &root)?;
    Ok(state.quick_open.begin(window.label(), root))
}

#[tauri::command]
pub async fn scan_quick_open(
    id: String,
    show_hidden_files: bool,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<QuickOpenIndex>, FileError> {
    let Some(scan) = state.quick_open.start(window.label(), &id) else {
        return Ok(None);
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        scan_root(&scan.root, &scan.cancelled, LIMITS, show_hidden_files)
    })
    .await;
    if state.quick_open.take(window.label(), Some(&id)).is_none() {
        return Ok(None);
    }
    result.map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))?
}

#[tauri::command]
pub fn cancel_quick_open(id: String, window: WebviewWindow, state: State<'_, AppState>) {
    state.quick_open.cancel(window.label(), Some(&id));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "mivark-quick-open-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn scan(root: &Path, limits: Limits) -> QuickOpenIndex {
        scan_root(root, &AtomicBool::new(false), limits, false)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn scan_requires_an_explicit_directory_grant_for_the_requested_root() {
        let temp = TestDir::new();
        let registry = PathRegistry::new();
        let root = temp.0.join("project");
        let other = temp.0.join("other");
        let nested = root.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir(&other).unwrap();
        for path in [&root, &other] {
            fs::write(path.join("same.md"), "").unwrap();
        }
        fs::write(nested.join("same.md"), "").unwrap();
        fs::write(nested.join("使用说明.json"), "").unwrap();
        fs::write(nested.join(".internal.md"), "").unwrap();
        fs::write(nested.join("plain_notes"), "hello").unwrap();
        fs::write(nested.join("archive.bin"), [0u8, 1, 2]).unwrap();
        fs::write(nested.join("server.log"), "").unwrap();
        fs::write(root.join(".env.local"), "").unwrap();
        fs::write(root.join(".DS_Store"), "").unwrap();
        fs::write(nested.join(".DS_Store"), "").unwrap();
        fs::create_dir(root.join(".hidden")).unwrap();
        fs::write(root.join(".hidden/settings.toml"), "").unwrap();
        registry.authorize(&root).unwrap();
        for path in [
            &other,
            &nested,
            &root.join("same.md"),
            &root.join("../other"),
        ] {
            let error = authorized_root(&registry, path.to_str().unwrap()).unwrap_err();
            assert_eq!(error.code, FileErrorCode::NotAuthorized);
        }
        let result = scan(
            &authorized_root(&registry, root.to_str().unwrap()).unwrap(),
            LIMITS,
        );
        assert!(!result.truncated);
        assert_eq!(result.skipped, 0);
        let mut paths: Vec<_> = result
            .files
            .iter()
            .map(|file| file.relative_path.as_str())
            .collect();
        paths.sort_unstable();
        assert_eq!(
            paths,
            [
                "nested/archive.bin",
                "nested/plain_notes",
                "nested/same.md",
                "nested/server.log",
                "nested/使用说明.json",
                "same.md"
            ]
        );
        let with_hidden = scan_root(&root, &AtomicBool::new(false), LIMITS, true)
            .unwrap()
            .unwrap();
        assert!(
            with_hidden
                .files
                .iter()
                .any(|file| file.relative_path == ".env.local")
        );
        assert!(
            !with_hidden
                .files
                .iter()
                .any(|file| file.relative_path.ends_with(".DS_Store"))
        );
        assert!(
            !with_hidden
                .files
                .iter()
                .any(|file| file.relative_path.starts_with(".hidden/"))
        );
        for file in result.files {
            assert_eq!(
                Path::new(&file.path),
                root.join(&file.relative_path).canonicalize().unwrap()
            );
        }
    }

    #[test]
    fn depth_file_and_entry_limits_report_a_partial_index() {
        let temp = TestDir::new();
        let root = &temp.0;
        fs::create_dir_all(root.join("nested/deeper")).unwrap();
        fs::write(root.join("nested/visible.md"), "").unwrap();
        fs::write(root.join("nested/deeper/hidden-by-depth.md"), "").unwrap();
        for number in 0..5 {
            fs::write(root.join(format!("{number}.md")), "").unwrap();
            fs::write(root.join(format!(".{number}.md")), "").unwrap();
        }
        let result = scan(root, Limits { depth: 1, ..LIMITS });
        assert!(result.truncated);
        assert_eq!(result.files.len(), 6);
        assert!(
            result
                .files
                .iter()
                .all(|file| !file.relative_path.contains("deeper"))
        );
        let result = scan(root, Limits { files: 3, ..LIMITS });
        assert!(result.truncated);
        assert_eq!(result.files.len(), 3);
        let result = scan(
            root,
            Limits {
                entries: 2,
                ..LIMITS
            },
        );
        assert!(result.truncated);
        assert!(result.files.len() <= 2);
        let result = scan(
            root,
            Limits {
                path_bytes: 1,
                ..LIMITS
            },
        );
        assert!(result.truncated);
        assert!(result.files.is_empty());
    }

    #[test]
    fn cancellation_and_replacement_are_ticket_and_window_scoped() {
        let scans = QuickOpenScans::default();
        let temp = TestDir::new();
        let first_id = scans.begin("main", temp.0.clone());
        let first = scans.start("main", &first_id).unwrap();
        assert!(scans.start("main", &first_id).is_none());
        let other_id = scans.begin("other", temp.0.clone());
        let second_id = scans.begin("main", temp.0.clone());
        scans.cancel("main", Some(&first_id));
        assert!(first.cancelled.load(Ordering::Relaxed));
        assert!(
            scan_root(&first.root, &first.cancelled, LIMITS, false)
                .unwrap()
                .is_none()
        );
        scans.cancel("main", Some(&second_id));
        assert!(scans.start("main", &second_id).is_none());
        let other = scans.start("other", &other_id).unwrap();
        assert!(!other.cancelled.load(Ordering::Relaxed));
        scans.cancel("other", None);
        assert!(other.cancelled.load(Ordering::Relaxed));
    }

    #[test]
    fn missing_or_replaced_root_returns_an_error() {
        let temp = TestDir::new();
        let root = temp.0.join("project");
        let registry = PathRegistry::new();
        fs::create_dir(&root).unwrap();
        registry.authorize(&root).unwrap();
        let root = authorized_root(&registry, root.to_str().unwrap()).unwrap();
        fs::remove_dir(&root).unwrap();
        let cancelled = AtomicBool::new(false);
        assert!(matches!(
            scan_root(&root, &cancelled, LIMITS, false),
            Err(error) if error.code == FileErrorCode::NotFound
        ));
        fs::write(&root, "").unwrap();
        assert!(scan_root(&root, &cancelled, LIMITS, false).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_never_followed_even_if_the_target_is_also_authorized() {
        use std::os::unix::fs::symlink;

        let temp = TestDir::new();
        let root = temp.0.join("project");
        let other = temp.0.join("other");
        fs::create_dir_all(root.join("inside")).unwrap();
        fs::create_dir(&other).unwrap();
        fs::write(root.join("inside/local.md"), "").unwrap();
        fs::write(other.join("secret.md"), "").unwrap();
        symlink(&other, root.join("outside")).unwrap();
        symlink(other.join("secret.md"), root.join("linked.md")).unwrap();
        symlink(root.join("inside"), root.join("alias")).unwrap();
        symlink(root.join("missing"), root.join("broken")).unwrap();
        symlink(&root, root.join("loop")).unwrap();
        let registry = PathRegistry::new();
        for path in [&root, &other] {
            registry.authorize(path).unwrap();
        }
        let root = authorized_root(&registry, root.to_str().unwrap()).unwrap();
        let result = scan(&root, LIMITS);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].relative_path, "inside/local.md");
        assert!(!result.truncated);

        let parent = temp.0.join("moving");
        fs::create_dir_all(parent.join("old-project")).unwrap();
        let nested = parent.join("old-project");
        registry.authorize(&nested).unwrap();
        fs::rename(&parent, temp.0.join("moved")).unwrap();
        fs::create_dir(other.join("old-project")).unwrap();
        symlink(&other, &parent).unwrap();
        let nested = authorized_root(&registry, nested.to_str().unwrap()).unwrap();
        assert!(scan_root(&nested, &AtomicBool::new(false), LIMITS, false).is_err());
    }
}
