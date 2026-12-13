use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use sha2::{Digest, Sha256};

use crate::error::{FileError, FileErrorCode, io_error};
use crate::types::{Eol, FileIdentity, FileKind};

/// Inline text thresholds from 01-PRODUCT-SPEC.md §6. Larger files are opened
/// paged (text omitted; the UI drives `read_file_page`).
pub const MARKDOWN_INLINE_MAX: u64 = 5 * 1024 * 1024;
pub const TEXT_INLINE_MAX: u64 = 8 * 1024 * 1024;
pub const JSON_INLINE_MAX: u64 = 32 * 1024 * 1024;
pub const IMAGE_INLINE_MAX: u64 = 50 * 1024 * 1024;
pub const PDF_PREVIEW_MAX: u64 = 128 * 1024 * 1024;
/// Hard cap for a single `read_file_page` call (04-INTERFACES §2).
pub const PAGE_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Prefix sample size used to sniff whether an unknown/extensionless file is UTF-8 text.
pub const TEXT_SNIFF_BYTES: u64 = 8 * 1024;

pub const MARKDOWN_EXTS: &[&str] = &["md", "markdown", "mdown"];
pub const JSON_EXTS: &[&str] = &["json"];
pub const PDF_EXTS: &[&str] = &["pdf"];
pub const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"];

pub fn is_always_hidden_name(name: &std::ffi::OsStr) -> bool {
    name == ".DS_Store"
}

#[derive(serde::Deserialize)]
#[serde(default)]
#[derive(Default)]
struct TextFileType {
    extensions: Vec<String>,
    names: Vec<String>,
    prefixes: Vec<String>,
    suffixes: Vec<String>,
}

static TEXT_TYPES: LazyLock<Vec<TextFileType>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/shared/textFileTypes.json"))
        .expect("invalid built-in text file types")
});

pub fn kind_for_path(path: &Path) -> Option<FileKind> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some(ext) if MARKDOWN_EXTS.contains(&ext) => return Some(FileKind::Markdown),
        Some(ext) if JSON_EXTS.contains(&ext) => return Some(FileKind::Json),
        Some(ext) if IMAGE_EXTS.contains(&ext) => return Some(FileKind::Image),
        Some(ext) if PDF_EXTS.contains(&ext) => return Some(FileKind::Pdf),
        _ => {}
    }
    TEXT_TYPES
        .iter()
        .any(|entry| {
            entry.names.contains(&name)
                || ext
                    .as_ref()
                    .is_some_and(|ext| entry.extensions.contains(ext))
                || entry.prefixes.iter().any(|prefix| name.starts_with(prefix))
                || entry.suffixes.iter().any(|suffix| name.ends_with(suffix))
        })
        .then_some(FileKind::Text)
}

/// Judge whether a byte sample looks like UTF-8 text without NUL bytes.
/// When `complete` is false, a trailing incomplete multi-byte UTF-8 sequence
/// split at the sample boundary is accepted.
pub fn is_utf8_text_sample(bytes: &[u8], complete: bool) -> bool {
    if bytes.is_empty() {
        return true;
    }
    if bytes.len() >= 2 && (bytes[..2] == [0xff, 0xfe] || bytes[..2] == [0xfe, 0xff]) {
        return false;
    }
    let body = bytes.strip_prefix(&[0xef, 0xbb, 0xbf][..]).unwrap_or(bytes);
    if body.contains(&0) {
        return false;
    }
    match std::str::from_utf8(body) {
        Ok(_) => true,
        Err(err) => !complete && err.error_len().is_none(),
    }
}

/// Sniff a file's leading bytes to check whether an unknown/extensionless file
/// can be opened as UTF-8 text.
pub fn sniff_text_file(path: &Path) -> Result<bool, FileError> {
    let head = read_head(path, TEXT_SNIFF_BYTES + 1)?;
    let limit = TEXT_SNIFF_BYTES as usize;
    let complete = head.len() <= limit;
    let sample = if complete { &head } else { &head[..limit] };
    Ok(is_utf8_text_sample(sample, complete))
}

/// Resolve a file's kind by extension/name first, falling back to UTF-8 text
/// sniffing for extensionless or unknown-extension files.
pub fn resolve_open_kind(path: &Path) -> Result<Option<FileKind>, FileError> {
    if let Some(kind) = kind_for_path(path) {
        return Ok(Some(kind));
    }
    Ok(sniff_text_file(path)?.then_some(FileKind::Text))
}

/// Content-sniff image families by magic bytes. The extension is only a hint;
/// the payload must agree (05-QUALITY §6, fake-extension fixtures).
pub fn sniff_image_kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[..3] == [0xff, 0xd8, 0xff] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 2 && bytes[..2] == [0x42, 0x4d] {
        return Some("image/bmp");
    }
    if bytes.starts_with(b"<?xml") || bytes.starts_with(b"<svg") || bytes.starts_with(b"<!--") {
        return Some("image/svg+xml");
    }
    None
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Token for a not-yet-existing file; cannot collide with sha256 hex output.
pub const MISSING_FILE_TOKEN: &str = "missing";

#[cfg(unix)]
fn file_key(_path: &Path, meta: &fs::Metadata) -> Option<String> {
    use std::os::unix::fs::MetadataExt;

    let created = meta.created().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(format!(
        "{}:{}:{}",
        meta.dev(),
        meta.ino(),
        created.as_nanos()
    ))
}

#[cfg(windows)]
fn file_key(path: &Path, _meta: &fs::Metadata) -> Option<String> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FILE_ID_INFO, FILE_READ_ATTRIBUTES, FileIdInfo, GetFileInformationByHandleEx,
    };

    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES.0)
        .open(path)
        .ok()?;
    let mut info = FILE_ID_INFO::default();
    // The handle stays open and the buffer has the layout required by FileIdInfo.
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()),
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    }
    .ok()?;
    let created = file.metadata().ok()?.creation_time();
    Some(format!(
        "{}:{}:{created}",
        info.VolumeSerialNumber,
        hex::encode(info.FileId.Identifier)
    ))
}

pub fn file_identity(
    path: &Path,
    kind: FileKind,
    token: String,
) -> Result<FileIdentity, FileError> {
    let meta = std::fs::metadata(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    let modified_at_ms = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(FileIdentity {
        path: path.to_string_lossy().into_owned(),
        display_name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned()),
        kind,
        file_token: token,
        file_key: file_key(path, &meta),
        size_bytes: meta.len(),
        modified_at_ms,
    })
}

const CONTENT_HASH_LIMIT: u64 = 8 * 1024 * 1024;

fn content_hash_limit(path: &Path) -> u64 {
    // Conflict review must bind every editable JSON snapshot to its bytes.
    // JSON has a higher inline limit than the default for other file types.
    if kind_for_path(path) == Some(FileKind::Json) {
        JSON_INLINE_MAX
    } else {
        CONTENT_HASH_LIMIT
    }
}

/// Token of the current on-disk content, or MISSING_FILE_TOKEN. Large paged
/// files use a lightweight size+mtime identity so the watcher and page reads
/// need not hash the entire file (R08).
pub fn current_token(path: &Path) -> Result<String, FileError> {
    let meta = match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(MISSING_FILE_TOKEN.to_string());
        }
        Err(e) => return Err(io_error(&path.to_string_lossy(), &e)),
        Ok(m) => m,
    };
    if meta.len() > content_hash_limit(path) {
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        return Ok(format!("lite:{}:{}", meta.len(), mtime_ms));
    }
    let bytes = std::fs::read(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    Ok(sha256_hex(&bytes))
}

/// Match `current_token` using bytes already held by the caller when the
/// file is small enough to hash. This also binds editable reads to the bytes
/// they decoded, even if the on-disk version changes before they return.
pub fn token_for_written(path: &Path, bytes: &[u8]) -> Result<String, FileError> {
    if bytes.len() as u64 <= content_hash_limit(path) {
        return Ok(sha256_hex(bytes));
    }
    current_token(path)
}

/// How many bytes of `buf` form text that ends on a UTF-8 character boundary:
/// a multi-byte char that CONTINUES in the next page is deferred (trimmed),
/// while a complete trailing char is kept (R12 — the old trim dropped it and
/// could stall `next_byte_offset`). Leading continuation bytes (offset landed
/// mid-char) are skipped so every non-EOF page makes progress. Invalid lead
/// bytes (0x80..=0xC1, 0xF5..=0xFF) are dropped rather than replaced.
pub fn utf8_page_prefix(buf: &[u8]) -> usize {
    let filled = buf.len();
    let mut start = 0;
    while start < filled && (buf[start] & 0xc0) == 0x80 {
        start += 1;
    }
    let body = &buf[start..];
    let body_len = body.len();
    let mut i = body_len;
    while i > 0 && (body[i - 1] & 0xc0) == 0x80 {
        i -= 1;
    }
    if i == 0 {
        // The whole body is one truncated char: defer it all.
        return start;
    }
    let lead = body[i - 1];
    let expected = match lead {
        0x00..=0x7F => 0,
        0xC2..=0xDF => 1,
        0xE0..=0xEF => 2,
        0xF0..=0xF4 => 3,
        _ => return start + i - 1, // invalid lead byte: drop it
    };
    if expected == 0 {
        if body_len > i {
            // Trailing continuation bytes with no lead byte (orphan tail).
            return start + i;
        }
        start + body_len // ends exactly on a boundary
    } else if body_len - i >= expected {
        start + body_len // complete trailing char: keep it (R12)
    } else {
        start + i - 1 // char splits across pages: defer to the next page
    }
}

#[derive(Debug)]
pub struct DecodedText {
    pub text: String,
    pub eol: Eol,
    pub has_bom: bool,
    pub mixed_eol: bool,
}

/// Decode file bytes as UTF-8, stripping a UTF-8 BOM when present.
/// Any other BOM (UTF-16/32) or invalid UTF-8 is a hard error — we never
/// silently transcode user files (01-PRODUCT-SPEC.md §5).
pub fn decode_text(bytes: &[u8]) -> Result<DecodedText, FileError> {
    if bytes.len() >= 2 && bytes[..2] == [0xff, 0xfe] {
        return Err(FileError::new(
            FileErrorCode::InvalidUtf8,
            crate::locale::detail("unsupportedUtf16", "LE"),
            false,
        ));
    }
    if bytes.len() >= 2 && bytes[..2] == [0xfe, 0xff] {
        return Err(FileError::new(
            FileErrorCode::InvalidUtf8,
            crate::locale::detail("unsupportedUtf16", "BE"),
            false,
        ));
    }
    let (has_bom, body) = match bytes.strip_prefix(&[0xef, 0xbb, 0xbf][..]) {
        Some(rest) => (true, rest),
        None => (false, bytes),
    };
    let text = String::from_utf8(body.to_vec()).map_err(|e| {
        FileError::new(
            FileErrorCode::InvalidUtf8,
            crate::locale::detail("invalidUtf8At", e.utf8_error().valid_up_to()),
            false,
        )
    })?;
    let has_crlf = text.contains("\r\n");
    let has_bare_lf = text.replace("\r\n", "").contains('\n');
    let has_bare_cr = text.replace("\r\n", "").contains('\r');
    let eol = if has_crlf { Eol::Crlf } else { Eol::Lf };
    let mixed_eol = (has_crlf && has_bare_lf) || has_bare_cr;
    Ok(DecodedText {
        text,
        eol,
        has_bom,
        mixed_eol,
    })
}

/// Encode canonical LF text back to the file's EOL/BOM style.
pub fn encode_text(text: &str, eol: Eol, has_bom: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() + 4);
    if has_bom {
        out.extend_from_slice(&[0xef, 0xbb, 0xbf]);
    }
    match eol {
        Eol::Lf => out.extend_from_slice(text.as_bytes()),
        Eol::Crlf => {
            // Text is canonical LF internally.
            let mut first = true;
            for segment in text.split('\n') {
                if !first {
                    out.extend_from_slice(b"\r\n");
                }
                out.extend_from_slice(segment.trim_end_matches('\r').as_bytes());
                first = false;
            }
        }
    }
    out
}

/// Read the first bytes of a file for sniffing.
pub fn read_head(path: &Path, n: u64) -> Result<Vec<u8>, FileError> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    let limit = n.min(PAGE_MAX_BYTES);
    let mut buf = vec![0u8; limit as usize];
    let mut read_total = 0usize;
    while read_total < buf.len() {
        let n = f
            .read(&mut buf[read_total..])
            .map_err(|e| io_error(&path.to_string_lossy(), &e))?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    let _ = f.seek(SeekFrom::Start(0));
    Ok(buf)
}

#[cfg(target_os = "macos")]
pub(crate) fn rename_exclusive(source: &Path, destination: &Path) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let source = CString::new(source.as_os_str().as_bytes())?;
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    // RENAME_EXCL prevents replacing a file created after the name check.
    if unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn rename_exclusive(source: &Path, destination: &Path) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let source = CString::new(source.as_os_str().as_bytes())?;
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    if unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            destination.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    } == 0
    {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
pub(crate) fn rename_exclusive(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileW(source: *const u16, destination: *const u16) -> i32;
    }
    let source: Vec<_> = source.as_os_str().encode_wide().chain([0]).collect();
    let destination: Vec<_> = destination.as_os_str().encode_wide().chain([0]).collect();
    if unsafe { MoveFileW(source.as_ptr(), destination.as_ptr()) } != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Bind overwrite consent to the destination path and its exact bytes.
/// Stream the file so even large destinations use bounded memory.
pub fn overwrite_token(path: &Path) -> Result<Option<String>, FileError> {
    let missing = |err: &io::Error| err.kind() == io::ErrorKind::NotFound;
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() => return Ok(None),
        Err(err) if missing(&err) => return Ok(None),
        Err(err) => return Err(io_error(&path.to_string_lossy(), &err)),
        Ok(_) => {}
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // The leaf may change after symlink_metadata.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(err) if missing(&err) => return Ok(None),
        #[cfg(unix)]
        Err(err) if err.raw_os_error() == Some(libc::ELOOP) => return Ok(None),
        Err(err) => return Err(io_error(&path.to_string_lossy(), &err)),
    };
    let meta = file
        .metadata()
        .map_err(|err| io_error(&path.to_string_lossy(), &err))?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Ok(None);
    }
    let mut hasher = Sha256::new();
    let path_bytes = path.as_os_str().as_encoded_bytes();
    hasher.update((path_bytes.len() as u64).to_be_bytes());
    hasher.update(path_bytes);
    let mut buffer = [0; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| io_error(&path.to_string_lossy(), &err))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    // A rename during the scan can leave the open handle reading an older
    // file, so check the path again before accepting the observed bytes.
    let latest = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if missing(&err) => return Ok(None),
        Err(err) => return Err(io_error(&path.to_string_lossy(), &err)),
    };
    Ok(same_overwrite_target(&meta, &latest).then(|| hex::encode(hasher.finalize())))
}

fn same_overwrite_target(before: &fs::Metadata, latest: &fs::Metadata) -> bool {
    if !latest.is_file()
        || before.len() != latest.len()
        || before.modified().ok() != latest.modified().ok()
    {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        before.dev() == latest.dev()
            && before.ino() == latest.ino()
            && before.ctime() == latest.ctime()
            && before.ctime_nsec() == latest.ctime_nsec()
    }
    #[cfg(windows)]
    {
        before.created().ok() == latest.created().ok()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AtomicWrite {
    CreateNew,
    Replace,
}

/// Stage and sync bytes in the destination directory before making them
/// visible atomically. CreateNew cannot replace an existing directory entry.
/// Replace runs a final version check immediately before rename. The check
/// and rename are separate system calls, so this is not a cross-process CAS.
pub fn atomic_write(
    path: &Path,
    bytes: &[u8],
    mode: AtomicWrite,
    before_commit: impl FnOnce() -> Result<(), FileError>,
) -> Result<(), FileError> {
    let dir = path.parent().ok_or_else(|| {
        FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("targetParentMissing"),
            false,
        )
    })?;
    if path.file_name().is_none() {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("targetNameMissing"),
            false,
        ));
    }
    let temp = dir.join(format!(".mivark-tmp-{:016x}", rand::random::<u64>()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|err| io_error(&temp.to_string_lossy(), &err))?;
    file.write_all(bytes)
        .map_err(|err| io_error(&temp.to_string_lossy(), &err))?;
    file.sync_all()
        .map_err(|err| io_error(&temp.to_string_lossy(), &err))?;
    // Close the handle before moving or deleting the temp file on Windows.
    drop(file);

    commit_temp_file(&temp, path, mode, before_commit)
}

/// Makes an already fully written and synced file in the destination
/// directory visible atomically. `temp` is removed when the commit does not
/// happen. CreateNew cannot replace an existing directory entry. Replace
/// copies the permissions of the file it replaces, runs a final version check
/// immediately before rename, and then renames. The check and rename are
/// separate system calls, so this is not a cross-process CAS.
pub fn commit_temp_file(
    temp: &Path,
    path: &Path,
    mode: AtomicWrite,
    before_commit: impl FnOnce() -> Result<(), FileError>,
) -> Result<(), FileError> {
    let permissions = match mode {
        AtomicWrite::CreateNew => None,
        #[cfg(unix)]
        AtomicWrite::Replace => fs::symlink_metadata(path)
            .ok()
            .filter(|meta| meta.is_file())
            .map(|meta| meta.permissions()),
        #[cfg(not(unix))]
        AtomicWrite::Replace => None,
    };
    if let Some(permissions) = permissions
        && let Ok(file) = OpenOptions::new().append(true).open(temp)
    {
        let _ = file.set_permissions(permissions);
    }

    let committed = before_commit().and_then(|()| {
        match mode {
            AtomicWrite::CreateNew => rename_exclusive(temp, path),
            AtomicWrite::Replace => fs::rename(temp, path),
        }
        .map_err(|err| {
            if mode == AtomicWrite::CreateNew && err.kind() == io::ErrorKind::AlreadyExists {
                FileError::new(
                    FileErrorCode::PathExists,
                    crate::locale::text("overwriteConfirmationRequired"),
                    true,
                )
            } else {
                io_error(&path.to_string_lossy(), &err)
            }
        })
    });
    if let Err(err) = committed {
        let _ = fs::remove_file(temp);
        return Err(err);
    }

    sync_parent(path);
    Ok(())
}

/// Best-effort directory fsync after atomically replacing or deleting an entry.
pub(crate) fn sync_parent(_path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = _path.parent().and_then(|dir| fs::File::open(dir).ok()) {
        let _ = dir.sync_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mivark_files_{name}_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn file_key_survives_a_move_and_distinguishes_a_copy() {
        let dir = tmpdir("file-key");
        let source = dir.join("old.md");
        let destination = dir.join("moved.md");
        let copy = dir.join("copy.md");
        fs::write(&source, b"same bytes").unwrap();
        let key = |path: &Path| {
            file_identity(path, FileKind::Markdown, current_token(path).unwrap())
                .unwrap()
                .file_key
                .unwrap()
        };
        let original = key(&source);
        fs::rename(&source, &destination).unwrap();
        fs::copy(&destination, &copy).unwrap();
        assert_eq!(key(&destination), original);
        assert_ne!(key(&copy), original);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn kind_detection_by_file_name_and_extension() {
        assert_eq!(kind_for_path(Path::new("a/b.MD")), Some(FileKind::Markdown));
        assert_eq!(kind_for_path(Path::new("x.json")), Some(FileKind::Json));
        assert_eq!(kind_for_path(Path::new("x.PNG")), Some(FileKind::Image));
        assert_eq!(kind_for_path(Path::new("x.exe")), None);
        for name in [
            ".env.production.local",
            ".editorconfig",
            "config.yaml",
            "build.log",
            "Dockerfile.release",
            "README",
            "CMakeLists.TXT",
            "Program.cs",
            "hello.PY",
        ] {
            assert_eq!(
                kind_for_path(Path::new(name)),
                Some(FileKind::Text),
                "{name}"
            );
        }
        assert_eq!(kind_for_path(Path::new(".unknown")), None);
    }

    #[test]
    fn image_sniffing_detects_real_content() {
        let png = [0x89u8, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
        assert_eq!(sniff_image_kind(&png), Some("image/png"));
        assert_eq!(sniff_image_kind(b"GIF89a---"), Some("image/gif"));
        assert_eq!(sniff_image_kind(b"RIFF1234WEBPVP8"), Some("image/webp"));
        assert_eq!(sniff_image_kind(b"<svg xmlns='..."), Some("image/svg+xml"));
        assert_eq!(sniff_image_kind(b"hello world, not an image"), None);
    }

    #[test]
    fn decode_rejects_invalid_utf8_and_utf16() {
        let err = decode_text(&[0x68, 0xff, 0x65]).unwrap_err();
        assert_eq!(err.code, FileErrorCode::InvalidUtf8);
        let err16 = decode_text(&[0xff, 0xfe, 0x68, 0x00]).unwrap_err();
        assert_eq!(err16.code, FileErrorCode::InvalidUtf8);
    }

    #[test]
    fn decode_strips_bom_and_detects_eol() {
        let d = decode_text("﻿line1\r\nline2\r\n".as_bytes()).unwrap();
        assert!(d.has_bom);
        assert_eq!(d.eol, Eol::Crlf);
        assert_eq!(d.text, "line1\r\nline2\r\n");

        let d2 = decode_text(b"a\nb\r\nc").unwrap();
        assert!(!d2.has_bom);
        assert!(d2.mixed_eol);

        let d3 = decode_text(b"a\rbb\rc").unwrap();
        assert!(d3.mixed_eol); // bare CR
    }

    #[test]
    fn encode_roundtrip_lf_crlf_bom() {
        let text = "a\nb\nc";
        assert_eq!(encode_text(text, Eol::Lf, false), b"a\nb\nc");
        assert_eq!(encode_text(text, Eol::Crlf, false), b"a\r\nb\r\nc");
        let with_bom = encode_text("x", Eol::Lf, true);
        assert_eq!(&with_bom[..3], &[0xef, 0xbb, 0xbf]);
        // round-trip: decode preserves the file's EOLs (the UI layer normalizes
        // to LF and re-encodes on save — 04-INTERFACES "文本版本规则").
        let d = decode_text(&encode_text(text, Eol::Crlf, true)).unwrap();
        assert_eq!(d.text, "a\r\nb\r\nc");
        assert!(d.has_bom);
        assert_eq!(d.eol, Eol::Crlf);
    }

    #[test]
    fn atomic_write_replaces_and_preserves() {
        let dir = tmpdir("atomic");
        let target = dir.join("note.md");
        std::fs::write(&target, b"old-bytes").unwrap();
        let before = std::fs::read(&target).unwrap();

        atomic_write(&target, b"new-bytes!", AtomicWrite::Replace, || Ok(())).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new-bytes!");
        // No temp residue left behind.
        let residue: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("mivark-tmp"))
            .collect();
        assert!(residue.is_empty());
        assert_ne!(before, b"new-bytes!".to_vec());
    }

    #[test]
    fn atomic_create_keeps_a_target_created_after_the_temp_is_synced() {
        let dir = tmpdir("atomic_create_race");
        let target = dir.join("新文件.md");
        let error = atomic_write(&target, b"local draft", AtomicWrite::CreateNew, || {
            assert!(!target.exists());
            let staged = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
            assert_eq!(fs::read(staged).unwrap(), b"local draft");
            fs::write(&target, b"external writer").unwrap();
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error.code, FileErrorCode::PathExists);
        assert_eq!(fs::read(&target).unwrap(), b"external writer");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn atomic_replace_cleans_up_if_the_rename_fails() {
        let dir = tmpdir("atomic_replace_rename_failure");
        let target = dir.join("target.md");
        fs::create_dir(&target).unwrap();
        assert!(atomic_write(&target, b"draft", AtomicWrite::Replace, || Ok(())).is_err());
        assert!(target.is_dir());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn commit_temp_file_replaces_the_target_and_leaves_no_temp_behind() {
        let dir = tmpdir("commit_temp_replace");
        let target = dir.join("note.md");
        fs::write(&target, b"old-bytes").unwrap();
        let temp = dir.join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&temp, b"new-bytes").unwrap();

        commit_temp_file(&temp, &target, AtomicWrite::Replace, || Ok(())).unwrap();

        assert_eq!(fs::read(&target).unwrap(), b"new-bytes");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn commit_temp_file_removes_the_temp_when_the_check_fails() {
        let dir = tmpdir("commit_temp_check");
        let target = dir.join("note.md");
        fs::write(&target, b"user just saved").unwrap();
        let temp = dir.join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&temp, b"downloaded").unwrap();
        let declined = FileError::new(FileErrorCode::ExternalModification, "declined", true);

        let error =
            commit_temp_file(&temp, &target, AtomicWrite::Replace, || Err(declined)).unwrap_err();

        assert_eq!(error.code, FileErrorCode::ExternalModification);
        assert_eq!(fs::read(&target).unwrap(), b"user just saved");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn commit_temp_file_cannot_replace_an_entry_created_in_the_meantime() {
        let dir = tmpdir("commit_temp_create");
        let target = dir.join("新文件.md");
        let temp = dir.join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&temp, b"downloaded").unwrap();

        let error = commit_temp_file(&temp, &target, AtomicWrite::CreateNew, || {
            fs::write(&target, b"external writer").unwrap();
            Ok(())
        })
        .unwrap_err();

        assert_eq!(error.code, FileErrorCode::PathExists);
        assert_eq!(fs::read(&target).unwrap(), b"external writer");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn commit_temp_file_keeps_the_permissions_of_the_replaced_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmpdir("commit_temp_permissions");
        let target = dir.join("note.md");
        fs::write(&target, b"old").unwrap();
        let original = fs::metadata(&target).unwrap().permissions();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        let temp = dir.join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&temp, b"new").unwrap();

        commit_temp_file(&temp, &target, AtomicWrite::Replace, || Ok(())).unwrap();

        let mode = fs::metadata(&target).unwrap().permissions().mode();
        let _ = fs::set_permissions(&target, original);
        assert_eq!(mode & 0o777, 0o600);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn atomic_writes_fail_in_read_only_directory_without_touching_the_target() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmpdir("atomic_read_only");
        let target = dir.join("note.md");
        let new_path = dir.join("new.md");
        fs::write(&target, b"precious").unwrap();
        let original_permissions = fs::metadata(&dir).unwrap().permissions();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        let replace_error = atomic_write(&target, b"draft", AtomicWrite::Replace, || Ok(()));
        let create_error = atomic_write(&new_path, b"draft", AtomicWrite::CreateNew, || Ok(()));
        fs::set_permissions(&dir, original_permissions).unwrap();

        assert_eq!(
            replace_error.unwrap_err().code,
            FileErrorCode::PermissionDenied
        );
        assert_eq!(
            create_error.unwrap_err().code,
            FileErrorCode::PermissionDenied
        );
        assert_eq!(fs::read(&target).unwrap(), b"precious");
        assert!(!new_path.exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn token_changes_when_content_changes() {
        let dir = tmpdir("token");
        let f = dir.join("t.md");
        assert_eq!(current_token(&f).unwrap(), MISSING_FILE_TOKEN);
        std::fs::write(&f, b"v1").unwrap();
        let t1 = current_token(&f).unwrap();
        std::fs::write(&f, b"v2").unwrap();
        let t2 = current_token(&f).unwrap();
        assert_ne!(t1, t2);
    }

    #[test]
    fn token_stays_exact_for_large_files_across_accesses() {
        let dir = tmpdir("token_lite");
        let f = dir.join("big.bin");
        let big = vec![b'a'; (CONTENT_HASH_LIMIT + 1) as usize];
        std::fs::write(&f, &big).unwrap();
        let t1 = current_token(&f).unwrap();
        let t2 = current_token(&f).unwrap();
        assert!(t1.starts_with("lite:"), "large file uses lite token: {t1}");
        assert_eq!(t1, t2, "lite token must be stable across reads");
        // Shrinking below the limit switches back to exact content hashing.
        std::fs::write(&f, b"small").unwrap();
        let small = current_token(&f).unwrap();
        assert_eq!(small.len(), 64, "small files hash to hex sha256: {small}");
        assert_eq!(small, sha256_hex(b"small"));
    }

    #[test]
    fn token_for_written_matches_current_token_at_the_boundary() {
        // RR06: whatever the save path returns must equal what the NEXT
        // current_token call produces, or the second save always conflicts.
        let dir = tmpdir("token_written");
        for (name, payload) in [
            ("under", vec![b'x'; (CONTENT_HASH_LIMIT - 1) as usize]),
            ("exact", vec![b'x'; CONTENT_HASH_LIMIT as usize]),
            ("over", vec![b'x'; (CONTENT_HASH_LIMIT + 1) as usize]),
        ] {
            let f = dir.join(format!("{name}.md"));
            atomic_write(&f, &payload, AtomicWrite::Replace, || Ok(())).unwrap();
            let written = token_for_written(&f, &payload).unwrap();
            let reread = current_token(&f).unwrap();
            assert_eq!(
                written, reread,
                "{name}: save token must match re-read token"
            );
            if payload.len() as u64 <= CONTENT_HASH_LIMIT {
                assert_eq!(written.len(), 64, "{name}: small writes hash to sha256");
            } else {
                assert!(
                    written.starts_with("lite:"),
                    "{name}: big writes use lite token"
                );
            }
        }
    }

    #[test]
    fn editable_json_above_the_default_limit_uses_a_byte_exact_token() {
        let dir = tmpdir("json_inline_token");
        let path = dir.join("large.json");
        let mut bytes = vec![b' '; (CONTENT_HASH_LIMIT + 1) as usize];
        let len = bytes.len();
        bytes[len - 1] = b'1';
        std::fs::write(&path, &bytes).unwrap();
        let reviewed = token_for_written(&path, &bytes).unwrap();
        assert_eq!(reviewed, sha256_hex(&bytes));
        assert_eq!(current_token(&path).unwrap(), reviewed);
        bytes[len - 1] = b'2';
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(current_token(&path).unwrap(), sha256_hex(&bytes));
        assert_ne!(current_token(&path).unwrap(), reviewed);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn utf8_page_prefix_keeps_complete_trailing_char() {
        // "abc" + complete U+4E2D (E4 B8 AD): everything is usable text.
        assert_eq!(utf8_page_prefix(b"abc\xe4\xb8\xad"), 6);
        // ASCII only.
        assert_eq!(utf8_page_prefix(b"abc"), 3);
        // Empty page.
        assert_eq!(utf8_page_prefix(b""), 0);
    }

    #[test]
    fn utf8_page_prefix_defers_split_char() {
        // "abc" + lead + first continuation of a 3-byte char: defer the char.
        assert_eq!(utf8_page_prefix(b"abc\xe4\xb8"), 3);
        // Lead byte alone at the end.
        assert_eq!(utf8_page_prefix(b"abc\xe4"), 3);
    }

    #[test]
    fn utf8_page_prefix_drops_invalid_lead_and_resyncs() {
        // 0xF5 is never a valid lead byte: dropped, prefix keeps "ab".
        assert_eq!(utf8_page_prefix(b"ab\xf5"), 2);
        // Page starting mid-char (continuation bytes first) resyncs past them.
        assert_eq!(utf8_page_prefix(b"\xb8\xad\x61"), 3);
        // A page that is ONLY continuation bytes makes progress (skip all).
        assert_eq!(utf8_page_prefix(b"\xb8\xad"), 2);
        // Lone continuation at the very end of an otherwise-good page.
        assert_eq!(utf8_page_prefix(b"ab\xb8"), 2);
    }

    #[test]
    fn text_sniffing_accepts_extensionless_utf8_and_rejects_binary() {
        assert!(is_utf8_text_sample(b"", true));
        assert!(is_utf8_text_sample("hello 世界\n".as_bytes(), true));
        assert!(is_utf8_text_sample(b"\xef\xbb\xbfhello\r\n", true));
        // Incomplete trailing multi-byte UTF-8 char is allowed only for partial prefix samples.
        assert!(is_utf8_text_sample(b"abc\xe4\xb8", false));
        assert!(!is_utf8_text_sample(b"abc\xe4\xb8", true));
        // Invalid byte in the middle, NUL, and UTF-16 BOM are rejected.
        assert!(!is_utf8_text_sample(b"ab\xffcd", false));
        assert!(!is_utf8_text_sample(b"hello\0world", true));
        assert!(!is_utf8_text_sample(b"\xff\xfeh\x00", true));
        assert!(!is_utf8_text_sample(b"\xfe\xff\x00h", true));

        let dir = tmpdir("sniff_text");
        let extensionless = dir.join("notes");
        let empty = dir.join("empty_file");
        let custom_ext = dir.join("config.custom");
        let binary = dir.join("binary_tool");
        let split_utf8 = dir.join("long_cjk");
        std::fs::write(&extensionless, "plain UTF-8 text\n").unwrap();
        std::fs::write(&empty, b"").unwrap();
        std::fs::write(&custom_ext, "key=value\n").unwrap();
        std::fs::write(&binary, b"\x7fELF\x02\x01\x01\x00\x00").unwrap();
        // Put a 3-byte CJK character straddling the TEXT_SNIFF_BYTES boundary.
        let mut long_bytes = vec![b'a'; TEXT_SNIFF_BYTES as usize - 1];
        long_bytes.extend_from_slice("中end".as_bytes());
        std::fs::write(&split_utf8, &long_bytes).unwrap();

        assert_eq!(
            resolve_open_kind(&extensionless).unwrap(),
            Some(FileKind::Text)
        );
        assert_eq!(resolve_open_kind(&empty).unwrap(), Some(FileKind::Text));
        assert_eq!(
            resolve_open_kind(&custom_ext).unwrap(),
            Some(FileKind::Text)
        );
        assert_eq!(resolve_open_kind(&binary).unwrap(), None);
        assert_eq!(
            resolve_open_kind(&split_utf8).unwrap(),
            Some(FileKind::Text)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
