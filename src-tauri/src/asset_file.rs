//! Open a canonical asset without following replacement links at any component.
use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::path::{Component, Path};

use cap_fs_ext::DirExt;
use cap_std::ambient_authority;
use cap_std::fs::Dir;

// Open by directory handle, one component at a time. A renamed or swapped
// ancestor must never turn an authorized spelling into an unrelated directory.
pub fn open_dir(path: &Path) -> io::Result<Dir> {
    let mut ancestors = path.ancestors().collect::<Vec<_>>();
    let base = ancestors.pop().unwrap();
    let mut dir = Dir::open_ambient_dir(base, ambient_authority())?;
    for path in ancestors.into_iter().rev() {
        dir = open_child(&dir, path.file_name().unwrap())?;
    }
    Ok(dir)
}

pub fn open_child(dir: &Dir, name: &OsStr) -> io::Result<Dir> {
    let child = dir.open_dir_nofollow(name)?;
    // Windows junctions and other reparse points can be distinct from symlinks.
    #[cfg(windows)]
    {
        use cap_fs_ext::OsMetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if child.dir_metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                crate::locale::text("quickOpenReparsePoint"),
            ));
        }
    }
    Ok(child)
}

fn denied() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "unsafe asset path")
}

#[cfg(unix)]
pub fn open(path: &Path) -> io::Result<File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    if !path.is_absolute() {
        return Err(denied());
    }
    let mut directory = File::open("/")?;
    let parts: Vec<_> = path.components().collect();
    for (index, component) in parts.iter().enumerate().skip(1) {
        let Component::Normal(name) = component else {
            return Err(denied());
        };
        let name = CString::new(name.as_bytes()).map_err(|_| denied())?;
        let last = index == parts.len() - 1;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if last { 0 } else { libc::O_DIRECTORY };
        // Each lookup is relative to the already-open directory; rename cannot
        // redirect it, and O_NOFOLLOW atomically rejects replacement links.
        let fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        directory = unsafe { File::from_raw_fd(fd) };
    }
    if !directory.metadata()?.is_file() {
        return Err(denied());
    }
    Ok(directory)
}

#[cfg(windows)]
pub fn open(path: &Path) -> io::Result<File> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let mut current = std::path::PathBuf::new();
    let mut held = Vec::new();
    let parts: Vec<_> = path.components().collect();
    if !path.is_absolute() {
        return Err(denied());
    }
    for (index, component) in parts.iter().enumerate() {
        match component {
            Component::Prefix(_) | Component::RootDir => {
                current.push(component.as_os_str());
                continue;
            }
            Component::Normal(_) => current.push(component.as_os_str()),
            _ => return Err(denied()),
        }
        // Keep every ancestor locked against rename/replacement until the leaf
        // is open. OPEN_REPARSE_POINT opens the link itself, never its target.
        let file = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .custom_flags(0x00200000 | 0x02000000)
            .open(&current)?;
        let meta = file.metadata()?;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(denied());
        }
        if index == parts.len() - 1 {
            if !meta.is_file() {
                return Err(denied());
            }
            return Ok(file);
        }
        if !meta.is_dir() {
            return Err(denied());
        }
        held.push(file);
    }
    Err(denied())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn replacement_after_open_cannot_redirect_read() {
        let root = std::env::temp_dir().join(format!("mivark_handle_{}", std::process::id()));
        std::fs::create_dir_all(root.join("parent")).unwrap();
        let path = root.join("parent/image.png");
        std::fs::write(&path, b"authorized").unwrap();
        let canonical = path.canonicalize().unwrap();
        let mut file = open(&canonical).unwrap();
        std::fs::rename(root.join("parent"), root.join("old")).unwrap();
        std::fs::create_dir(root.join("outside")).unwrap();
        std::fs::write(root.join("outside/image.png"), b"secret").unwrap();
        std::os::unix::fs::symlink(root.join("outside"), root.join("parent")).unwrap();
        assert!(open(&canonical).is_err());
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"authorized");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn leaf_symlink_and_special_file_are_rejected() {
        let root = std::env::temp_dir().join(format!("mivark_leaf_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        std::fs::write(root.join("real"), b"secret").unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
        assert!(open(&root.join("link")).is_err());
        assert!(open(&root).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
