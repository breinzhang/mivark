use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::assets::AssetRegistry;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{self, AtomicWrite, PAGE_MAX_BYTES};
use crate::paths::{PathRegistry, canonicalize_lenient, ensure_regular_file, percent_decode};
use crate::sync::SyncService;
use crate::types::{
    AssetInfo, Eol, FileIdentity, FileKind, OpenBatch, OpenItem, OpenResult, OpenSource,
    OverwritePolicy, PageResult, SaveAsResult, SaveResult,
};
use crate::watch::WatchService;

pub struct AppState {
    pub paths: PathRegistry,
    pub quick_open: crate::quick_open::QuickOpenScans,
    pub folder_search: crate::quick_open::QuickOpenScans,
    /// Taken by every write to a project file, and by the sync executor for
    /// the moment it moves a download into place.
    pub workspace_files: Arc<Mutex<()>>,
    pub assets: AssetRegistry,
    pub watch: std::sync::OnceLock<Arc<WatchService>>,
    pub sync: std::sync::OnceLock<Arc<SyncService>>,
    /// Undelivered native open batches keyed by the receiving window.
    pending_open: Mutex<HashMap<String, Vec<OpenBatch>>>,
    /// Windows whose close the user has confirmed (unsaved-changes guard, R03).
    pub close_confirmed: Mutex<HashSet<String>>,
    pub unsaved_session_lock: Mutex<()>,
    pending_folders: Mutex<HashMap<String, String>>,
    window_counter: AtomicU64,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            paths: PathRegistry::new(),
            quick_open: crate::quick_open::QuickOpenScans::default(),
            folder_search: crate::quick_open::QuickOpenScans::default(),
            workspace_files: Arc::new(Mutex::new(())),
            assets: AssetRegistry::new(),
            watch: std::sync::OnceLock::new(),
            sync: std::sync::OnceLock::new(),
            pending_open: Mutex::new(HashMap::new()),
            close_confirmed: Mutex::new(HashSet::new()),
            unsaved_session_lock: Mutex::new(()),
            pending_folders: Mutex::new(HashMap::new()),
            window_counter: AtomicU64::new(1),
        }
    }

    pub fn watcher(&self) -> Option<Arc<WatchService>> {
        self.watch.get().cloned()
    }

    pub fn sync(&self) -> Option<Arc<SyncService>> {
        self.sync.get().cloned()
    }

    /// Tells the sync service that a project file changed. It never blocks
    /// and never fails the operation that made the change.
    pub fn note_local_change(&self, path: &Path) {
        if let Some(sync) = self.sync() {
            sync.note_local_change(path);
        }
    }

    fn queue_open_batch(
        &self,
        label: &str,
        source: OpenSource,
        items: impl IntoIterator<Item = OpenItem>,
    ) -> bool {
        let mut seen = HashSet::new();
        let items: Vec<_> = items
            .into_iter()
            .filter(|item| match item {
                OpenItem::File { path } | OpenItem::Folder { path } => seen.insert(path.clone()),
                OpenItem::Error { .. } => true,
            })
            .collect();
        if items.is_empty() {
            return false;
        }
        self.pending_open
            .lock()
            .expect("pending open poisoned")
            .entry(label.to_string())
            .or_default()
            .push(OpenBatch { source, items });
        true
    }

    fn take_pending_for_window(&self, label: &str) -> Vec<OpenBatch> {
        self.pending_open
            .lock()
            .expect("pending open poisoned")
            .remove(label)
            .unwrap_or_default()
    }

    pub fn remove_pending_for_window(&self, label: &str) {
        self.take_pending_for_window(label);
        self.quick_open.cancel(label, None);
        self.folder_search.cancel(label, None);
        self.pending_folders
            .lock()
            .expect("pending folders poisoned")
            .remove(label);
    }

    pub fn next_window_label(&self) -> String {
        let n = self.window_counter.fetch_add(1, Ordering::Relaxed);
        // The Tauri config already creates `main`; all additional windows
        // must use a distinct label, including the very first one.
        format!("main-{n}")
    }
}

fn read_text_file(path: &Path, kind: FileKind, sniffed: bool) -> Result<OpenResult, FileError> {
    // Stat FIRST so an oversized file is downgraded to paged without ever
    // being fully read into memory (R08).
    let size = std::fs::metadata(path)
        .map_err(|e| io_error(&path.to_string_lossy(), &e))?
        .len();
    let inline_limit = match kind {
        FileKind::Markdown => files::MARKDOWN_INLINE_MAX,
        FileKind::Json => files::JSON_INLINE_MAX,
        FileKind::Text => files::TEXT_INLINE_MAX,
        FileKind::Image | FileKind::Pdf => unreachable!("binary files use a dedicated viewer"),
    };
    if size > inline_limit {
        let identity = files::file_identity(path, kind, files::current_token(path)?)?;
        return Ok(OpenResult {
            identity,
            kind,
            eol: None,
            has_bom: None,
            mixed_eol: None,
            text: None,
            paged: true,
        });
    }
    let bytes = std::fs::read(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    let decoded = files::decode_text(&bytes).map_err(|err| {
        if sniffed && err.code == FileErrorCode::InvalidUtf8 {
            FileError::new(
                FileErrorCode::UnsupportedType,
                crate::locale::detail("unsupportedKindPath", path.display()),
                false,
            )
        } else {
            err
        }
    })?;
    if kind == FileKind::Text && decoded.text.contains('\0') {
        return Err(FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::detail("unsupportedKindPath", path.display()),
            false,
        ));
    }
    // For editable files, bind the token to the same bytes we just decoded.
    let identity = files::file_identity(path, kind, files::token_for_written(path, &bytes)?)?;
    Ok(OpenResult {
        identity,
        kind,
        eol: Some(decoded.eol),
        has_bom: Some(decoded.has_bom),
        mixed_eol: Some(decoded.mixed_eol),
        text: Some(decoded.text),
        paged: false,
    })
}

fn read_image_file(path: &Path) -> Result<OpenResult, FileError> {
    ensure_regular_file(path)?;
    let head = files::read_head(path, 16)?;
    if head.is_empty() {
        return Err(FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::text("emptyImage"),
            false,
        ));
    }
    let mime = files::sniff_image_kind(&head).ok_or_else(|| {
        FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::text("unsupportedImageContents"),
            false,
        )
    })?;
    let _ = mime; // strict MIME check happens again in register_asset
    let bytes_meta = std::fs::metadata(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    if bytes_meta.len() > files::IMAGE_INLINE_MAX {
        return Err(FileError::new(
            FileErrorCode::FileTooLarge,
            crate::locale::detail("imagePreviewTooLarge", bytes_meta.len()),
            true,
        ));
    }
    let token = files::current_token(path)?;
    let identity = files::file_identity(path, FileKind::Image, token)?;
    Ok(OpenResult {
        identity,
        kind: FileKind::Image,
        eol: None,
        has_bom: None,
        mixed_eol: None,
        text: None,
        paged: false,
    })
}

fn is_pdf(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(1024)]
        .windows(5)
        .any(|window| window == b"%PDF-")
}

fn open_pdf(path: &Path) -> Result<OpenResult, FileError> {
    if !is_pdf(&files::read_head(path, 1024)?) {
        return Err(FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::text("invalidPdfContents"),
            false,
        ));
    }
    let identity = files::file_identity(path, FileKind::Pdf, files::current_token(path)?)?;
    Ok(OpenResult {
        identity,
        kind: FileKind::Pdf,
        eol: None,
        has_bom: None,
        mixed_eol: None,
        text: None,
        paged: false,
    })
}

#[tauri::command]
pub async fn read_pdf(
    app: AppHandle,
    path: String,
    file_token: String,
) -> Result<tauri::ipc::Response, FileError> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        let state = app.state::<AppState>();
        let canonical = state.paths.ensure_authorized(Path::new(&path))?;
        ensure_regular_file(&canonical)?;
        if files::kind_for_path(&canonical) != Some(FileKind::Pdf) {
            return Err(FileError::new(
                FileErrorCode::UnsupportedType,
                crate::locale::text("notPdf"),
                false,
            ));
        }
        let conflict = || {
            FileError::new(
                FileErrorCode::ExternalModification,
                crate::locale::text("pdfChangedDuringRead"),
                true,
            )
        };
        if files::current_token(&canonical)? != file_token {
            return Err(conflict());
        }
        let file = std::fs::File::open(&canonical).map_err(|err| io_error(&path, &err))?;
        let too_large = || {
            FileError::new(
                FileErrorCode::FileTooLarge,
                crate::locale::text("pdfTooLarge"),
                true,
            )
        };
        if file.metadata().map_err(|err| io_error(&path, &err))?.len() > files::PDF_PREVIEW_MAX {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        file.take(files::PDF_PREVIEW_MAX + 1)
            .read_to_end(&mut bytes)
            .map_err(|err| io_error(&path, &err))?;
        if bytes.len() as u64 > files::PDF_PREVIEW_MAX {
            return Err(too_large());
        }
        if !is_pdf(&bytes) {
            return Err(FileError::new(
                FileErrorCode::UnsupportedType,
                crate::locale::text("invalidPdfContents"),
                false,
            ));
        }
        if files::current_token(&canonical)? != file_token {
            return Err(conflict());
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|err| FileError::new(FileErrorCode::Unknown, err.to_string(), true))?
}

/// Authorize frontend paths from recent files, session restore, or a clicked
/// document link. Native open requests use the window-scoped batch queue.
#[tauri::command]
pub fn authorize_paths(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<String>, FileError> {
    let raws: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    let canonical = state.paths.authorize_all(&raws)?;
    Ok(canonical
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub async fn pick_open_files(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<String>, FileError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<PathBuf>>>();
    // A suffix filter would prevent selecting extensionless files and dotfiles.
    // open_document validates the selected file before reading it.
    app.dialog().file().pick_files(move |files| {
        let _ = tx.send(files.map(|list| {
            list.into_iter()
                .filter_map(|f| f.into_path().ok())
                .collect::<Vec<PathBuf>>()
        }));
    });
    let picked = rx
        .await
        .map_err(|_| {
            FileError::new(
                FileErrorCode::Unknown,
                crate::locale::text("openDialogInterrupted"),
                true,
            )
        })?
        .unwrap_or_default();
    let raws: Vec<PathBuf> = picked;
    let canonical = state.paths.authorize_all(&raws)?;
    Ok(canonical
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub async fn pick_save_destination(
    app: AppHandle,
    state: State<'_, AppState>,
    default_name: String,
    kind: FileKind,
) -> Result<Option<String>, FileError> {
    let dialog = app.dialog().file().set_file_name(&default_name);
    let dialog = match kind {
        FileKind::Markdown => dialog.add_filter("Markdown", files::MARKDOWN_EXTS),
        FileKind::Json => dialog.add_filter("JSON", files::JSON_EXTS),
        FileKind::Text => dialog,
        _ => return Err(unsupported_text_save()),
    };
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<tauri_plugin_dialog::FilePath>>();
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    let picked = rx.await.map_err(|_| {
        FileError::new(
            FileErrorCode::Unknown,
            crate::locale::text("saveDialogInterrupted"),
            true,
        )
    })?;
    match picked {
        None => Ok(None),
        Some(fp) => {
            let raw = fp
                .into_path()
                .map_err(|e| FileError::new(FileErrorCode::InvalidPath, format!("{e}"), false))?;
            let canonical = state.paths.authorize(&raw)?;
            Ok(Some(canonical.to_string_lossy().into_owned()))
        }
    }
}

#[tauri::command]
pub fn open_document(
    path: String,
    exact_path: Option<bool>,
    state: State<'_, AppState>,
) -> Result<OpenResult, FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    if exact_path == Some(true) && canonical != Path::new(&path) {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("sessionPathRedirected"),
            true,
        ));
    }
    ensure_regular_file(&canonical)?;

    let (kind, sniffed) = match files::kind_for_path(&canonical) {
        Some(kind) => (kind, false),
        None if files::sniff_text_file(&canonical)? => (FileKind::Text, true),
        None => {
            return Err(FileError::new(
                FileErrorCode::UnsupportedType,
                crate::locale::detail("unsupportedKindPath", canonical.display()),
                false,
            ));
        }
    };

    let result = match kind {
        FileKind::Image => read_image_file(&canonical)?,
        FileKind::Pdf => open_pdf(&canonical)?,
        _ => read_text_file(&canonical, kind, sniffed)?,
    };
    if kind.is_text() {
        state.paths.remember_file(&canonical);
    }

    // One-line operational log (path only, never content) — also the observable
    // used by the desktop open-file smoke test.
    eprintln!("[mivark] opened {}", canonical.display());
    Ok(result)
}

#[tauri::command]
pub fn read_file_page(
    path: String,
    file_token: String,
    byte_offset: u64,
    max_bytes: u64,
    state: State<'_, AppState>,
) -> Result<PageResult, FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    ensure_regular_file(&canonical)?;
    let max_bytes = max_bytes.min(PAGE_MAX_BYTES);

    // Token is the version guard for paged reads (04-INTERFACES §2).
    let current = files::current_token(&canonical)?;
    if current != file_token {
        return Err(FileError::new(
            FileErrorCode::ExternalModification,
            crate::locale::text("fileChangedDuringRead"),
            true,
        ));
    }

    use std::io::{Read, Seek, SeekFrom};
    let mut f =
        std::fs::File::open(&canonical).map_err(|e| io_error(&canonical.to_string_lossy(), &e))?;
    let mut buf = vec![0u8; max_bytes as usize];
    f.seek(SeekFrom::Start(byte_offset))
        .map_err(|e| io_error(&canonical.to_string_lossy(), &e))?;
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = f
            .read(&mut buf[filled..])
            .map_err(|e| io_error(&canonical.to_string_lossy(), &e))?;
        if n == 0 {
            break;
        }
        filled += n;
    }

    // Trim to a UTF-8 boundary so pages never produce replacement characters;
    // a COMPLETE trailing multibyte char is kept and only cross-page splits
    // are deferred (R12; see files::utf8_page_prefix for the exact rules).
    let usable = files::utf8_page_prefix(&buf[..filled]);
    let text = String::from_utf8_lossy(&buf[..usable]).into_owned();
    let next = byte_offset + usable as u64;
    let size = f
        .metadata()
        .map_err(|e| io_error(&canonical.to_string_lossy(), &e))?
        .len();
    Ok(PageResult {
        text,
        next_byte_offset: next,
        eof: next >= size,
    })
}

fn unsupported_text_save() -> FileError {
    FileError::new(
        FileErrorCode::UnsupportedType,
        crate::locale::text("saveExtensionMismatch"),
        false,
    )
}

fn validate_text_save(path: &Path, kind: FileKind) -> Result<(), FileError> {
    match kind {
        FileKind::Markdown | FileKind::Json => {
            if files::kind_for_path(path) == Some(kind) {
                Ok(())
            } else {
                Err(unsupported_text_save())
            }
        }
        FileKind::Text => match files::kind_for_path(path) {
            Some(FileKind::Text) | None => Ok(()),
            _ => Err(unsupported_text_save()),
        },
        FileKind::Image | FileKind::Pdf => Err(unsupported_text_save()),
    }
}

fn external_modification() -> FileError {
    FileError::new(
        FileErrorCode::ExternalModification,
        crate::locale::text("fileChangedOnDisk"),
        true,
    )
}

// The editor uses the canonical path returned by open or the save picker.
// Refuse a name that now resolves to a different path, even if its bytes
// happen to match the reviewed version.
fn verify_save_path(path: &Path) -> Result<(), FileError> {
    match canonicalize_lenient(path) {
        Ok(canonical) if canonical == path => Ok(()),
        Ok(_) => Err(external_modification()),
        Err(err) if err.code == FileErrorCode::NotFound => Err(external_modification()),
        Err(err) => Err(err),
    }
}

fn verify_document_version(path: &Path, expected_token: &str) -> Result<(), FileError> {
    verify_save_path(path)?;
    if files::current_token(path)? != expected_token {
        return Err(external_modification());
    }
    Ok(())
}

#[tauri::command]
pub fn save_text_document(
    path: String,
    kind: FileKind,
    expected_token: String,
    text: String,
    eol: Eol,
    has_bom: bool,
    state: State<'_, AppState>,
) -> Result<SaveResult, FileError> {
    let _lock = state
        .workspace_files
        .lock()
        .expect("workspace files poisoned");
    let requested = Path::new(&path);
    verify_save_path(requested)?;
    let canonical = state.paths.ensure_authorized(requested)?;
    if canonical != requested {
        return Err(external_modification());
    }
    validate_text_save(&canonical, kind)?;

    let verify = || verify_document_version(&canonical, &expected_token);
    verify()?;
    let bytes = files::encode_text(&text, eol, has_bom);
    let mode = if expected_token == files::MISSING_FILE_TOKEN {
        AtomicWrite::CreateNew
    } else {
        AtomicWrite::Replace
    };
    files::atomic_write(&canonical, &bytes, mode, verify).map_err(|err| {
        if err.code == FileErrorCode::PathExists {
            external_modification()
        } else {
            err
        }
    })?;
    let token = files::token_for_written(&canonical, &bytes)?;
    let identity = files::file_identity(&canonical, kind, token)?;
    drop(_lock);
    state.note_local_change(&canonical);
    Ok(SaveResult { identity })
}

fn save_as_conflict(path: &Path) -> Result<SaveAsResult, FileError> {
    let target_token = match verify_save_path(path) {
        Ok(()) => files::overwrite_token(path)?,
        Err(err) if err.code == FileErrorCode::ExternalModification => None,
        Err(err) => return Err(err),
    };
    Ok(SaveAsResult::Conflict { target_token })
}

fn verify_overwrite_version(path: &Path, expected_token: &str) -> Result<(), FileError> {
    verify_save_path(path)?;
    if files::overwrite_token(path)?.as_deref() != Some(expected_token) {
        return Err(external_modification());
    }
    Ok(())
}

fn save_as_bytes(
    registry: &PathRegistry,
    path: &Path,
    kind: FileKind,
    overwrite_policy: OverwritePolicy,
    bytes: &[u8],
) -> Result<SaveAsResult, FileError> {
    // Authorize before inspecting the destination's contents. A stale or
    // retargeted name cannot be offered as an overwrite of another path.
    let canonical = registry.ensure_authorized(path)?;
    if canonical != path {
        return Ok(SaveAsResult::Conflict { target_token: None });
    }
    validate_text_save(path, kind)?;

    let written = match overwrite_policy {
        OverwritePolicy::FailIfExists => {
            // Existing destinations can be reviewed before staging the draft.
            // The exclusive rename also handles files that appear later.
            match std::fs::symlink_metadata(path) {
                Ok(_) => return save_as_conflict(path),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(io_error(&path.to_string_lossy(), &err)),
            }
            files::atomic_write(path, bytes, AtomicWrite::CreateNew, || {
                verify_save_path(path)
            })
        }
        OverwritePolicy::Overwrite { expected_token } => {
            files::atomic_write(path, bytes, AtomicWrite::Replace, || {
                verify_overwrite_version(path, &expected_token)
            })
        }
    };
    match written {
        Ok(()) => {
            let token = files::token_for_written(path, bytes)?;
            let identity = files::file_identity(path, kind, token)?;
            Ok(SaveAsResult::Saved { identity })
        }
        Err(err)
            if matches!(
                err.code,
                FileErrorCode::PathExists | FileErrorCode::ExternalModification
            ) =>
        {
            save_as_conflict(path)
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn save_text_document_as(
    path: String,
    kind: FileKind,
    text: String,
    eol: Eol,
    has_bom: bool,
    overwrite_policy: OverwritePolicy,
    app: AppHandle,
) -> Result<SaveAsResult, FileError> {
    // Large existing destinations are hashed in full on a blocking worker.
    let path = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let result = {
            let _lock = state
                .workspace_files
                .lock()
                .expect("workspace files poisoned");
            let bytes = files::encode_text(&text, eol, has_bom);
            save_as_bytes(&state.paths, &path, kind, overwrite_policy, &bytes)
        };
        if matches!(result, Ok(SaveAsResult::Saved { .. })) {
            state.note_local_change(&path);
        }
        result
    })
    .await
    .map_err(|err| FileError::new(FileErrorCode::Unknown, err.to_string(), true))?
}

#[tauri::command]
pub fn stat_document(path: String, state: State<'_, AppState>) -> Result<FileIdentity, FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    let kind = files::resolve_open_kind(&canonical)?.ok_or_else(|| {
        FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::text("unsupportedKind"),
            false,
        )
    })?;
    let token = files::current_token(&canonical)?;
    files::file_identity(&canonical, kind, token)
}

/// The caller's native window owns this snapshot. Each path must still be
/// authorized and name the same canonical document, including a missing leaf.
#[tauri::command]
pub fn sync_document_watches(
    paths: Vec<String>,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Vec<String> {
    let Some(watcher) = state.watcher() else {
        return Vec::new();
    };
    let paths = paths
        .into_iter()
        .map(PathBuf::from)
        .filter_map(|path| {
            let canonical = state.paths.ensure_authorized(&path).ok()?;
            (canonical == path && !canonical.is_dir()).then_some(canonical)
        })
        .collect();
    watcher
        .sync_window(window.label(), paths, || {
            window
                .app_handle()
                .get_webview_window(window.label())
                .is_some()
        })
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

#[tauri::command]
pub fn resolve_relative_target(
    document_path: String,
    reference: String,
) -> Result<Option<String>, FileError> {
    let prefix = r"\\?\";
    let start = if reference.starts_with(prefix) {
        prefix.len()
    } else {
        0
    };
    let end = reference[start..]
        .find(['#', '?'])
        .map_or(reference.len(), |index| start + index);
    let clean = &reference[..end];
    if clean.is_empty() {
        return Ok(None);
    }
    let joined = if clean
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        let Some(path) = tauri::Url::parse(clean)
            .ok()
            .and_then(|url| url.to_file_path().ok())
        else {
            return Ok(None);
        };
        path
    } else {
        let decoded = percent_decode(clean);
        let target = Path::new(&decoded);
        if target.is_absolute() {
            target.to_path_buf()
        } else {
            let base = Path::new(&document_path);
            let Some(parent) = base.parent().filter(|parent| parent.is_absolute()) else {
                return Ok(None);
            };
            crate::paths::join_relative_path(parent, &decoded)
        }
    };
    let canonical = canonicalize_lenient(&joined)?;
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

#[tauri::command]
pub fn bind_document_root(
    document_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<(), FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    state.assets.bind_root(&document_id, &canonical)
}

#[tauri::command]
pub async fn pick_markdown_image(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, FileError> {
    pick_markdown_file_with_dialog(app, &state, true).await
}

#[tauri::command]
pub async fn pick_markdown_file(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, FileError> {
    pick_markdown_file_with_dialog(app, &state, false).await
}

async fn pick_markdown_file_with_dialog(
    app: AppHandle,
    state: &AppState,
    image_only: bool,
) -> Result<Option<String>, FileError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<tauri_plugin_dialog::FilePath>>();
    let dialog = app.dialog().file();
    let dialog = if image_only {
        dialog.add_filter(crate::locale::text("image"), files::IMAGE_EXTS)
    } else {
        dialog
    };
    dialog.pick_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(picked) = rx.await.map_err(|_| {
        FileError::new(
            FileErrorCode::Unknown,
            crate::locale::text("openDialogInterrupted"),
            true,
        )
    })?
    else {
        return Ok(None);
    };
    let raw = picked
        .into_path()
        .map_err(|error| FileError::new(FileErrorCode::InvalidPath, error.to_string(), false))?;
    let canonical = canonicalize_lenient(&raw)?;
    ensure_regular_file(&canonical)?;
    state.paths.remember_file(&canonical);
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn import_markdown_image(
    app: AppHandle,
    document_id: String,
    document_path: String,
    source_path: String,
) -> Result<String, FileError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let document = PathBuf::from(&document_path);
        let imported = crate::image_import::import(
            &state.paths,
            &state.assets,
            &document_id,
            &document,
            Path::new(&source_path),
        );
        if let Ok(name) = &imported
            && let Some(parent) = document.parent()
        {
            state.note_local_change(&parent.join(name));
        }
        imported
    })
    .await
    .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))?
}

#[tauri::command]
pub fn register_asset(
    document_id: String,
    reference: String,
    state: State<'_, AppState>,
) -> Result<AssetInfo, FileError> {
    state.assets.register(&document_id, &reference, |p| {
        state.paths.ensure_authorized(p)
    })
}

#[tauri::command]
pub fn release_document_assets(
    document_id: String,
    state: State<'_, AppState>,
) -> Result<(), FileError> {
    state.assets.release(&document_id);
    Ok(())
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), FileError> {
    let lower = url.to_ascii_lowercase();
    let allowed = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:");
    if !allowed {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::detail("disallowedScheme", url),
            false,
        ));
    }
    app_opener_open(&url)
}

#[tauri::command]
pub fn open_external_file(path: String, state: State<'_, AppState>) -> Result<(), FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    ensure_regular_file(&canonical)?;
    app_opener_open(&canonical.to_string_lossy())
}

#[tauri::command]
pub fn reveal_path(path: String, state: State<'_, AppState>) -> Result<(), FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    tauri_plugin_opener::reveal_item_in_dir(canonical)
        .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))
}

fn app_opener_open(target: &str) -> Result<(), FileError> {
    tauri_plugin_opener::open_url(target, None::<&str>).map_err(|e| {
        FileError::new(
            FileErrorCode::Unknown,
            crate::locale::detail("systemOpenFailed", e),
            true,
        )
    })
}

/// Validate and grant an existing, supported path selected through a native
/// input. The lenient save-target canonicalization is unsuitable here.
pub fn prepare_open_path(registry: &PathRegistry, raw: &Path) -> OpenItem {
    let display_path = raw.to_string_lossy();
    let prepare = || {
        if raw.as_os_str().is_empty() {
            return Err(FileError::new(
                FileErrorCode::InvalidPath,
                "路径为空",
                false,
            ));
        }
        let canonical = std::fs::canonicalize(raw).map_err(|e| io_error(&display_path, &e))?;
        let path = canonical
            .to_str()
            .ok_or_else(|| {
                FileError::new(FileErrorCode::InvalidPath, "路径不是有效的 UTF-8", false)
            })?
            .to_owned();
        let metadata = std::fs::metadata(&canonical).map_err(|e| io_error(&display_path, &e))?;
        if metadata.is_dir() {
            registry.remember_directory(&canonical);
            Ok(OpenItem::Folder { path })
        } else if metadata.is_file() && files::resolve_open_kind(&canonical)?.is_some() {
            registry.remember_file(&canonical);
            Ok(OpenItem::File { path })
        } else {
            Err(FileError::new(
                FileErrorCode::UnsupportedType,
                crate::locale::text("unsupportedKind"),
                false,
            ))
        }
    };
    prepare().unwrap_or_else(|error| OpenItem::Error {
        path: display_path.into_owned(),
        error,
    })
}

/// CLI/open-event batches go to one window (focused → main → any).
pub fn dispatch_launch_items(
    app: &AppHandle,
    state: &AppState,
    items: impl IntoIterator<Item = OpenItem>,
) {
    let windows = app.webview_windows();
    let target = windows
        .values()
        .find(|window| window.is_focused().unwrap_or(false))
        .or_else(|| windows.get("main"))
        .or_else(|| windows.values().next());
    // LaunchServices may deliver open URLs before setup creates the main
    // webview. Queue for its configured label so it can drain on mount.
    let label = target.map_or("main", |window| window.label());
    if queue_open_items(app, state, label, OpenSource::Launch, items)
        && let Some(target) = target
    {
        let _ = target.show();
        let _ = target.set_focus();
    }
}

/// Keep each request until the destination webview drains it. The event is
/// only a wake-up signal, so a cold start and duplicate signals are safe.
pub fn queue_open_items(
    app: &AppHandle,
    state: &AppState,
    label: &str,
    source: OpenSource,
    items: impl IntoIterator<Item = OpenItem>,
) -> bool {
    if !state.queue_open_batch(label, source, items) {
        return false;
    }
    let _ = app.emit_to(label, "mivark://open-paths", ());
    true
}

#[tauri::command]
pub fn take_pending_open_paths(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Vec<OpenBatch> {
    state.take_pending_for_window(window.label())
}

/// User confirmed closing `window` (unsaved-changes guard, R03). Marks it so
/// the CloseRequested interception lets the close through, then closes it.
#[tauri::command]
pub fn confirm_close(window: tauri::WebviewWindow, state: State<'_, AppState>) {
    state
        .close_confirmed
        .lock()
        .expect("close confirmed poisoned")
        .insert(window.label().to_string());
    let _ = window.close();
}

fn next_window_position<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<(f64, f64)> {
    let windows = app.webview_windows();
    let parent = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.get("main"))?;
    let pos = parent.outer_position().ok()?;
    let monitor = parent.current_monitor().ok()??;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let min_x = f64::from(area.position.x) / scale;
    let min_y = f64::from(area.position.y) / scale;
    let max_x = (min_x + f64::from(area.size.width) / scale - 1180.0).max(min_x);
    let max_y = (min_y + f64::from(area.size.height) / scale - 780.0).max(min_y);
    let offset = |value: f64, min: f64, max: f64| {
        let next = value + 28.0;
        if next > max { min } else { next.max(min) }
    };
    let x = offset(f64::from(pos.x) / scale, min_x, max_x);
    let y = offset(f64::from(pos.y) / scale, min_y, max_y);
    Some((x, y))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WindowMenuAction {
    NewWindow,
    Quit,
}

/// Run native window operations after the focused WebView handles the menu event.
#[tauri::command]
pub async fn window_menu_action(app: AppHandle, action: WindowMenuAction) -> Result<(), String> {
    match action {
        WindowMenuAction::NewWindow => create_window(&app)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        WindowMenuAction::Quit => {
            // ExitRequested lets each window persist its Hot Exit session.
            app.exit(0);
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
const MAC_TITLEBAR_HEIGHT: f64 = 36.0;
#[cfg(target_os = "macos")]
const MAC_TRAFFIC_LIGHT_WIDTH: f64 = 78.0;
#[cfg(target_os = "macos")]
const MAC_RESIZE_EDGE_MARGIN: f64 = 4.0;
#[cfg(target_os = "macos")]
const MAC_DOUBLE_CLICK_MOVE_TOLERANCE: f64 = 4.0;

#[cfg(target_os = "macos")]
fn is_in_macos_titlebar_drag_rect(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    is_fullscreen: bool,
    has_attached_sheet: bool,
    control_pressed: bool,
) -> bool {
    if is_fullscreen || has_attached_sheet || control_pressed {
        return false;
    }
    if width <= MAC_TRAFFIC_LIGHT_WIDTH + MAC_RESIZE_EDGE_MARGIN || height <= MAC_TITLEBAR_HEIGHT {
        return false;
    }
    let top_y = height - y;
    (MAC_RESIZE_EDGE_MARGIN..=MAC_TITLEBAR_HEIGHT).contains(&top_y)
        && (MAC_TRAFFIC_LIGHT_WIDTH..=(width - MAC_RESIZE_EDGE_MARGIN)).contains(&x)
}

#[cfg(target_os = "macos")]
fn find_webview_window_by_number(
    app: &AppHandle,
    window_number: isize,
) -> Option<tauri::WebviewWindow> {
    use objc2_app_kit::NSWindow;

    for window in app.webview_windows().values() {
        if let Ok(raw) = window.ns_window()
            && !raw.is_null()
        {
            // SAFETY: Called on the AppKit main thread while iterating live Tauri windows.
            let ns_window = unsafe { &*raw.cast::<NSWindow>() };
            if ns_window.windowNumber() == window_number {
                return Some(window.clone());
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq)]
struct ActiveMacTitlebarDrag {
    window_number: isize,
    start_hw_mouse_x: f64,
    start_hw_mouse_y: f64,
    start_origin_x: f64,
    start_origin_y: f64,
    grab_local_x: f64,
    grab_local_y: f64,
}

#[cfg(target_os = "macos")]
fn compute_macos_drag_origin(
    drag: ActiveMacTitlebarDrag,
    current_hw_mouse_x: f64,
    current_hw_mouse_y: f64,
    current_origin_x: f64,
    current_origin_y: f64,
    event_local_x: f64,
    event_local_y: f64,
) -> (f64, f64) {
    let hw_dx = current_hw_mouse_x - drag.start_hw_mouse_x;
    let hw_dy = current_hw_mouse_y - drag.start_hw_mouse_y;
    if hw_dx.abs() > f64::EPSILON || hw_dy.abs() > f64::EPSILON {
        (drag.start_origin_x + hw_dx, drag.start_origin_y + hw_dy)
    } else {
        (
            current_origin_x + (event_local_x - drag.grab_local_x),
            current_origin_y + (event_local_y - drag.grab_local_y),
        )
    }
}

/// Install a native AppKit local event monitor on macOS to handle custom titlebar
/// press-and-hold window dragging and double-click maximize synchronously on the
/// main thread.
///
/// Driving window movement directly via `LeftMouseDown` / `LeftMouseDragged` /
/// `LeftMouseUp` and `NSWindow::setFrameOrigin:` avoids both async WebKit XPC
/// loss of `NSApp.currentEvent` and macOS `performWindowDragWithEvent:` failures
/// inside `TitleBarStyle::Overlay` / local event monitors.
#[cfg(target_os = "macos")]
pub fn install_macos_titlebar_monitor(app: &AppHandle) {
    use std::cell::{Cell, RefCell};
    use std::ptr::NonNull;
    use std::rc::Rc;

    use objc2::MainThreadMarker;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSWindow, NSWindowStyleMask,
    };
    use objc2_foundation::NSPoint;

    thread_local! {
        static MONITOR_TOKEN: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    }

    if MainThreadMarker::new().is_none() {
        return;
    }

    let already_installed = MONITOR_TOKEN.with(|slot| slot.borrow().is_some());
    if already_installed {
        return;
    }

    let app_handle = app.clone();
    let active_drag: Rc<Cell<Option<ActiveMacTitlebarDrag>>> = Rc::new(Cell::new(None));
    let pending_double_click: Rc<Cell<Option<(isize, f64, f64)>>> = Rc::new(Cell::new(None));

    let block = block2::RcBlock::new(move |event_ptr: NonNull<NSEvent>| -> *mut NSEvent {
        let Some(mtm) = MainThreadMarker::new() else {
            return event_ptr.as_ptr();
        };
        // SAFETY: AppKit guarantees `event_ptr` is a valid `NSEvent` for the duration of the
        // local monitor callback on the main thread.
        let event = unsafe { event_ptr.as_ref() };
        let event_type = event.r#type();

        if event_type == NSEventType::LeftMouseDragged {
            if let Some(drag) = active_drag.get() {
                if let Some(webview) =
                    find_webview_window_by_number(&app_handle, drag.window_number)
                    && let Ok(raw) = webview.ns_window()
                    && !raw.is_null()
                {
                    // SAFETY: `raw` is a live `NSWindow` pointer owned by Tauri on the main thread.
                    let ns_window = unsafe { &*raw.cast::<NSWindow>() };
                    if ns_window
                        .styleMask()
                        .contains(NSWindowStyleMask::FullScreen)
                        || ns_window.attachedSheet().is_some()
                    {
                        active_drag.set(None);
                        return event_ptr.as_ptr();
                    }
                    let current_hw = NSEvent::mouseLocation();
                    let current_origin = ns_window.frame().origin;
                    let loc = event.locationInWindow();
                    let (next_x, next_y) = compute_macos_drag_origin(
                        drag,
                        current_hw.x,
                        current_hw.y,
                        current_origin.x,
                        current_origin.y,
                        loc.x,
                        loc.y,
                    );
                    ns_window.setFrameOrigin(NSPoint::new(next_x, next_y));
                    return std::ptr::null_mut();
                }
                active_drag.set(None);
            }
            return event_ptr.as_ptr();
        }

        if event_type == NSEventType::LeftMouseUp {
            if active_drag.take().is_some() {
                return std::ptr::null_mut();
            }
            if let Some((saved_window, start_x, start_y)) = pending_double_click.take()
                && let Some(ns_window) = event.window(mtm)
                && ns_window.windowNumber() == saved_window
            {
                let loc = event.locationInWindow();
                let frame = ns_window.frame();
                let moved = (loc.x - start_x).abs() > MAC_DOUBLE_CLICK_MOVE_TOLERANCE
                    || (loc.y - start_y).abs() > MAC_DOUBLE_CLICK_MOVE_TOLERANCE;
                let still_in_titlebar = is_in_macos_titlebar_drag_rect(
                    loc.x,
                    loc.y,
                    frame.size.width,
                    frame.size.height,
                    ns_window
                        .styleMask()
                        .contains(NSWindowStyleMask::FullScreen),
                    ns_window.attachedSheet().is_some(),
                    event
                        .modifierFlags()
                        .contains(NSEventModifierFlags::Control),
                );
                if !moved
                    && still_in_titlebar
                    && let Some(webview) = find_webview_window_by_number(&app_handle, saved_window)
                    && webview.is_resizable().unwrap_or(false)
                {
                    if webview.is_maximized().unwrap_or(false) {
                        let _ = webview.unmaximize();
                    } else if webview.is_maximizable().unwrap_or(false) {
                        let _ = webview.maximize();
                    }
                }
                return std::ptr::null_mut();
            }
            return event_ptr.as_ptr();
        }

        if event_type != NSEventType::LeftMouseDown {
            return event_ptr.as_ptr();
        }

        active_drag.set(None);
        pending_double_click.set(None);

        let Some(ns_window) = event.window(mtm) else {
            return event_ptr.as_ptr();
        };
        let window_number = ns_window.windowNumber();
        if find_webview_window_by_number(&app_handle, window_number).is_none() {
            return event_ptr.as_ptr();
        }

        let loc = event.locationInWindow();
        let frame = ns_window.frame();
        let modifiers = event.modifierFlags();
        let in_titlebar = is_in_macos_titlebar_drag_rect(
            loc.x,
            loc.y,
            frame.size.width,
            frame.size.height,
            ns_window
                .styleMask()
                .contains(NSWindowStyleMask::FullScreen),
            ns_window.attachedSheet().is_some(),
            modifiers.contains(NSEventModifierFlags::Control),
        );
        if !in_titlebar {
            return event_ptr.as_ptr();
        }

        let click_count = event.clickCount();
        if click_count == 1 {
            if !ns_window.isKeyWindow() && !modifiers.contains(NSEventModifierFlags::Command) {
                ns_window.makeKeyAndOrderFront(None);
            }
            let start_hw = NSEvent::mouseLocation();
            active_drag.set(Some(ActiveMacTitlebarDrag {
                window_number,
                start_hw_mouse_x: start_hw.x,
                start_hw_mouse_y: start_hw.y,
                start_origin_x: frame.origin.x,
                start_origin_y: frame.origin.y,
                grab_local_x: loc.x,
                grab_local_y: loc.y,
            }));
            return std::ptr::null_mut();
        }
        if click_count == 2 {
            pending_double_click.set(Some((window_number, loc.x, loc.y)));
            return std::ptr::null_mut();
        }

        std::ptr::null_mut()
    });

    // SAFETY: The block returns either `event_ptr.as_ptr()` (valid) or null, and we keep
    // the returned monitor token retained for the lifetime of the application.
    let token = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::LeftMouseDown | NSEventMask::LeftMouseDragged | NSEventMask::LeftMouseUp,
            &block,
        )
    };
    MONITOR_TOKEN.with(|slot| {
        *slot.borrow_mut() = token;
    });
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacDragEventPlan {
    Skip,
    UseCurrentEvent,
    Synthesize { preserve_event_number: bool },
}

#[cfg(target_os = "macos")]
fn plan_macos_window_drag(
    pressed_mouse_buttons: usize,
    current_event_kind: Option<objc2_app_kit::NSEventType>,
    same_window: bool,
) -> MacDragEventPlan {
    use objc2_app_kit::NSEventType;

    // Bit 0 represents the primary mouse button in +[NSEvent pressedMouseButtons].
    if (pressed_mouse_buttons & 1) == 0 {
        return MacDragEventPlan::Skip;
    }
    match current_event_kind {
        Some(NSEventType::LeftMouseDown) if same_window => MacDragEventPlan::UseCurrentEvent,
        Some(NSEventType::LeftMouseDown | NSEventType::LeftMouseDragged) => {
            MacDragEventPlan::Synthesize {
                preserve_event_number: true,
            }
        }
        _ => MacDragEventPlan::Synthesize {
            preserve_event_number: false,
        },
    }
}

#[cfg(target_os = "macos")]
fn perform_macos_window_drag(window: &tauri::WebviewWindow) -> Result<(), String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSEvent, NSEventType, NSWindow};
    use objc2_foundation::NSProcessInfo;

    let mtm =
        MainThreadMarker::new().ok_or_else(|| "window drag requires main thread".to_string())?;
    let raw_window = window.ns_window().map_err(|error| error.to_string())?;
    if raw_window.is_null() {
        return Ok(());
    }
    // SAFETY: Tauri's `ns_window()` returns a valid `NSWindow` pointer owned by the window
    // on the main thread for the duration of this synchronous callback.
    let ns_window = unsafe { &*raw_window.cast::<NSWindow>() };
    let window_number = ns_window.windowNumber();
    let app = NSApplication::sharedApplication(mtm);
    let current_event = app.currentEvent();
    let current_event_kind = current_event.as_deref().map(|event| event.r#type());
    let same_window = current_event
        .as_deref()
        .is_some_and(|event| event.windowNumber() == window_number);

    match plan_macos_window_drag(
        NSEvent::pressedMouseButtons(),
        current_event_kind,
        same_window,
    ) {
        MacDragEventPlan::Skip => Ok(()),
        MacDragEventPlan::UseCurrentEvent => {
            if let Some(event) = current_event {
                ns_window.performWindowDragWithEvent(&event);
            }
            Ok(())
        }
        MacDragEventPlan::Synthesize {
            preserve_event_number,
        } => {
            let timestamp = current_event
                .as_deref()
                .map(|event| event.timestamp())
                .unwrap_or_else(|| NSProcessInfo::processInfo().systemUptime());
            let event_number = if preserve_event_number {
                current_event
                    .as_deref()
                    .map_or(0, |event| event.eventNumber())
            } else {
                0
            };
            let location = ns_window.mouseLocationOutsideOfEventStream();
            let modifiers = NSEvent::modifierFlags_class();
            if let Some(event) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                NSEventType::LeftMouseDown,
                location,
                modifiers,
                timestamp,
                window_number,
                None,
                event_number,
                1,
                1.0,
            ) {
                ns_window.performWindowDragWithEvent(&event);
            }
            Ok(())
        }
    }
}

/// Start dragging the calling desktop window synchronously on the main thread.
///
/// On macOS, Tauri's built-in async `plugin:window|start_dragging` hops through
/// Tokio and `CFRunLoop` before calling `tao::Window::drag_window()`, by which
/// point `NSApp.currentEvent` can be `nil` or already advanced to
/// `LeftMouseDragged` / `MouseMoved` / `Pressure`, causing `tao` to drop or
/// mis-dispatch `performWindowDragWithEvent:`. Executing synchronously on the
/// main thread and synthesizing a window-local `LeftMouseDown` event when
/// needed while the primary button is held makes titlebar dragging reliable.
#[tauri::command]
pub fn start_window_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.is_fullscreen().unwrap_or(false) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        if objc2::MainThreadMarker::new().is_some() {
            perform_macos_window_drag(&window)
        } else {
            let handle = window.clone();
            window
                .run_on_main_thread(move || {
                    let _ = perform_macos_window_drag(&handle);
                })
                .map_err(|error| error.to_string())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.start_dragging().map_err(|error| error.to_string())
    }
}

pub fn build_app_window<R: tauri::Runtime>(
    app: &AppHandle<R>,
    label: &str,
    position: Option<(f64, f64)>,
) -> tauri::Result<tauri::WebviewWindow<R>> {
    let manager = app.state::<crate::updater::UpdaterManager>();
    let _window_creation = manager.start_window()?;
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()));
    if let Some((x, y)) = position {
        builder = builder.position(x, y);
    }
    builder = builder
        .title(app.config().product_name.as_deref().unwrap_or("Mivark"))
        .inner_size(1180.0, 780.0)
        .min_inner_size(640.0, 420.0)
        .enable_clipboard_access();
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).shadow(true);
    }
    builder.build()
}

/// Create an additional main-style window (menu: 新窗口). The new webview
/// runs the same frontend with its own independent document store.
fn create_window<R: tauri::Runtime>(app: &AppHandle<R>) -> tauri::Result<String> {
    let state = app.state::<AppState>();
    let label = state.next_window_label();
    build_app_window(app, &label, next_window_position(app))?;
    Ok(label)
}

#[tauri::command]
pub async fn pick_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, FileError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<tauri_plugin_dialog::FilePath>>();
    app.dialog().file().pick_folder(move |folder| {
        let _ = tx.send(folder);
    });
    let picked = rx.await.map_err(|_| {
        FileError::new(
            FileErrorCode::Unknown,
            crate::locale::text("folderDialogInterrupted"),
            true,
        )
    })?;
    match picked {
        None => Ok(None),
        Some(fp) => {
            let raw = fp
                .into_path()
                .map_err(|e| FileError::new(FileErrorCode::InvalidPath, format!("{e}"), false))?;
            let canonical = state.paths.authorize(&raw)?;
            Ok(Some(canonical.to_string_lossy().into_owned()))
        }
    }
}

pub const DIRECTORY_LIST_CAP: usize = 2000;

fn directory_entry(
    path: &Path,
    file_type: std::fs::FileType,
    size: impl FnOnce() -> u64,
) -> Option<crate::types::DirEntry> {
    let is_dir = file_type.is_dir();
    let file_kind = if is_dir {
        None
    } else if file_type.is_file() {
        files::kind_for_path(path)
    } else {
        return None;
    };
    Some(crate::types::DirEntry {
        name: path.file_name()?.to_string_lossy().into_owned(),
        path: path.to_string_lossy().into_owned(),
        is_dir,
        file_kind,
        size_bytes: if is_dir { 0 } else { size() },
    })
}

/// List supported entries for an already-authorized directory. An explicitly
/// revealed child counts toward the cap when it matches the visibility setting.
fn list_dir_entries(
    path: &Path,
    reveal_child: Option<&Path>,
    show_hidden_files: bool,
) -> Result<crate::types::DirListing, FileError> {
    let meta = std::fs::metadata(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    if !meta.is_dir() {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("notFolder"),
            false,
        ));
    }
    let visible = |child: &Path| {
        let name = child.file_name();
        if name.is_some_and(files::is_always_hidden_name) {
            return false;
        }
        show_hidden_files || !name.is_some_and(|name| name.as_encoded_bytes().starts_with(b"."))
    };
    // Include the reveal target even when it is outside the listing cap.
    let revealed = reveal_child
        .filter(|child| child.parent() == Some(path) && visible(child))
        .and_then(|child| {
            let meta = std::fs::symlink_metadata(child).ok()?;
            directory_entry(child, meta.file_type(), || meta.len())
        });
    let mut entries: Vec<_> = revealed.into_iter().collect();
    let read = std::fs::read_dir(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    let mut truncated = false;
    for item in read {
        let Ok(item) = item else { continue };
        let child = item.path();
        if !visible(&child) || reveal_child == Some(child.as_path()) {
            continue;
        }
        let Ok(ft) = item.file_type() else { continue };
        let Some(entry) =
            directory_entry(&child, ft, || item.metadata().map(|m| m.len()).unwrap_or(0))
        else {
            continue;
        };
        if entries.len() >= DIRECTORY_LIST_CAP {
            truncated = true;
            break;
        }
        entries.push(entry);
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(crate::types::DirListing {
        path: path.to_string_lossy().into_owned(),
        entries,
        truncated,
    })
}

#[tauri::command]
pub async fn list_directory(
    path: String,
    reveal_child: Option<PathBuf>,
    show_hidden_files: Option<bool>,
    state: State<'_, AppState>,
) -> Result<crate::types::DirListing, FileError> {
    let canonical = state.paths.ensure_authorized(Path::new(&path))?;
    tauri::async_runtime::spawn_blocking(move || {
        list_dir_entries(
            &canonical,
            reveal_child.as_deref(),
            show_hidden_files.unwrap_or(true),
        )
    })
    .await
    .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_as_accepts_only_a_version_bound_overwrite_policy() {
        assert_eq!(
            serde_json::from_str::<OverwritePolicy>(r#"{"kind":"failIfExists"}"#).unwrap(),
            OverwritePolicy::FailIfExists
        );
        assert_eq!(
            serde_json::from_str::<OverwritePolicy>(
                r#"{"kind":"overwrite","expectedToken":"reviewed"}"#
            )
            .unwrap(),
            OverwritePolicy::Overwrite {
                expected_token: "reviewed".into()
            }
        );
        assert!(serde_json::from_str::<OverwritePolicy>(r#"{"kind":"overwrite"}"#).is_err());
        assert_eq!(
            serde_json::to_value(SaveAsResult::Conflict { target_token: None }).unwrap(),
            serde_json::json!({ "kind": "conflict", "targetToken": null })
        );
    }

    #[test]
    fn save_as_creates_and_replaces_real_bytes_only_for_the_reviewed_version() {
        let dir = std::env::temp_dir().join(format!("mivark-save-as-{:x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let paths = PathRegistry::new();
        let target = paths.authorize(&dir.join("副本.json")).unwrap();
        let draft = files::encode_text("{\n  \"a\": 1\n}\n", Eol::Crlf, true);
        let save = |policy| save_as_bytes(&paths, &target, FileKind::Json, policy, &draft).unwrap();

        let SaveAsResult::Saved { identity } = save(OverwritePolicy::FailIfExists) else {
            panic!("new target should be created");
        };
        assert_eq!(identity.file_token, files::sha256_hex(&draft));
        assert_eq!(
            std::fs::read(&target).unwrap(),
            b"\xef\xbb\xbf{\r\n  \"a\": 1\r\n}\r\n"
        );

        // Same-size rewrites of a destination larger than the normal token's
        // content-hash threshold still invalidate consent.
        let mut external = vec![b'a'; files::JSON_INLINE_MAX as usize + 1];
        std::fs::write(&target, &external).unwrap();
        let SaveAsResult::Conflict {
            target_token: Some(confirmed),
        } = save(OverwritePolicy::FailIfExists)
        else {
            panic!("existing file requires consent");
        };
        external[0] = b'b';
        std::fs::write(&target, &external).unwrap();
        let SaveAsResult::Conflict {
            target_token: Some(fresh),
        } = save(OverwritePolicy::Overwrite {
            expected_token: confirmed.clone(),
        })
        else {
            panic!("stale overwrite consent must conflict");
        };
        assert_ne!(fresh, confirmed);
        assert_eq!(
            Some(&fresh),
            files::overwrite_token(&target).unwrap().as_ref()
        );
        assert_eq!(std::fs::read(&target).unwrap(), external);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

        let request = OverwritePolicy::Overwrite {
            expected_token: fresh,
        };
        assert!(matches!(save(request.clone()), SaveAsResult::Saved { .. }));
        assert_eq!(std::fs::read(&target).unwrap(), draft);
        std::fs::remove_file(&target).unwrap();
        assert!(matches!(
            save(request),
            SaveAsResult::Conflict { target_token: None }
        ));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn overwrite_consent_cannot_be_reused_for_another_path_with_the_same_bytes() {
        let dir =
            std::env::temp_dir().join(format!("mivark-save-as-path-{:x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let paths = PathRegistry::new();
        let root = paths.authorize(&dir).unwrap();
        let target = root.join("target.md");
        let other = root.join("other.md");
        std::fs::write(&target, b"same content").unwrap();
        std::fs::write(&other, b"same content").unwrap();
        let expected_token = files::overwrite_token(&target).unwrap().unwrap();

        let result = save_as_bytes(
            &paths,
            &other,
            FileKind::Markdown,
            OverwritePolicy::Overwrite {
                expected_token: expected_token.clone(),
            },
            b"draft",
        )
        .unwrap();
        let SaveAsResult::Conflict {
            target_token: Some(fresh),
        } = result
        else {
            panic!("the same bytes at another path need their own consent");
        };
        assert_ne!(fresh, expected_token);
        assert_eq!(std::fs::read(&other).unwrap(), b"same content");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ordinary_save_rechecks_the_disk_version_after_staging() {
        let dir = std::env::temp_dir().join(format!("mivark-save-{:x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.canonicalize().unwrap().join("note.md");
        std::fs::write(&path, b"reviewed").unwrap();
        let expected = files::current_token(&path).unwrap();
        verify_document_version(&path, &expected).unwrap();
        let error = files::atomic_write(&path, b"draft", AtomicWrite::Replace, || {
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
            std::fs::write(&path, b"changed during staging").unwrap();
            verify_document_version(&path, &expected)
        })
        .unwrap_err();
        assert_eq!(error.code, FileErrorCode::ExternalModification);
        assert_eq!(std::fs::read(&path).unwrap(), b"changed during staging");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn save_as_consent_does_not_follow_a_retargeted_path_with_identical_content() {
        let dir =
            std::env::temp_dir().join(format!("mivark-save-as-link-{:x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let paths = PathRegistry::new();
        let root = paths.authorize(&dir).unwrap();
        let target = root.join("target.md");
        let other = root.join("other.md");
        std::fs::write(&target, b"same content").unwrap();
        std::fs::write(&other, b"same content").unwrap();
        let expected_token = files::overwrite_token(&target).unwrap().unwrap();
        std::fs::remove_file(&target).unwrap();
        std::os::unix::fs::symlink(&other, &target).unwrap();
        let result = save_as_bytes(
            &paths,
            &target,
            FileKind::Markdown,
            OverwritePolicy::Overwrite { expected_token },
            b"draft",
        )
        .unwrap();
        assert!(matches!(
            result,
            SaveAsResult::Conflict { target_token: None }
        ));
        assert!(target.is_symlink());
        assert_eq!(std::fs::read(&other).unwrap(), b"same content");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pending_paths_are_only_drained_by_their_receiving_window() {
        let state = AppState::new();
        let file = |path: &str| OpenItem::File { path: path.into() };
        state.queue_open_batch("main", OpenSource::Launch, [file("/a.md")]);
        state.queue_open_batch("main-1", OpenSource::Drop, [file("/b.md"), file("/b.md")]);
        state.queue_open_batch("main-1", OpenSource::Launch, [file("/c.md")]);

        let batches = state.take_pending_for_window("main-1");
        assert!(matches!(batches.as_slice(), [drop, launch]
            if matches!(drop.source, OpenSource::Drop)
            && matches!(drop.items.as_slice(), [OpenItem::File { path }] if path == "/b.md")
            && matches!(launch.source, OpenSource::Launch)
            && matches!(launch.items.as_slice(), [OpenItem::File { path }] if path == "/c.md")));
        assert!(state.take_pending_for_window("main-2").is_empty());
        assert!(state.take_pending_for_window("main-1").is_empty());
        assert_eq!(state.take_pending_for_window("main").len(), 1);
        state.queue_open_batch("main-1", OpenSource::Drop, [file("/b.md")]);
        state.remove_pending_for_window("main-1");
        assert!(state.take_pending_for_window("main-1").is_empty());
    }

    #[test]
    fn native_batch_authorizes_valid_items_without_granting_failed_or_unselected_paths() {
        let root = std::env::temp_dir().join(format!("mivark-open-{:x}", rand::random::<u64>()));
        let first = root.join("first.md");
        let missing = root.join("missing.md");
        let unsupported = root.join("bad.bin");
        let extensionless = root.join("notes");
        let folder = root.join("project");
        let child = folder.join("child.md");
        let unselected = root.join("unselected.md");
        let last = root.join("last.json");
        std::fs::create_dir_all(&folder).unwrap();
        for path in [&first, &extensionless, &child, &unselected, &last] {
            std::fs::write(path, b"test").unwrap();
        }
        std::fs::write(&unsupported, b"\x00\xff\xfe\x01binary").unwrap();

        let state = AppState::new();
        let inputs = [
            &first,
            &missing,
            &unsupported,
            &extensionless,
            &folder,
            &last,
        ];
        state.queue_open_batch(
            "main",
            OpenSource::Launch,
            inputs.map(|path| prepare_open_path(&state.paths, path)),
        );
        let batches = state.take_pending_for_window("main");
        assert!(matches!(
            batches[0].items.as_slice(),
            [OpenItem::File { .. }, OpenItem::Error { error: missing, .. },
             OpenItem::Error { error: unsupported, .. }, OpenItem::File { .. },
             OpenItem::Folder { .. }, OpenItem::File { .. }]
             if missing.code == FileErrorCode::NotFound
             && unsupported.code == FileErrorCode::UnsupportedType
        ));
        for authorized in [&first, &extensionless, &folder, &child, &last] {
            assert!(state.paths.ensure_authorized(authorized).is_ok());
        }
        for denied in [&missing, &unsupported, &unselected] {
            assert_eq!(
                state.paths.ensure_authorized(denied).unwrap_err().code,
                FileErrorCode::NotAuthorized
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn additional_windows_never_reuse_configured_main_label() {
        let state = AppState::new();
        let first = state.next_window_label();
        let second = state.next_window_label();
        assert_ne!(first, "main", "Tauri configuration already created main");
        assert_ne!(second, "main");
        assert_ne!(first, second);
    }

    #[test]
    fn percent_decode_handles_valid_and_invalid_escapes() {
        assert_eq!(percent_decode("a%20b.md"), "a b.md");
        assert_eq!(percent_decode("a%2fb.md"), "a/b.md");
        assert_eq!(percent_decode("%E4%B8%AD.md"), "中.md");
        // Invalid / truncated escapes stay literal; '+' is a path char.
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("a+b.md"), "a+b.md");
    }

    #[test]
    fn resolves_absolute_file_links_without_a_saved_document() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().canonicalize().unwrap().join("a #中文.md");
        std::fs::write(&target, b"# linked").unwrap();
        let expected = target
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let file_url = tauri::Url::from_file_path(&target).unwrap();

        assert_eq!(
            resolve_relative_target(String::new(), format!("{file_url}#heading")).unwrap(),
            Some(expected.clone()),
        );
        let reference = target
            .to_string_lossy()
            .replace(' ', "%20")
            .replace('#', "%23");
        assert_eq!(
            resolve_relative_target(String::new(), reference).unwrap(),
            Some(expected),
        );
    }

    #[test]
    fn resolve_relative_target_joins_strips_and_canonicalizes() {
        let dir = std::env::temp_dir().join(format!("mivark_rel_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::create_dir_all(dir.join("other")).unwrap();
        let doc = dir.join("sub").join("doc.md");
        std::fs::write(&doc, b"# x").unwrap();
        let doc_canon = doc.canonicalize().unwrap();

        let join = |p: PathBuf| p.to_string_lossy().into_owned();
        // Plain relative + ./ prefix resolve inside the doc's directory.
        assert_eq!(
            resolve_relative_target(join(doc_canon.clone()), "./next.md".to_string()).unwrap(),
            Some(join(
                dir.join("sub").canonicalize().unwrap().join("next.md")
            ))
        );
        // ../ escapes one level, %20 decodes, fragment and query strip.
        assert_eq!(
            resolve_relative_target(
                join(doc_canon.clone()),
                "../other/a%20b.md#sec?x=1".to_string()
            )
            .unwrap(),
            Some(join(
                dir.join("other").canonicalize().unwrap().join("a b.md")
            ))
        );
        // Fragment-only / empty references resolve to nothing.
        assert_eq!(
            resolve_relative_target(join(doc_canon.clone()), "#anchor".to_string()).unwrap(),
            None
        );
        // Non-existent leaf is still resolvable (open reports NOT_FOUND).
        assert_eq!(
            resolve_relative_target(join(doc_canon.clone()), "missing.md".to_string()).unwrap(),
            Some(join(
                dir.join("sub").canonicalize().unwrap().join("missing.md")
            ))
        );

        // Multi-level relative paths (both forward-slash and Windows backslash) resolve reliably.
        let deep_doc_dir = dir.join("level1").join("level2");
        let target_dir = dir.join("shared").join("guides");
        std::fs::create_dir_all(&deep_doc_dir).unwrap();
        std::fs::create_dir_all(&target_dir).unwrap();
        let deep_doc = deep_doc_dir.join("index.md");
        let target_doc = target_dir.join("intro.md");
        let nested_child_dir = deep_doc_dir.join("child").join("nested");
        std::fs::create_dir_all(&nested_child_dir).unwrap();
        let nested_child = nested_child_dir.join("leaf.md");
        std::fs::write(&deep_doc, b"# deep").unwrap();
        std::fs::write(&target_doc, b"# target").unwrap();
        std::fs::write(&nested_child, b"# leaf").unwrap();
        let deep_doc_canon = deep_doc.canonicalize().unwrap();
        let target_doc_canon = target_doc.canonicalize().unwrap();
        let nested_child_canon = nested_child.canonicalize().unwrap();

        for reference in [
            "../../shared/guides/intro.md",
            "../../shared/guides/intro.md#overview",
            r"..\..\shared\guides\intro.md",
        ] {
            assert_eq!(
                resolve_relative_target(join(deep_doc_canon.clone()), reference.to_string())
                    .unwrap(),
                Some(join(target_doc_canon.clone())),
                "failed to resolve multi-level parent reference: {reference}"
            );
        }
        for reference in [
            "child/nested/leaf.md",
            "./child/nested/leaf.md",
            r"child\nested\leaf.md",
            r".\child\nested\leaf.md",
        ] {
            assert_eq!(
                resolve_relative_target(join(deep_doc_canon.clone()), reference.to_string())
                    .unwrap(),
                Some(join(nested_child_canon.clone())),
                "failed to resolve multi-level child reference: {reference}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opens_and_serves_jpeg_webp_gif_and_bmp() {
        let formats: &[(&str, &str, &[u8])] = &[
            (
                "jpg",
                "image/jpeg",
                include_bytes!("../../tests/fixtures/images/sample.jpg"),
            ),
            (
                "webp",
                "image/webp",
                include_bytes!("../../tests/fixtures/images/sample.webp"),
            ),
            (
                "gif",
                "image/gif",
                include_bytes!("../../tests/fixtures/images/sample.gif"),
            ),
            (
                "bmp",
                "image/bmp",
                include_bytes!("../../tests/fixtures/images/sample.bmp"),
            ),
        ];
        let directory =
            std::env::temp_dir().join(format!("mivark-images-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        let paths = PathRegistry::new();
        let assets = AssetRegistry::new();
        for (extension, mime, bytes) in formats {
            let path = directory.join(format!("sample.{extension}"));
            std::fs::write(&path, bytes).unwrap();
            let canonical = paths.authorize(&path).unwrap();
            assert_eq!(files::kind_for_path(&canonical), Some(FileKind::Image));
            assert_eq!(read_image_file(&canonical).unwrap().kind, FileKind::Image);
            assets.bind_root("doc-image", &canonical).unwrap();
            let asset = assets
                .register("doc-image", &canonical.to_string_lossy(), |path| {
                    paths.ensure_authorized(path)
                })
                .unwrap();
            assert_eq!(asset.mime, *mime);
            let entry = assets.lookup("doc-image", &asset.asset_id).unwrap();
            assert_eq!(
                AssetRegistry::verified_bytes(&entry).as_deref(),
                Some(*bytes)
            );
            assets.release("doc-image");
        }
        std::fs::remove_dir_all(directory).unwrap();
    }

    fn setup(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mivark_list_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::create_dir_all(dir.join("alpha/nested")).unwrap();
        std::fs::write(dir.join("alpha/nested/a.md"), b"# nested").unwrap();
        std::fs::write(dir.join("sub/unsupported.bin"), b"\x00\xff\xfe").unwrap();
        std::fs::create_dir_all(dir.join("empty")).unwrap();
        std::fs::write(dir.join("b.md"), b"# b").unwrap();
        std::fs::write(dir.join("a.json"), b"{}").unwrap();
        std::fs::write(dir.join(".hidden.md"), b"# Hidden").unwrap();
        std::fs::write(dir.join(".editorconfig"), b"root = true").unwrap();
        std::fs::create_dir_all(dir.join(".hidden-dir")).unwrap();
        std::fs::write(dir.join("notes"), b"plain note").unwrap();
        std::fs::write(dir.join("raw.bin"), b"\x00\xff\xfe").unwrap();
        std::fs::write(dir.join("z.txt"), b"x").unwrap();
        dir
    }

    #[test]
    fn text_open_and_save_as_preserve_encoding_for_dotfiles() {
        let dir = setup("text-roundtrip");
        let source = dir.join(".env.local");
        let input = b"\xef\xbb\xbfHOST=localhost\r\n";
        std::fs::write(&source, input).unwrap();
        let opened =
            read_text_file(&source, files::kind_for_path(&source).unwrap(), false).unwrap();
        assert_eq!(opened.kind, FileKind::Text);
        assert_eq!(opened.has_bom, Some(true));
        assert_eq!(opened.eol, Some(Eol::Crlf));
        assert_eq!(opened.text.as_deref(), Some("HOST=localhost\r\n"));

        let paths = PathRegistry::new();
        let target = paths.authorize(&dir.join(".env.test")).unwrap();
        let edited =
            files::encode_text("HOST=test\n", opened.eol.unwrap(), opened.has_bom.unwrap());
        assert!(matches!(
            save_as_bytes(&paths, &target, opened.kind, OverwritePolicy::FailIfExists, &edited),
            Ok(SaveAsResult::Saved { identity }) if identity.kind == FileKind::Text
        ));
        assert_eq!(std::fs::read(target).unwrap(), b"\xef\xbb\xbfHOST=test\r\n");
        assert_eq!(std::fs::read(source).unwrap(), input);

        // Extensionless and unknown-extension text files can be opened, edited, and saved.
        let noext = dir.join("notes");
        assert_eq!(files::kind_for_path(&noext), None);
        assert_eq!(
            files::resolve_open_kind(&noext).unwrap(),
            Some(FileKind::Text)
        );
        let opened_noext = read_text_file(&noext, FileKind::Text, true).unwrap();
        assert_eq!(opened_noext.text.as_deref(), Some("plain note"));
        let noext_copy = paths.authorize(&dir.join("notes_copy")).unwrap();
        assert!(matches!(
            save_as_bytes(
                &paths,
                &noext_copy,
                FileKind::Text,
                OverwritePolicy::FailIfExists,
                b"updated note\n"
            ),
            Ok(SaveAsResult::Saved { identity }) if identity.kind == FileKind::Text
        ));
        assert_eq!(std::fs::read(&noext_copy).unwrap(), b"updated note\n");
        // Saving Text over a Markdown or Image extension is still rejected.
        assert_eq!(
            validate_text_save(&dir.join("wrong.md"), FileKind::Text)
                .unwrap_err()
                .code,
            FileErrorCode::UnsupportedType
        );
        assert_eq!(
            validate_text_save(&dir.join("wrong.png"), FileKind::Text)
                .unwrap_err()
                .code,
            FileErrorCode::UnsupportedType
        );
        // Sniffed files with invalid UTF-8 beyond the prefix still report UnsupportedType.
        let late_binary = dir.join("late_binary");
        let mut late_bytes = vec![b'a'; files::TEXT_SNIFF_BYTES as usize + 16];
        late_bytes.push(0xff);
        std::fs::write(&late_binary, &late_bytes).unwrap();
        assert!(matches!(
            read_text_file(&late_binary, FileKind::Text, true),
            Err(error) if error.code == FileErrorCode::UnsupportedType
        ));

        let log = dir.join("server.log");
        std::fs::write(&log, b"binary\0data").unwrap();
        assert!(matches!(
            read_text_file(&log, FileKind::Text, false),
            Err(error) if error.code == FileErrorCode::UnsupportedType
        ));
        std::fs::File::create(&log)
            .unwrap()
            .set_len(files::TEXT_INLINE_MAX + 1)
            .unwrap();
        assert!(read_text_file(&log, FileKind::Text, false).unwrap().paged);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn listing_sorts_dirs_first_and_respects_hidden_visibility() {
        let dir = setup("sort");
        let listing = list_dir_entries(&dir, Some(&dir.join(".hidden.md")), false).unwrap();
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "alpha", "empty", "sub", "a.json", "b.md", "notes", "raw.bin", "z.txt"
            ]
        );
        assert!(listing.entries[..3].iter().all(|entry| entry.is_dir));
        assert_eq!(
            listing.entries[3].file_kind,
            Some(crate::types::FileKind::Json)
        );
        assert_eq!(
            listing.entries[4].file_kind,
            Some(crate::types::FileKind::Markdown)
        );
        assert_eq!(listing.entries[5].file_kind, None);
        assert_eq!(listing.entries[6].file_kind, None);
        assert_eq!(listing.entries[7].file_kind, Some(FileKind::Text));
        assert!(!listing.truncated);
        let sub_listing = list_dir_entries(&dir.join("sub"), None, false).unwrap();
        assert_eq!(
            sub_listing
                .entries
                .iter()
                .map(|e| (e.name.as_str(), e.file_kind))
                .collect::<Vec<_>>(),
            vec![("unsupported.bin", None)]
        );
        let with_hidden = list_dir_entries(&dir, None, true).unwrap();
        let names: Vec<&str> = with_hidden
            .entries
            .iter()
            .map(|e| e.name.as_str())
            .collect();
        assert_eq!(
            names,
            vec![
                ".hidden-dir",
                "alpha",
                "empty",
                "sub",
                ".editorconfig",
                ".hidden.md",
                "a.json",
                "b.md",
                "notes",
                "raw.bin",
                "z.txt"
            ]
        );
        std::fs::write(dir.join(".DS_Store"), b"finder metadata").unwrap();
        for show_hidden in [false, true] {
            let listing =
                list_dir_entries(&dir, Some(&dir.join(".DS_Store")), show_hidden).unwrap();
            assert!(listing.entries.iter().all(|e| e.name != ".DS_Store"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn listing_rejects_files_and_reports_truncation() {
        let dir = setup("cap");
        // Cap the list.
        let many = DIRECTORY_LIST_CAP + 5;
        for i in 0..many {
            std::fs::write(dir.join(format!("f{i:05}.md")), b"x").unwrap();
        }
        let listing = list_dir_entries(&dir, None, true).unwrap();
        assert!(listing.truncated);
        assert_eq!(listing.entries.len(), DIRECTORY_LIST_CAP);
        let hidden = dir.join(".visible-on-request.md");
        std::fs::write(&hidden, b"# Hidden").unwrap();
        let revealed = list_dir_entries(&dir, Some(&hidden), true).unwrap();
        assert_eq!(revealed.entries.len(), DIRECTORY_LIST_CAP);
        assert!(
            revealed
                .entries
                .iter()
                .any(|entry| entry.name == ".visible-on-request.md")
        );
        // A file path is not a directory.
        let err = list_dir_entries(&dir.join("z.txt"), None, true).unwrap_err();
        assert_eq!(err.code, FileErrorCode::InvalidPath);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_drag_plan_handles_async_current_event_states() {
        use objc2_app_kit::NSEventType;

        // Released primary button must not start a drag.
        assert_eq!(
            plan_macos_window_drag(0, Some(NSEventType::LeftMouseDown), true),
            MacDragEventPlan::Skip
        );
        assert_eq!(
            plan_macos_window_drag(0b10, Some(NSEventType::LeftMouseDown), true),
            MacDragEventPlan::Skip
        );

        // Matching LeftMouseDown on the same window is passed directly.
        assert_eq!(
            plan_macos_window_drag(1, Some(NSEventType::LeftMouseDown), true),
            MacDragEventPlan::UseCurrentEvent
        );

        // LeftMouseDragged (user already started moving) synthesizes LeftMouseDown
        // while preserving the active gesture's eventNumber.
        assert_eq!(
            plan_macos_window_drag(1, Some(NSEventType::LeftMouseDragged), true),
            MacDragEventPlan::Synthesize {
                preserve_event_number: true,
            }
        );

        // Missing or non-mouse currentEvent synthesizes a fresh LeftMouseDown
        // without calling eventNumber() on an incompatible NSEvent.
        assert_eq!(
            plan_macos_window_drag(1, None, false),
            MacDragEventPlan::Synthesize {
                preserve_event_number: false,
            }
        );
        assert_eq!(
            plan_macos_window_drag(1, Some(NSEventType::MouseMoved), true),
            MacDragEventPlan::Synthesize {
                preserve_event_number: false,
            }
        );
        assert_eq!(
            plan_macos_window_drag(1, Some(NSEventType::ApplicationDefined), true),
            MacDragEventPlan::Synthesize {
                preserve_event_number: false,
            }
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_titlebar_drag_rect_excludes_traffic_lights_edges_content_and_sheets() {
        let (w, h) = (1180.0, 780.0);
        // Middle of the 36pt custom titlebar (top_y = 18).
        assert!(is_in_macos_titlebar_drag_rect(
            300.0,
            h - 18.0,
            w,
            h,
            false,
            false,
            false
        ));
        // Just inside left/right/top/bottom boundaries.
        assert!(is_in_macos_titlebar_drag_rect(
            78.0,
            h - 4.0,
            w,
            h,
            false,
            false,
            false
        ));
        assert!(is_in_macos_titlebar_drag_rect(
            w - 4.0,
            h - 36.0,
            w,
            h,
            false,
            false,
            false
        ));
        // Traffic light area (x < 78) must pass through untouched.
        assert!(!is_in_macos_titlebar_drag_rect(
            77.5,
            h - 18.0,
            w,
            h,
            false,
            false,
            false
        ));
        // Top and right 4pt resize borders must pass through untouched.
        assert!(!is_in_macos_titlebar_drag_rect(
            300.0,
            h - 3.0,
            w,
            h,
            false,
            false,
            false
        ));
        assert!(!is_in_macos_titlebar_drag_rect(
            w - 2.0,
            h - 18.0,
            w,
            h,
            false,
            false,
            false
        ));
        // Below the 36pt titlebar (tab bar / editor) must pass through untouched.
        assert!(!is_in_macos_titlebar_drag_rect(
            300.0,
            h - 37.0,
            w,
            h,
            false,
            false,
            false
        ));
        // Fullscreen, attached sheet, or Control-click must pass through untouched.
        assert!(!is_in_macos_titlebar_drag_rect(
            300.0,
            h - 18.0,
            w,
            h,
            true,
            false,
            false
        ));
        assert!(!is_in_macos_titlebar_drag_rect(
            300.0,
            h - 18.0,
            w,
            h,
            false,
            true,
            false
        ));
        assert!(!is_in_macos_titlebar_drag_rect(
            300.0,
            h - 18.0,
            w,
            h,
            false,
            false,
            true
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_drag_origin_tracks_hardware_cursor_and_local_fallback() {
        let drag = ActiveMacTitlebarDrag {
            window_number: 42,
            start_hw_mouse_x: 500.0,
            start_hw_mouse_y: 800.0,
            start_origin_x: 200.0,
            start_origin_y: 100.0,
            grab_local_x: 300.0,
            grab_local_y: 700.0,
        };
        // Hardware cursor movement applies exact screen-space delta from drag start.
        assert_eq!(
            compute_macos_drag_origin(drag, 560.0, 740.0, 200.0, 100.0, 360.0, 640.0),
            (260.0, 40.0)
        );
        // Synthetic drag where hardware cursor stays fixed falls back to window-local delta.
        assert_eq!(
            compute_macos_drag_origin(drag, 500.0, 800.0, 200.0, 100.0, 345.0, 675.0),
            (245.0, 75.0)
        );
    }
}

#[tauri::command]
pub fn path_is_directory(path: String, state: State<'_, AppState>) -> Result<bool, FileError> {
    let path = state.paths.ensure_authorized(Path::new(&path))?;
    Ok(std::fs::metadata(&path)
        .map_err(|e| io_error(&path.to_string_lossy(), &e))?
        .is_dir())
}

#[tauri::command]
pub fn take_pending_folder(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Option<String> {
    state
        .pending_folders
        .lock()
        .expect("pending folders poisoned")
        .remove(window.label())
}

#[tauri::command]
pub async fn open_folder_window(
    app: AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> Result<(), FileError> {
    let path = state.paths.ensure_authorized(Path::new(&path))?;
    if !std::fs::metadata(&path)
        .map_err(|e| io_error(&path.to_string_lossy(), &e))?
        .is_dir()
    {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("notFolder"),
            false,
        ));
    }
    let label = state.next_window_label();
    state
        .pending_folders
        .lock()
        .expect("pending folders poisoned")
        .insert(label.clone(), path.to_string_lossy().into_owned());
    let result = build_app_window(&app, &label, next_window_position(&app));
    if let Err(error) = result {
        state
            .pending_folders
            .lock()
            .expect("pending folders poisoned")
            .remove(&label);
        return Err(FileError::new(
            FileErrorCode::Unknown,
            error.to_string(),
            true,
        ));
    }
    Ok(())
}
