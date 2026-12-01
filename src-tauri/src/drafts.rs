use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::commands::AppState;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{self, AtomicWrite};
use crate::types::{Eol, FileIdentity, FileKind};

const MAX_DRAFTS: usize = 32;
const MAX_TEXT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_HEADER_BYTES: u64 = 16 * 1024;
const SUFFIX: &str = ".draft";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftDocument {
    pub file: Option<FileIdentity>,
    pub kind: FileKind,
    pub eol: Eol,
    pub has_bom: bool,
    pub mixed_eol: bool,
}

impl DraftDocument {
    fn valid(&self) -> bool {
        matches!(self.kind, FileKind::Markdown | FileKind::Json)
            && self.file.as_ref().is_none_or(|file| {
                let path = Path::new(&file.path);
                path.is_absolute()
                    && self.kind == file.kind
                    && files::kind_for_extension(path) == Some(self.kind)
                    && file.file_token.bytes().all(|byte| byte.is_ascii_hexdigit())
                    && file.file_token.len() == 64
            })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftContent {
    pub document: DraftDocument,
    pub text: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    schema: u8,
    document: DraftDocument,
    version: String,
    saved_at_ms: u64,
    text_bytes: u64,
    text_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftEntry {
    id: String,
    version: Option<String>,
    saved_at_ms: Option<u64>,
    document: Option<DraftDocument>,
}

#[derive(Default)]
pub struct DraftStore(Mutex<DraftAccess>);

#[derive(Default)]
struct DraftAccess {
    initialized: bool,
    owners: HashMap<String, String>,
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn draft_error(message: &str) -> FileError {
    FileError::new(FileErrorCode::Unknown, message, true)
}

fn stale() -> FileError {
    draft_error(crate::locale::text("draftStale"))
}

fn limit() -> FileError {
    FileError::new(
        FileErrorCode::FileTooLarge,
        crate::locale::text("draftLimit"),
        true,
    )
}

fn corrupt() -> FileError {
    draft_error(crate::locale::text("draftCorrupt"))
}

fn local_io(err: &std::io::Error) -> FileError {
    io_error(crate::locale::text("draftLocal"), err)
}

fn draft_path(dir: &Path, id: &str) -> Result<PathBuf, FileError> {
    if !valid_id(id) {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("draftInvalidId"),
            false,
        ));
    }
    Ok(dir.join(format!("{id}{SUFFIX}")))
}

// The first line is bounded metadata. Listing never loads the document bodies.
fn read_header(path: &Path) -> Result<(Header, BufReader<File>), FileError> {
    let metadata = fs::symlink_metadata(path).map_err(|err| local_io(&err))?;
    if !metadata.is_file() {
        return Err(corrupt());
    }
    let mut reader = BufReader::new(File::open(path).map_err(|err| local_io(&err))?);
    let mut line = Vec::new();
    reader
        .by_ref()
        .take(MAX_HEADER_BYTES)
        .read_until(b'\n', &mut line)
        .map_err(|err| local_io(&err))?;
    if line.last() != Some(&b'\n') {
        return Err(corrupt());
    }
    let header: Header = serde_json::from_slice(&line).map_err(|_| corrupt())?;
    if header.schema != 1
        || !header.document.valid()
        || !valid_id(&header.version)
        || header.saved_at_ms > 8_640_000_000_000_000
        || header.text_bytes > MAX_TEXT_BYTES
        || line.len() as u64 + header.text_bytes != metadata.len()
    {
        return Err(corrupt());
    }
    Ok((header, reader))
}

fn read_payload(path: &Path, version: &str) -> Result<DraftContent, FileError> {
    let (header, reader) = read_header(path)?;
    if header.version != version {
        return Err(stale());
    }
    let mut text = String::new();
    reader
        .take(header.text_bytes + 1)
        .read_to_string(&mut text)
        .map_err(|_| corrupt())?;
    if text.len() as u64 != header.text_bytes
        || hex::encode(Sha256::digest(text.as_bytes())) != header.text_hash
    {
        return Err(corrupt());
    }
    Ok(DraftContent {
        document: header.document,
        text,
    })
}

fn draft_files(dir: &Path) -> Result<Vec<(String, PathBuf)>, FileError> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(local_io(&err)),
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| local_io(&err))?;
        if let Some(id) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_suffix(SUFFIX))
            && valid_id(id)
        {
            files.push((id.to_owned(), entry.path()));
        }
    }
    Ok(files)
}

fn private_directory(dir: &Path) -> Result<(), FileError> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .recursive(true)
        .create(dir)
        .map_err(|err| local_io(&err))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = fs::symlink_metadata(dir).map_err(|err| local_io(&err))?;
        if !metadata.is_dir() {
            return Err(corrupt());
        }
        let permissions = metadata.permissions();
        if permissions.mode() & 0o077 != 0 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                .map_err(|err| local_io(&err))?;
        }
    }
    Ok(())?;
    Ok(())
}

impl DraftAccess {
    fn list(&self, dir: &Path) -> Result<Vec<DraftEntry>, FileError> {
        let mut entries: Vec<_> = draft_files(dir)?
            .into_iter()
            .filter(|(id, _)| !self.owners.contains_key(id))
            .map(|(id, path)| {
                let header = read_header(&path).ok().map(|(header, _)| header);
                DraftEntry {
                    id,
                    version: header.as_ref().map(|h| h.version.clone()),
                    saved_at_ms: header.as_ref().map(|h| h.saved_at_ms),
                    document: header.map(|h| h.document),
                }
            })
            .collect();
        entries.sort_unstable_by(|a, b| b.saved_at_ms.cmp(&a.saved_at_ms).then(a.id.cmp(&b.id)));
        Ok(entries)
    }

    fn checkpoint(
        &mut self,
        dir: &Path,
        owner: &str,
        id: String,
        content: DraftContent,
    ) -> Result<u64, FileError> {
        let path = draft_path(dir, &id)?;
        let ours = self
            .owners
            .get(&id)
            .is_some_and(|existing| existing == owner);
        // Even an unclaimed draft can only enter another window via explicit recovery.
        if !ours && (self.owners.contains_key(&id) || fs::symlink_metadata(&path).is_ok()) {
            return Err(stale());
        }
        if !content.document.valid() {
            return Err(draft_error(crate::locale::text("draftInvalidDocument")));
        }
        let text_bytes = content.text.len() as u64;
        if text_bytes > MAX_TEXT_BYTES {
            return Err(limit());
        }
        let saved_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let header = Header {
            schema: 1,
            document: content.document,
            version: format!("{:032x}", rand::random::<u128>()),
            saved_at_ms,
            text_bytes,
            text_hash: hex::encode(Sha256::digest(content.text.as_bytes())),
        };
        let mut bytes = serde_json::to_vec(&header).map_err(|_| corrupt())?;
        bytes.push(b'\n');
        if bytes.len() as u64 > MAX_HEADER_BYTES {
            return Err(limit());
        }
        let existing = draft_files(dir)?;
        let mut others = existing.iter().filter(|(key, _)| key != &id);
        if others.clone().count() >= MAX_DRAFTS {
            return Err(limit());
        }
        let occupied = others.try_fold(0u64, |used, (_, path)| {
            fs::symlink_metadata(path)
                .map(|metadata| used.saturating_add(metadata.len()))
                .map_err(|err| local_io(&err))
        })?;
        if occupied.saturating_add(bytes.len() as u64 + text_bytes) > MAX_TOTAL_BYTES {
            return Err(limit());
        }
        private_directory(dir)?;
        bytes.extend_from_slice(content.text.as_bytes());
        files::atomic_write(
            &path,
            &bytes,
            if ours {
                AtomicWrite::Replace
            } else {
                AtomicWrite::CreateNew
            },
            || Ok(()),
        )?;
        self.owners.insert(id, owner.to_owned());
        Ok(saved_at_ms)
    }

    fn recover(
        &mut self,
        dir: &Path,
        owner: &str,
        id: String,
        version: &str,
    ) -> Result<DraftContent, FileError> {
        let path = draft_path(dir, &id)?;
        if self.owners.contains_key(&id) {
            return Err(stale());
        }
        let content = read_payload(&path, version)?;
        self.owners.insert(id, owner.to_owned());
        Ok(content)
    }

    fn available_path(
        &self,
        dir: &Path,
        id: &str,
        version: Option<&str>,
    ) -> Result<PathBuf, FileError> {
        let path = draft_path(dir, id)?;
        if self.owners.contains_key(id)
            || fs::symlink_metadata(&path).is_err()
            || read_header(&path).ok().map(|(h, _)| h.version).as_deref() != version
        {
            return Err(stale());
        }
        Ok(path)
    }

    #[cfg(test)]
    fn discard(&self, dir: &Path, id: &str, version: Option<&str>) -> Result<(), FileError> {
        remove(&self.available_path(dir, id, version)?)
    }

    fn clear(&mut self, dir: &Path, owner: &str, id: &str) -> Result<(), FileError> {
        let path = draft_path(dir, id)?;
        match self.owners.get(id) {
            Some(current) if current == owner => {
                remove(&path)?;
                self.owners.remove(id);
                Ok(())
            }
            None if fs::symlink_metadata(&path)
                .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound) =>
            {
                Ok(())
            }
            _ => Err(stale()),
        }
    }
}

fn remove(path: &Path) -> Result<(), FileError> {
    match fs::remove_file(path) {
        Ok(()) => {
            files::sync_parent(path);
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(local_io(&err)),
    }
}

async fn with_drafts<T: Send + 'static>(
    window: WebviewWindow,
    task: impl FnOnce(&AppState, &mut DraftAccess, &Path, &str) -> Result<T, FileError> + Send + 'static,
) -> Result<T, FileError> {
    let app: AppHandle = window.app_handle().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|_| draft_error(crate::locale::text("draftDirectoryUnavailable")))?
            .join("drafts");
        let state = app.state::<AppState>();
        let mut drafts = state.drafts.0.lock().expect("draft store poisoned");
        drafts
            .owners
            .retain(|_, label| app.get_webview_window(label).is_some());
        if app.get_webview_window(&label).is_none() {
            return Err(stale());
        }
        match fs::symlink_metadata(&dir) {
            Ok(metadata) if !metadata.is_dir() => return Err(corrupt()),
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(local_io(&err)),
        }
        if !drafts.initialized {
            // An interrupted atomic write may have left one staging file.
            if let Ok(entries) = fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    if entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name.starts_with(".mivark-tmp-"))
                    {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
            drafts.initialized = true;
        }
        task(&state, &mut drafts, &dir, &label)
    })
    .await
    .map_err(|err| draft_error(&err.to_string()))?
}

pub(crate) fn session_checkpoint_version(app: &AppHandle, id: &str) -> Option<String> {
    let dir = app.path().app_data_dir().ok()?.join("drafts");
    if !fs::symlink_metadata(&dir).ok()?.is_dir() {
        return None;
    }
    let path = draft_path(&dir, id).ok()?;
    read_header(&path).ok().map(|(header, _)| header.version)
}

#[tauri::command]
pub async fn draft_claim_session(
    window: WebviewWindow,
    id: String,
    version: Option<String>,
) -> Result<(), FileError> {
    with_drafts(window, move |_, access, dir, owner| {
        access.available_path(dir, &id, version.as_deref())?;
        access.owners.insert(id, owner.to_owned());
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn draft_list(window: WebviewWindow) -> Result<Vec<DraftEntry>, FileError> {
    with_drafts(window, |_, access, dir, _| access.list(dir)).await
}

#[tauri::command]
pub async fn draft_checkpoint(
    window: WebviewWindow,
    id: String,
    content: DraftContent,
) -> Result<u64, FileError> {
    with_drafts(window, move |state, access, dir, owner| {
        if let Some(file) = &content.document.file {
            let path = Path::new(&file.path);
            if !state.paths.has_exact(path)
                && !state
                    .paths
                    .ensure_authorized(path)
                    .is_ok_and(|canonical| canonical == path)
            {
                return Err(FileError::not_authorized(&file.path));
            }
        }
        access.checkpoint(dir, owner, id, content)
    })
    .await
}

#[tauri::command]
pub async fn draft_recover(
    window: WebviewWindow,
    id: String,
    version: String,
) -> Result<DraftContent, FileError> {
    with_drafts(window, move |state, access, dir, owner| {
        let content = access.recover(dir, owner, id, &version)?;
        // Choosing this entry authorizes its recorded file only. Never resolve
        // it to a new target or grant an entire directory during recovery.
        if let Some(file) = &content.document.file {
            state.paths.remember_file(Path::new(&file.path));
        }
        Ok(content)
    })
    .await
}

#[tauri::command]
pub async fn draft_discard(
    window: WebviewWindow,
    id: String,
    version: Option<String>,
) -> Result<(), FileError> {
    let app = window.app_handle().clone();
    with_drafts(window, move |state, access, dir, _| {
        let path = access.available_path(dir, &id, version.as_deref())?;
        crate::session::forget_tab(&app, state, &id)?;
        remove(&path)
    })
    .await
}

#[tauri::command]
pub async fn draft_clear(window: WebviewWindow, id: String) -> Result<(), FileError> {
    with_drafts(window, move |_, access, dir, owner| {
        access.clear(dir, owner, &id)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            Self(
                std::env::temp_dir().join(format!("mivark-drafts-{:032x}", rand::random::<u128>())),
            )
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn content(text: &str) -> DraftContent {
        DraftContent {
            document: DraftDocument {
                file: None,
                kind: FileKind::Markdown,
                eol: Eol::Crlf,
                has_bom: true,
                mixed_eol: false,
            },
            text: text.to_owned(),
        }
    }

    #[test]
    fn recovery_claims_only_one_window_and_rejects_stale_discard() {
        let dir = TestDirectory::new();
        let id = format!("{:032x}", 1);
        let mut first_run = DraftAccess::default();
        first_run
            .checkpoint(&dir.0, "main", id.clone(), content("first"))
            .unwrap();
        assert!(first_run.list(&dir.0).unwrap().is_empty());

        let mut restarted = DraftAccess::default();
        let version = restarted.list(&dir.0).unwrap()[0].version.clone().unwrap();
        let recovered = restarted
            .recover(&dir.0, "main", id.clone(), &version)
            .unwrap();
        assert_eq!(recovered.text, "first");
        assert!(recovered.document.has_bom);
        assert!(
            restarted
                .recover(&dir.0, "main-1", id.clone(), &version)
                .is_err()
        );
        assert!(restarted.clear(&dir.0, "main-1", &id).is_err());
        restarted
            .checkpoint(&dir.0, "main", id.clone(), content("second"))
            .unwrap();
        let mut restarted = DraftAccess::default();
        assert!(restarted.discard(&dir.0, &id, Some(&version)).is_err());
        let updated = restarted.list(&dir.0).unwrap().pop().unwrap();
        restarted
            .discard(&dir.0, &id, updated.version.as_deref())
            .unwrap();
        assert!(restarted.list(&dir.0).unwrap().is_empty());
    }

    #[test]
    fn corrupt_payload_keeps_other_drafts_and_can_be_discarded() {
        let dir = TestDirectory::new();
        let id = format!("{:032x}", 1);
        let good_id = format!("{:032x}", 2);
        let mut access = DraftAccess::default();
        access
            .checkpoint(&dir.0, "main", id.clone(), content("corrupt me"))
            .unwrap();
        access
            .checkpoint(&dir.0, "main", good_id, content("keep me"))
            .unwrap();
        let path = draft_path(&dir.0, &id).unwrap();
        let mut bytes = fs::read(&path).unwrap();
        *bytes.last_mut().unwrap() = b'!';
        fs::write(&path, bytes).unwrap();

        let mut access = DraftAccess::default();
        let list = access.list(&dir.0).unwrap();
        let bad = list.iter().find(|entry| entry.id == id).unwrap();
        let version = bad.version.as_deref().unwrap();
        assert_eq!(
            access
                .recover(&dir.0, "main", id.clone(), version)
                .err()
                .unwrap()
                .message,
            corrupt().message
        );
        access.discard(&dir.0, &id, Some(version)).unwrap();
        assert_eq!(access.list(&dir.0).unwrap().len(), 1);
        assert!(draft_path(&dir.0, "../outside").is_err());
    }

    #[test]
    fn exceeding_limits_keeps_the_previous_checkpoint() {
        let dir = TestDirectory::new();
        let mut access = DraftAccess::default();
        for index in 0..MAX_DRAFTS {
            access
                .checkpoint(&dir.0, "main", format!("{index:032x}"), content("retained"))
                .unwrap();
        }
        let id = format!("{:032x}", 0);
        assert_eq!(
            access
                .checkpoint(
                    &dir.0,
                    "main",
                    format!("{MAX_DRAFTS:032x}"),
                    content("extra")
                )
                .unwrap_err()
                .code,
            FileErrorCode::FileTooLarge,
        );
        let oversized = DraftContent {
            text: "x".repeat(MAX_TEXT_BYTES as usize + 1),
            ..content("")
        };
        assert_eq!(
            access
                .checkpoint(&dir.0, "main", id.clone(), oversized)
                .unwrap_err()
                .code,
            FileErrorCode::FileTooLarge,
        );
        let mut restarted = DraftAccess::default();
        let list = restarted.list(&dir.0).unwrap();
        assert_eq!(list.len(), MAX_DRAFTS);
        let version = list
            .iter()
            .find(|entry| entry.id == id)
            .unwrap()
            .version
            .as_deref()
            .unwrap();
        assert_eq!(
            restarted.recover(&dir.0, "main", id, version).unwrap().text,
            "retained"
        );
    }
}
