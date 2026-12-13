use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::commands::AppState;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{AtomicWrite, atomic_write, rename_exclusive};
use crate::paths::PathRegistry;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WorkspaceAction {
    Create {
        parent: String,
        entry: NewWorkspaceEntry,
    },
    Rename {
        path: String,
        name: String,
    },
    Transfer {
        path: String,
        parent: String,
        cut: bool,
    },
    Trash {
        path: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NewWorkspaceEntry {
    File,
    Markdown,
    Json,
    Directory,
}

fn invalid(message: &str) -> FileError {
    FileError::new(FileErrorCode::InvalidPath, message, false)
}

fn checked_path(registry: &PathRegistry, root: &Path, raw: &str) -> Result<PathBuf, FileError> {
    let path = Path::new(raw);
    let canonical = registry.ensure_authorized(path)?;
    if !canonical.starts_with(root) {
        return Err(FileError::not_authorized(raw));
    }
    let meta = fs::symlink_metadata(path).map_err(|err| io_error(raw, &err))?;
    if !meta.is_file() && !meta.is_dir() {
        return Err(invalid(crate::locale::text("regularEntriesOnly")));
    }
    Ok(canonical)
}

fn directory(path: PathBuf) -> Result<PathBuf, FileError> {
    if !path.is_dir() {
        return Err(invalid(crate::locale::text("notFolder")));
    }
    Ok(path)
}

fn new_name(name: &str) -> Result<&str, FileError> {
    let path = Path::new(name);
    if name.trim().is_empty()
        || name.starts_with('.')
        || name.contains(['/', '\\', '\0'])
        || !matches!((path.components().next(), path.file_name()), (Some(Component::Normal(_)), Some(leaf)) if leaf == name)
    {
        return Err(invalid(crate::locale::text("invalidEntryName")));
    }
    #[cfg(windows)]
    if !crate::sync::relpath::is_valid_windows_name(name) {
        return Err(invalid(crate::locale::text("invalidWindowsName")));
    }
    Ok(name)
}

fn exists(path: &Path) -> FileError {
    FileError::new(
        FileErrorCode::PathExists,
        crate::locale::detail("entryNameExists", path.display()),
        true,
    )
}

fn reserve(path: &Path, is_dir: bool) -> io::Result<()> {
    if is_dir {
        fs::create_dir(path)
    } else {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map(|_| ())
    }
}

fn unique_entry(
    parent: &Path,
    name: &str,
    is_dir: bool,
    initial_contents: Option<&[u8]>,
) -> Result<PathBuf, FileError> {
    let path = Path::new(name);
    let (stem, extension) = if is_dir {
        (name, String::new())
    } else {
        (
            path.file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or(name),
            path.extension()
                .and_then(|value| value.to_str())
                .map_or_else(String::new, |value| format!(".{value}")),
        )
    };
    for number in 1..=10_000 {
        let candidate = parent.join(if number == 1 {
            name.to_owned()
        } else {
            format!("{stem} {number}{extension}")
        });
        if let Some(contents) = initial_contents {
            match atomic_write(&candidate, contents, AtomicWrite::CreateNew, || Ok(())) {
                Err(err) if err.code == FileErrorCode::PathExists => continue,
                result => return result.map(|()| candidate),
            }
        }
        match reserve(&candidate, is_dir) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(io_error(&candidate.to_string_lossy(), &err)),
        }
    }
    Err(exists(&parent.join(name)))
}

fn copy_into(source: &Path, destination: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(source)?;
    if meta.is_dir() {
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if !kind.is_file() && !kind.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    crate::locale::text("specialEntriesInFolder"),
                ));
            }
            let target = destination.join(entry.file_name());
            reserve(&target, kind.is_dir())?;
            copy_into(&entry.path(), &target)?;
        }
        Ok(())
    } else if meta.is_file() {
        fs::copy(source, destination).map(|_| ())
    } else {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            crate::locale::text("notRegularFile"),
        ))
    }
}

fn move_entry(source: &Path, destination: &Path) -> Result<(), FileError> {
    if source == destination {
        return Ok(());
    }
    let result = rename_exclusive(source, destination);
    match result {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            // Case-only renames can address the same entry on case-insensitive disks.
            if source.to_string_lossy().to_lowercase()
                == destination.to_string_lossy().to_lowercase()
                && destination
                    .canonicalize()
                    .is_ok_and(|actual| actual == source)
            {
                return fs::rename(source, destination)
                    .map_err(|err| io_error(&destination.to_string_lossy(), &err));
            }
            Err(exists(destination))
        }
        Err(err) => Err(io_error(&destination.to_string_lossy(), &err)),
    }
}

#[tauri::command]
pub async fn workspace_file_action(
    root: String,
    action: WorkspaceAction,
    app: AppHandle,
) -> Result<Option<String>, FileError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let result = {
            let _workspace_files = state
                .workspace_files
                .lock()
                .expect("workspace files poisoned");
            apply_action(&state.paths, &root, action)
        };
        // The root stands for every entry under it, which also covers the
        // folder a move or a removal left behind.
        if result.is_ok() {
            state.note_local_change(Path::new(&root));
        }
        result
    })
    .await
    .map_err(|err| FileError::new(FileErrorCode::Unknown, err.to_string(), true))?
}

fn apply_action(
    registry: &PathRegistry,
    root: &str,
    action: WorkspaceAction,
) -> Result<Option<String>, FileError> {
    let root = directory(registry.ensure_authorized(Path::new(root))?)?;
    let get = |path: &str| checked_path(registry, &root, path);
    let child = |path: &str| {
        let path = get(path)?;
        if path == root {
            return Err(invalid(crate::locale::text("workspaceRootActionDenied")));
        }
        Ok(path)
    };
    let result = match action {
        WorkspaceAction::Create { parent, entry } => {
            let parent = directory(get(&parent)?)?;
            let (name, is_dir, initial_contents): (_, _, Option<&[u8]>) = match entry {
                NewWorkspaceEntry::File => ("untitle", false, None),
                NewWorkspaceEntry::Markdown => (crate::locale::text("untitledFile"), false, None),
                NewWorkspaceEntry::Json => (
                    crate::locale::text("untitledJsonFile"),
                    false,
                    Some(b"{}\n"),
                ),
                NewWorkspaceEntry::Directory => (crate::locale::text("newFolder"), true, None),
            };
            Some(unique_entry(&parent, name, is_dir, initial_contents)?)
        }
        WorkspaceAction::Rename { path, name } => {
            let source = child(&path)?;
            let destination = source.with_file_name(new_name(&name)?);
            move_entry(&source, &destination)?;
            Some(destination)
        }
        WorkspaceAction::Transfer { path, parent, cut } => {
            let source = child(&path)?;
            let parent = directory(get(&parent)?)?;
            if parent.starts_with(&source) {
                return Err(invalid(crate::locale::text("transferIntoSelfDenied")));
            }
            let name = source
                .file_name()
                .and_then(|value| value.to_str())
                .ok_or_else(|| invalid(crate::locale::text("entryNameReadFailed")))?;
            if cut {
                let destination = parent.join(name);
                move_entry(&source, &destination)?;
                Some(destination)
            } else {
                let is_dir = source.is_dir();
                let destination = unique_entry(&parent, name, is_dir, None)?;
                if let Err(err) = copy_into(&source, &destination) {
                    let _ = if is_dir {
                        fs::remove_dir_all(&destination)
                    } else {
                        fs::remove_file(&destination)
                    };
                    return Err(io_error(&source.to_string_lossy(), &err));
                }
                Some(destination)
            }
        }
        WorkspaceAction::Trash { path } => {
            let path = child(&path)?;
            trash::delete(path)
                .map_err(|err| FileError::new(FileErrorCode::Unknown, err.to_string(), true))?;
            None
        }
    };
    Ok(result.map(|path| path.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_rename_copy_and_move_do_not_replace_entries() {
        let directory =
            std::env::temp_dir().join(format!("mivark-workspace-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        let registry = PathRegistry::new();
        let root = registry
            .authorize(&directory)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let run = |action| apply_action(&registry, &root, action);
        let create = |entry| WorkspaceAction::Create {
            parent: root.clone(),
            entry,
        };
        let source = run(create(NewWorkspaceEntry::Markdown)).unwrap().unwrap();
        fs::write(&source, "keep these bytes").unwrap();
        let sibling = run(create(NewWorkspaceEntry::Markdown)).unwrap().unwrap();
        let error = run(WorkspaceAction::Rename {
            path: source.clone(),
            name: Path::new(&sibling)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        })
        .unwrap_err();
        assert_eq!(error.code, FileErrorCode::PathExists);
        let renamed = run(WorkspaceAction::Rename {
            path: source,
            name: "notes.md".into(),
        })
        .unwrap()
        .unwrap();
        let copy = run(WorkspaceAction::Transfer {
            path: renamed.clone(),
            parent: root.clone(),
            cut: false,
        })
        .unwrap()
        .unwrap();
        assert_ne!(renamed, copy);
        let folder = run(create(NewWorkspaceEntry::Directory)).unwrap().unwrap();
        let moved = run(WorkspaceAction::Transfer {
            path: renamed.clone(),
            parent: folder,
            cut: true,
        })
        .unwrap()
        .unwrap();
        assert!(!Path::new(&renamed).exists());
        assert_eq!(fs::read_to_string(moved).unwrap(), "keep these bytes");
        assert_eq!(fs::read_to_string(copy).unwrap(), "keep these bytes");
        assert_eq!(fs::read_to_string(sibling).unwrap(), "");
        let json = run(create(NewWorkspaceEntry::Json)).unwrap().unwrap();
        fs::write(&json, b"{\"keep\": 1}\n").unwrap();
        let second = run(create(NewWorkspaceEntry::Json)).unwrap().unwrap();
        let first_name = Path::new(crate::locale::text("untitledJsonFile"));
        assert!(Path::new(&json).ends_with(first_name));
        let stem = first_name.file_stem().unwrap().to_str().unwrap();
        assert!(Path::new(&second).ends_with(format!("{stem} 2.json")));
        assert_eq!(fs::read(&json).unwrap(), b"{\"keep\": 1}\n");
        assert_eq!(fs::read(second).unwrap(), b"{}\n");
        let untitled = run(create(NewWorkspaceEntry::File)).unwrap().unwrap();
        let untitled_second = run(create(NewWorkspaceEntry::File)).unwrap().unwrap();
        assert!(Path::new(&untitled).ends_with("untitle"));
        assert!(Path::new(&untitled_second).ends_with("untitle 2"));
        assert_eq!(fs::read(&untitled).unwrap(), b"");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn file_operations_reject_other_authorized_roots_and_path_traversal() {
        let directory =
            std::env::temp_dir().join(format!("mivark-workspace-scope-{}", std::process::id()));
        let left = directory.join("left");
        let right = directory.join("right");
        fs::create_dir_all(&left).unwrap();
        fs::create_dir(&right).unwrap();
        let registry = PathRegistry::new();
        let root = registry
            .authorize(&left)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let other = registry
            .authorize(&right)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let denied = apply_action(
            &registry,
            &root,
            WorkspaceAction::Create {
                parent: other,
                entry: NewWorkspaceEntry::Json,
            },
        )
        .unwrap_err();
        assert_eq!(denied.code, FileErrorCode::NotAuthorized);
        let file = apply_action(
            &registry,
            &root,
            WorkspaceAction::Create {
                parent: root.clone(),
                entry: NewWorkspaceEntry::Markdown,
            },
        )
        .unwrap()
        .unwrap();
        let invalid = apply_action(
            &registry,
            &root,
            WorkspaceAction::Rename {
                path: file,
                name: "../moved.md".into(),
            },
        )
        .unwrap_err();
        assert_eq!(invalid.code, FileErrorCode::InvalidPath);
        fs::remove_dir_all(directory).unwrap();
    }
}
