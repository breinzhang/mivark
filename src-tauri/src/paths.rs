use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::error::{FileError, FileErrorCode, io_error};

/// Session-scoped table of paths the user explicitly authorized
/// (file dialogs, OS drag&drop/open events, CLI arguments, or an explicit
/// click on a recent-file entry). Nothing outside this table may be read,
/// written, or served through the asset protocol (02-ARCHITECTURE.md §5).
///
/// Authorization is exact-path OR directory-scoped: authorizing a DIRECTORY
/// (workspace folder pick) covers its whole canonical subtree, so explorer
/// navigation into child files/dirs does not re-prompt. Symlinks are resolved
/// by canonicalization BEFORE the containment check, so a link inside the
/// tree pointing outside is rejected (02-ARCHITECTURE.md §5 fix for R06).
#[derive(Default)]
pub struct PathRegistry {
    inner: Mutex<HashSet<PathBuf>>,
    dirs: Mutex<Vec<PathBuf>>,
}

impl PathRegistry {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashSet::new()),
            dirs: Mutex::new(Vec::new()),
        }
    }

    /// Canonicalize and remember a path. Existing paths are canonicalized
    /// (resolving symlinks); for not-yet-existing save targets the parent
    /// directory is canonicalized instead. Directories additionally grant
    /// their canonical descendants.
    pub fn authorize(&self, raw: &Path) -> Result<PathBuf, FileError> {
        let canonical = canonicalize_lenient(raw)?;
        if std::fs::metadata(&canonical)
            .map(|m| m.is_dir())
            .unwrap_or(false)
        {
            self.remember_directory(&canonical);
        } else {
            self.remember_file(&canonical);
        }
        Ok(canonical)
    }

    pub fn remember_directory(&self, path: &Path) {
        let mut dirs = self.dirs.lock().expect("path registry poisoned");
        if !dirs.iter().any(|dir| dir == path) {
            dirs.push(path.to_path_buf());
        }
        drop(dirs);
        self.remember_file(path);
    }

    pub fn remember_file(&self, path: &Path) {
        self.inner
            .lock()
            .expect("path registry poisoned")
            .insert(path.to_path_buf());
    }

    pub fn has_directory(&self, path: &Path) -> bool {
        self.dirs
            .lock()
            .expect("path registry poisoned")
            .iter()
            .any(|dir| dir == path)
    }

    pub fn has_exact(&self, path: &Path) -> bool {
        self.inner
            .lock()
            .expect("path registry poisoned")
            .contains(path)
    }

    pub fn authorize_all(&self, raws: &[PathBuf]) -> Result<Vec<PathBuf>, FileError> {
        raws.iter().map(|p| self.authorize(p)).collect()
    }

    /// Canonicalize and check membership (exact path or descendant of an
    /// authorized directory); returns the canonical path.
    pub fn ensure_authorized(&self, raw: &Path) -> Result<PathBuf, FileError> {
        let canonical = canonicalize_lenient(raw)?;
        if self.has_exact(&canonical) {
            return Ok(canonical);
        }
        let ok = self
            .dirs
            .lock()
            .expect("path registry poisoned")
            .iter()
            .any(|d| canonical.starts_with(d));
        if ok {
            Ok(canonical)
        } else {
            Err(FileError::not_authorized(&canonical.to_string_lossy()))
        }
    }
}

/// Minimal percent-decoding for link references (`%20` etc.). Invalid escape
/// sequences stay literal; `+` is NOT treated as space (this is a path, not
/// a form query). Operates on bytes so multi-byte UTF-8 passes through.
pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let hex = |b: u8| {
        if b.is_ascii_hexdigit() {
            (b as char).to_digit(16)
        } else {
            None
        }
    };
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push((hi * 16 + lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Canonicalize a path; when the leaf itself does not exist yet (save target),
/// canonicalize its parent and re-attach the leaf name. This resolves symlink
/// and `..` games for both cases while rejecting garbage.
pub fn canonicalize_lenient(raw: &Path) -> Result<PathBuf, FileError> {
    if raw.as_os_str().is_empty() {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            crate::locale::text("emptyPath"),
            false,
        ));
    }
    match std::fs::canonicalize(raw) {
        Ok(p) => Ok(p),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let parent = raw.parent().ok_or_else(|| {
                FileError::new(
                    FileErrorCode::InvalidPath,
                    crate::locale::text("pathParentMissing"),
                    false,
                )
            })?;
            let canonical_parent = std::fs::canonicalize(parent)
                .map_err(|pe| io_error(&parent.to_string_lossy(), &pe))?;
            Ok(canonical_parent.join(raw.file_name().ok_or_else(|| {
                FileError::new(
                    FileErrorCode::InvalidPath,
                    crate::locale::text("pathNameMissing"),
                    false,
                )
            })?))
        }
        Err(e) => Err(io_error(&raw.to_string_lossy(), &e)),
    }
}

/// Join a relative link reference onto a canonical base directory.
///
/// On Windows, `std::fs::canonicalize` returns `\\?\` verbatim paths where
/// Win32 disables `/` separator conversion and `.` / `..` resolution, so
/// relative segments must be applied lexically onto the base directory.
pub fn join_relative_path(base_dir: &Path, relative: &str) -> PathBuf {
    #[cfg(windows)]
    {
        join_windows_relative(base_dir, relative)
    }
    #[cfg(not(windows))]
    {
        let native = base_dir.join(relative);
        if !relative.contains('\\') || native.exists() {
            return native;
        }
        base_dir.join(relative.replace('\\', "/"))
    }
}

/// Join a relative reference onto an asset root directory without allowing `..`
/// segments to ascend above `root`. Returns `None` if a segment attempts to
/// escape `root` or introduces a root/prefix.
pub fn join_relative_within_root(root: &Path, relative: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let mut joined = root.to_path_buf();
        let mut depth: usize = 0;
        for segment in relative.split(['/', '\\']) {
            if segment.is_empty() || segment == "." {
                continue;
            }
            if segment == ".." {
                if depth == 0 {
                    return None;
                }
                depth -= 1;
                joined.pop();
                continue;
            }
            joined.push(segment);
            depth += 1;
        }
        Some(joined)
    }
    #[cfg(not(windows))]
    {
        let candidate = Path::new(relative);
        if !relative.contains('\\') || root.join(candidate).exists() {
            return Some(root.join(candidate));
        }
        let normalized = relative.replace('\\', "/");
        let normalized_path = Path::new(&normalized);
        if normalized_path.has_root() {
            return None;
        }
        Some(root.join(normalized_path))
    }
}

#[cfg(windows)]
fn join_windows_relative(base_dir: &Path, relative: &str) -> PathBuf {
    let mut joined = base_dir.to_path_buf();
    let rooted = relative.starts_with('/') || relative.starts_with('\\');
    if rooted {
        while joined.pop() {}
    }
    for segment in relative.split(['/', '\\']) {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            joined.pop();
            continue;
        }
        joined.push(segment);
    }
    joined
}

/// Require a regular file (no directories, no fifo fun).
pub fn ensure_regular_file(path: &Path) -> Result<(), FileError> {
    let meta = std::fs::metadata(path).map_err(|e| io_error(&path.to_string_lossy(), &e))?;
    if meta.is_file() {
        Ok(())
    } else {
        Err(FileError::new(
            FileErrorCode::UnsupportedType,
            crate::locale::detail("notRegularFilePath", path.display()),
            false,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalize_resolves_dotdot() {
        let base = std::env::temp_dir().join("mivark_paths_test");
        std::fs::create_dir_all(&base).unwrap();
        let file = base.join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        let tricky = base
            .join("..")
            .join(base.file_name().unwrap())
            .join("a.txt");
        let canonical = canonicalize_lenient(&tricky).unwrap();
        assert_eq!(canonical, file.canonicalize().unwrap());
    }

    #[test]
    fn canonicalize_lenient_accepts_missing_leaf() {
        let base = std::env::temp_dir().join("mivark_paths_test_missing");
        std::fs::create_dir_all(&base).unwrap();
        let target = base.join("does-not-exist-yet.md");
        let canonical = canonicalize_lenient(&target).unwrap();
        assert_eq!(
            canonical,
            base.canonicalize().unwrap().join("does-not-exist-yet.md")
        );
    }

    #[test]
    fn registry_rejects_unauthorized() {
        let reg = PathRegistry::new();
        let base = std::env::temp_dir().join("mivark_paths_test_reg");
        std::fs::create_dir_all(&base).unwrap();
        let a = base.join("a.md");
        std::fs::write(&a, b"hello").unwrap();
        let b = base.join("b.md");
        std::fs::write(&b, b"secret").unwrap();

        reg.authorize(&a).unwrap();
        assert!(reg.ensure_authorized(&a).is_ok());
        let err = reg.ensure_authorized(&b).unwrap_err();
        assert_eq!(err.code, FileErrorCode::NotAuthorized);
        // `..` traversal to an authorized file is fine (same canonical path).
        let tricky = base.join("..").join(base.file_name().unwrap()).join("a.md");
        assert!(reg.ensure_authorized(&tricky).is_ok());
    }

    #[test]
    fn directory_grant_covers_descendants_but_not_siblings() {
        let reg = PathRegistry::new();
        let base =
            std::env::temp_dir().join(format!("mivark_paths_dir_grant_{}", std::process::id()));
        let root = base.join("workspace");
        let sibling = base.join("sibling.md");
        std::fs::create_dir_all(root.join("sub").join("deep")).unwrap();
        std::fs::write(root.join("sub").join("note.md"), b"# x").unwrap();
        std::fs::write(&sibling, b"outside the workspace").unwrap();

        reg.authorize(&root).unwrap(); // workspace folder pick
        // Child file, nested dir, and grandchild all authorized.
        assert!(
            reg.ensure_authorized(&root.join("sub").join("note.md"))
                .is_ok()
        );
        assert!(
            reg.ensure_authorized(&root.join("sub").join("deep"))
                .is_ok()
        );
        assert!(
            reg.ensure_authorized(&root.join("sub").join("deep").join("a.md"))
                .is_ok()
        );
        // Paths outside the granted tree stay rejected.
        let err = reg.ensure_authorized(&sibling).unwrap_err();
        assert_eq!(err.code, FileErrorCode::NotAuthorized);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn directory_grant_symlink_escape_is_rejected() {
        #[cfg(unix)]
        {
            let reg = PathRegistry::new();
            let root = std::env::temp_dir().join("mivark_paths_dir_symlink");
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let outside = root
                .parent()
                .unwrap()
                .join("mivark_paths_outside_secret.md");
            std::fs::write(&outside, b"secret").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("leak.md")).unwrap();

            reg.authorize(&root).unwrap();
            let err = reg.ensure_authorized(&root.join("leak.md")).unwrap_err();
            assert_eq!(err.code, FileErrorCode::NotAuthorized);
            let _ = std::fs::remove_file(&outside);
            let _ = std::fs::remove_dir_all(&root);
        }
    }
}
