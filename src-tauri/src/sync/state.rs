use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::params::CONFIG_SCHEMA;
use super::relpath::RelPath;
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{AtomicWrite, atomic_write, sha256_hex, sync_parent};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub schema: u8,
    pub root: String,
    pub source_id: String,
    pub files: BTreeMap<RelPath, BaseRecord>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseRecord {
    pub size: u64,
    pub mtime_ms: i64,
    pub sha256: String,
    pub remote_tag: Option<String>,
    pub remote_size: u64,
    pub remote_modified_ms: Option<i64>,
}

impl Snapshot {
    /// The snapshot of a project that has never synced with a source.
    pub fn new(normalized_root: &str, source_id: &str) -> Self {
        Self {
            schema: CONFIG_SCHEMA,
            root: normalized_root.into(),
            source_id: source_id.into(),
            files: BTreeMap::new(),
        }
    }
}

/// Also names the backup directory of the project and source pair.
pub fn snapshot_key(normalized_root: &str, source_id: &str) -> String {
    format!(
        "{}__{source_id}",
        &sha256_hex(normalized_root.as_bytes())[..16]
    )
}

/// `None` means the project has never synced with the source.
pub fn load(
    state_dir: &Path,
    normalized_root: &str,
    source_id: &str,
) -> Result<Option<Snapshot>, FileError> {
    let path = state_dir.join(file_name(normalized_root, source_id));
    let Some(bytes) = read(&path)? else {
        return Ok(None);
    };
    let snapshot = parse(&bytes, &path)?;
    if snapshot.root != normalized_root || snapshot.source_id != source_id {
        return Err(unreadable(&path, "it belongs to another project or source"));
    }
    Ok(Some(snapshot))
}

pub fn save(state_dir: &Path, snapshot: &Snapshot) -> Result<(), FileError> {
    let _guard = super::commands::CONFIG_LOCK
        .lock()
        .expect("sync config poisoned");
    if state_dir.ends_with(super::params::STATE_DIR)
        && let Some(base) = state_dir.parent().and_then(Path::parent)
        && base
            .join(super::params::CONFIG_FILE)
            .try_exists()
            .map_err(|e| io_error(&base.to_string_lossy(), &e))?
        && !super::config::load(base)?
            .sources
            .iter()
            .any(|source| source.id == snapshot.source_id)
    {
        return Ok(());
    }
    let path = state_dir.join(file_name(&snapshot.root, &snapshot.source_id));
    // The snapshot is the only record of what was synced, and its contents
    // decide what may be deleted, so a file this build cannot read is left
    // for a person to look at instead of being replaced.
    if let Some(existing) = read(&path)? {
        parse(&existing, &path)?;
    }
    std::fs::create_dir_all(state_dir)
        .map_err(|error| io_error(&state_dir.to_string_lossy(), &error))?;
    let bytes = serde_json::to_vec(snapshot).map_err(|error| {
        FileError::new(
            FileErrorCode::Unknown,
            format!("cannot encode the sync snapshot: {error}"),
            false,
        )
    })?;
    atomic_write(&path, &bytes, AtomicWrite::Replace, || Ok(()))
}

/// Runs when the user deletes a source, so its unreadable snapshots go too.
pub fn delete_all_for_source(state_dir: &Path, source_id: &str) -> Result<(), FileError> {
    let entries = match std::fs::read_dir(state_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_error(&state_dir.to_string_lossy(), &error)),
    };
    let mut removed = false;
    for entry in entries {
        let entry = entry.map_err(|error| io_error(&state_dir.to_string_lossy(), &error))?;
        let path = entry.path();
        if !is_source_file(&entry.file_name(), source_id) {
            continue;
        }
        std::fs::remove_file(&path).map_err(|error| io_error(&path.to_string_lossy(), &error))?;
        removed = true;
    }
    if removed {
        sync_parent(state_dir);
    }
    Ok(())
}

fn file_name(normalized_root: &str, source_id: &str) -> String {
    format!("{}.json", snapshot_key(normalized_root, source_id))
}

fn is_source_file(name: &OsStr, source_id: &str) -> bool {
    let Some(stem) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
        return false;
    };
    let Some((hash, source)) = stem.split_once("__") else {
        return false;
    };
    hash.len() == 16
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        && source == source_id
}

fn read(path: &Path) -> Result<Option<Vec<u8>>, FileError> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(&path.to_string_lossy(), &error)),
    }
}

fn parse(bytes: &[u8], path: &Path) -> Result<Snapshot, FileError> {
    let snapshot: Snapshot =
        serde_json::from_slice(bytes).map_err(|error| unreadable(path, &error.to_string()))?;
    if snapshot.schema != CONFIG_SCHEMA {
        return Err(unreadable(
            path,
            &format!("its schema is {}", snapshot.schema),
        ));
    }
    Ok(snapshot)
}

fn unreadable(path: &Path, detail: &str) -> FileError {
    FileError::new(
        FileErrorCode::Unknown,
        format!("{} is not a usable sync snapshot: {detail}", path.display()),
        false,
    )
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::*;

    const SOURCE: &str = "src_0123456789ab";
    const OTHER: &str = "src_ba9876543210";
    const ROOT: &str = "/projects/demo";
    const OTHER_ROOT: &str = "/projects/other";

    fn record(tag: Option<&str>) -> BaseRecord {
        BaseRecord {
            size: 3,
            mtime_ms: 1_700_000_000_000,
            sha256: "aa".into(),
            remote_tag: tag.map(Into::into),
            remote_size: 3,
            remote_modified_ms: tag.map(|_| 1_700_000_000_000),
        }
    }

    fn filled(root: &str, source: &str) -> Snapshot {
        let mut snapshot = Snapshot::new(root, source);
        snapshot
            .files
            .insert(RelPath::from_remote("notes/b.md").unwrap(), record(None));
        snapshot
            .files
            .insert(RelPath::from_remote("a.md").unwrap(), record(Some("tag-a")));
        snapshot
    }

    fn stored(dir: &Path, root: &str, source: &str) -> PathBuf {
        dir.join(format!("{}.json", snapshot_key(root, source)))
    }

    #[test]
    fn late_checkpoint_cannot_restore_a_deleted_source() {
        let base = tempfile::tempdir().unwrap();
        let dir = base.path().join(super::super::params::STATE_DIR);
        super::super::config::save(base.path(), &super::super::config::SyncConfig::default())
            .unwrap();
        let snapshot = Snapshot::new("/notes", "src_0123456789ab");
        save(&dir, &snapshot).unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn key_is_the_root_hash_then_the_source_id() {
        let key = snapshot_key(ROOT, SOURCE);
        assert_eq!(
            key,
            format!("{}__{SOURCE}", &sha256_hex(ROOT.as_bytes())[..16])
        );
        assert_eq!(key.len(), 16 + 2 + SOURCE.len());
        assert_ne!(key, snapshot_key(OTHER_ROOT, SOURCE));
        assert_ne!(key, snapshot_key(ROOT, OTHER));
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = filled(ROOT, SOURCE);

        save(dir.path(), &snapshot).unwrap();

        assert_eq!(load(dir.path(), ROOT, SOURCE).unwrap(), Some(snapshot));
        let text = fs::read_to_string(stored(dir.path(), ROOT, SOURCE)).unwrap();
        assert!(text.contains("\"mtimeMs\":1700000000000"));
        assert!(text.contains("\"remoteTag\":\"tag-a\""));
        assert!(text.contains("\"remoteModifiedMs\":null"));
    }

    #[test]
    fn load_returns_none_before_the_first_sync() {
        let dir = tempfile::tempdir().unwrap();

        assert_eq!(load(dir.path(), ROOT, SOURCE).unwrap(), None);
        assert_eq!(
            load(&dir.path().join("sync/state"), ROOT, SOURCE).unwrap(),
            None
        );
    }

    #[test]
    fn corrupted_snapshot_is_reported_and_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = stored(dir.path(), ROOT, SOURCE);
        let corrupt = b"{\"schema\":1,\"root\":";
        fs::write(&path, corrupt).unwrap();

        let error = load(dir.path(), ROOT, SOURCE).unwrap_err();
        assert_eq!(error.code, FileErrorCode::Unknown);
        assert_eq!(fs::read(&path).unwrap(), corrupt);

        let error = save(dir.path(), &Snapshot::new(ROOT, SOURCE)).unwrap_err();
        assert_eq!(error.code, FileErrorCode::Unknown);
        assert_eq!(fs::read(&path).unwrap(), corrupt);
    }

    #[test]
    fn snapshot_of_an_unsupported_schema_is_reported_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = stored(dir.path(), ROOT, SOURCE);
        let newer = serde_json::to_string(&filled(ROOT, SOURCE))
            .unwrap()
            .replacen("\"schema\":1", "\"schema\":2", 1);
        fs::write(&path, &newer).unwrap();

        let error = load(dir.path(), ROOT, SOURCE).unwrap_err();
        assert!(error.message.contains("its schema is 2"));
        assert_eq!(fs::read_to_string(&path).unwrap(), newer);
    }

    #[test]
    fn snapshot_of_another_project_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), &filled(ROOT, SOURCE)).unwrap();
        let copied = fs::read(stored(dir.path(), ROOT, SOURCE)).unwrap();
        fs::write(stored(dir.path(), OTHER_ROOT, SOURCE), copied).unwrap();

        let error = load(dir.path(), OTHER_ROOT, SOURCE).unwrap_err();
        assert!(error.message.contains("another project or source"));
    }

    #[test]
    fn deleting_a_source_removes_only_its_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), &filled(ROOT, SOURCE)).unwrap();
        save(dir.path(), &filled(OTHER_ROOT, SOURCE)).unwrap();
        save(dir.path(), &filled(ROOT, OTHER)).unwrap();
        let decoys = ["notes.json", "abc.json", "short__src_0123456789ab.json"];
        for decoy in decoys {
            fs::write(dir.path().join(decoy), "{}").unwrap();
        }

        delete_all_for_source(dir.path(), SOURCE).unwrap();

        assert_eq!(load(dir.path(), ROOT, SOURCE).unwrap(), None);
        assert_eq!(load(dir.path(), OTHER_ROOT, SOURCE).unwrap(), None);
        assert_eq!(
            load(dir.path(), ROOT, OTHER).unwrap(),
            Some(filled(ROOT, OTHER))
        );
        for decoy in decoys {
            assert!(dir.path().join(decoy).exists(), "{decoy} must stay");
        }
    }

    #[test]
    fn deleting_a_source_tolerates_a_missing_state_directory() {
        let dir = tempfile::tempdir().unwrap();

        delete_all_for_source(&dir.path().join("sync/state"), SOURCE).unwrap();
    }
}
