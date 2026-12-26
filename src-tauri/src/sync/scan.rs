use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use cap_std::ambient_authority;
use cap_std::fs::{Dir, Metadata};
use cap_std::time::SystemClock;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::ignore::{IgnoreRules, walker};
use super::params::CANCEL_CHECK_FILES;
use super::relpath::RelPath;
use super::state::Snapshot;
use crate::error::{FileError, FileErrorCode, io_error};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalEntry {
    pub path: RelPath,
    pub size: u64,
    pub mtime_ms: i64,
    /// `None` when size and mtime match the snapshot, which means the file did not change.
    pub sha256: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    CaseConflict,
    TooLarge,
    InvalidName,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub path: String,
    pub reason: SkipReason,
}

#[derive(Debug)]
pub struct ScanResult {
    pub entries: Vec<LocalEntry>,
    pub skipped: Vec<Skipped>,
    pub cancelled: bool,
}

struct Found {
    entry: LocalEntry,
    on_disk: PathBuf,
}

/// A cancelled scan is not an error: it returns early with `cancelled` set
/// and no entries, and the next run scans again.
#[cfg(test)]
pub fn scan(
    root: &Path,
    snapshot: &Snapshot,
    max_file_bytes: u64,
    cancelled: &AtomicBool,
) -> Result<ScanResult, FileError> {
    scan_with_rules(
        root,
        snapshot,
        max_file_bytes,
        cancelled,
        std::sync::Arc::new(IgnoreRules::load(root)),
    )
}

pub fn scan_with_rules(
    root: &Path,
    snapshot: &Snapshot,
    max_file_bytes: u64,
    cancelled: &AtomicBool,
    rules: std::sync::Arc<IgnoreRules>,
) -> Result<ScanResult, FileError> {
    let dir = Dir::open_ambient_dir(root, ambient_authority())
        .map_err(|error| io_error(&root.to_string_lossy(), &error))?;
    let mut scan = ScanResult {
        entries: Vec::new(),
        skipped: Vec::new(),
        cancelled: false,
    };
    let mut found = Vec::new();
    let mut seen = 0usize;
    for item in walker(root, rules) {
        if seen.is_multiple_of(CANCEL_CHECK_FILES) && cancelled.load(Ordering::Relaxed) {
            scan.cancelled = true;
            return Ok(scan);
        }
        let entry = item.map_err(|error| scan_failed(root, &error.to_string()))?;
        if entry.depth() == 0 {
            continue;
        }
        let outside = format!("{} is not below the root", entry.path().display());
        let on_disk = entry
            .path()
            .strip_prefix(root)
            .map_err(|_| scan_failed(root, &outside))?
            .to_path_buf();
        // The handle is addressed by the spelling on disk: some file systems
        // store NFD names and would not find the NFC form of the same name.
        let meta = match dir.symlink_metadata(&on_disk) {
            Ok(meta) if meta.is_file() => meta,
            Ok(_) => continue,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(io_error(&entry.path().to_string_lossy(), &error)),
        };
        seen += 1;
        let size = meta.len();
        let mtime_ms = modified_ms(&meta);
        if size > max_file_bytes {
            skip(&mut scan, &on_disk, SkipReason::TooLarge);
            continue;
        }
        let path = match RelPath::from_local(root, entry.path()) {
            Ok(path) => path,
            Err(_) => {
                skip(&mut scan, &on_disk, SkipReason::InvalidName);
                continue;
            }
        };
        let unchanged = snapshot
            .files
            .get(&path)
            .is_some_and(|record| record.size == size && record.mtime_ms == mtime_ms);
        let mut sha256 = None;
        if !unchanged {
            let Some(hash) = hash_file(&dir, &on_disk, entry.path())? else {
                continue;
            };
            sha256 = Some(hash);
        }
        found.push(Found {
            entry: LocalEntry {
                path,
                size,
                mtime_ms,
                sha256,
            },
            on_disk,
        });
    }
    keep_unambiguous(&mut scan, &mut found);
    found.sort_by(|a, b| a.entry.path.cmp(&b.entry.path));
    scan.entries = found.into_iter().map(|found| found.entry).collect();
    scan.skipped.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(scan)
}

/// Case keys that belong to more than one distinct path, including directory
/// prefixes, because a case-insensitive file system would merge them.
pub fn case_keys_in_conflict(paths: &[RelPath]) -> BTreeSet<String> {
    let mut first_seen = BTreeMap::new();
    let mut conflicts = BTreeSet::new();
    for path in paths {
        for prefix in path.ancestors() {
            if prefix.is_root() {
                break;
            }
            let key = prefix.case_key();
            match first_seen.entry(key.clone()) {
                Entry::Occupied(seen) => {
                    if seen.get() != &prefix {
                        conflicts.insert(key);
                    }
                }
                Entry::Vacant(free) => {
                    free.insert(prefix.clone());
                }
            }
        }
    }
    conflicts
}

pub fn in_case_conflict(path: &RelPath, conflicts: &BTreeSet<String>) -> bool {
    path.ancestors()
        .take_while(|prefix| !prefix.is_root())
        .any(|prefix| conflicts.contains(&prefix.case_key()))
}

fn keep_unambiguous(scan: &mut ScanResult, found: &mut Vec<Found>) {
    // Two on-disk names can normalize to one path, so exact repeats conflict
    // just like names that differ only by case.
    let mut counts = BTreeMap::new();
    for item in found.iter() {
        *counts.entry(item.entry.path.clone()).or_insert(0usize) += 1;
    }
    let paths = counts.keys().cloned().collect::<Vec<_>>();
    let conflicts = case_keys_in_conflict(&paths);
    if conflicts.is_empty() && counts.values().all(|count| *count == 1) {
        return;
    }
    let mut kept = Vec::with_capacity(found.len());
    for item in found.drain(..) {
        let repeated = counts[&item.entry.path] > 1;
        if repeated || in_case_conflict(&item.entry.path, &conflicts) {
            skip(scan, &item.on_disk, SkipReason::CaseConflict);
        } else {
            kept.push(item);
        }
    }
    *found = kept;
}

fn skip(scan: &mut ScanResult, path: &Path, reason: SkipReason) {
    let path = path
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    scan.skipped.push(Skipped { path, reason });
}

/// `None` when the file was removed after the listing; the next run then sees a deletion.
fn hash_file(dir: &Dir, on_disk: &Path, display: &Path) -> Result<Option<String>, FileError> {
    let file = match dir.open(on_disk) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(&display.to_string_lossy(), &error)),
    };
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut file = file;
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| io_error(&display.to_string_lossy(), &error))?;
        if read == 0 {
            return Ok(Some(hex::encode(hasher.finalize())));
        }
        hasher.update(&buffer[..read]);
    }
}

fn modified_ms(meta: &Metadata) -> i64 {
    let Ok(modified) = meta.modified() else {
        return 0;
    };
    match modified.duration_since(SystemClock::UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

fn scan_failed(root: &Path, detail: &str) -> FileError {
    // A file the scan could not see would be planned as deleted, so an
    // incomplete scan is never turned into a result.
    FileError::new(
        FileErrorCode::Unknown,
        format!("cannot scan {}: {detail}", root.display()),
        true,
    )
}

#[cfg(test)]
mod tests {
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    #[cfg(unix)]
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;

    use unicode_normalization::UnicodeNormalization;

    use super::super::state::BaseRecord;
    use super::*;

    const MAX_FILE_BYTES: u64 = 1024 * 1024;
    const SOURCE: &str = "src_0123456789ab";

    fn write(root: &Path, name: &str, body: &str) -> PathBuf {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, body).unwrap();
        path
    }

    fn modified_of(path: &Path) -> i64 {
        let modified = fs::symlink_metadata(path).unwrap().modified().unwrap();
        modified
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    fn record(size: u64, mtime_ms: i64) -> BaseRecord {
        BaseRecord {
            size,
            mtime_ms,
            sha256: "recorded-in-an-earlier-sync".into(),
            remote_tag: None,
            remote_size: 0,
            remote_modified_ms: None,
        }
    }

    fn snapshot(root: &Path, files: Vec<(&Path, u64, i64)>) -> Snapshot {
        let mut snapshot = Snapshot::new(&root.to_string_lossy(), SOURCE);
        for (path, size, mtime_ms) in files {
            snapshot.files.insert(
                RelPath::from_local(root, path).unwrap(),
                record(size, mtime_ms),
            );
        }
        snapshot
    }

    fn empty_snapshot(root: &Path) -> Snapshot {
        Snapshot::new(&root.to_string_lossy(), SOURCE)
    }

    fn run(root: &Path, snapshot: &Snapshot, max_file_bytes: u64) -> ScanResult {
        scan(root, snapshot, max_file_bytes, &AtomicBool::new(false)).unwrap()
    }

    fn paths(entries: &[LocalEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.path.as_str()).collect()
    }

    fn skipped(scan: &ScanResult) -> Vec<(&str, SkipReason)> {
        scan.skipped
            .iter()
            .map(|skipped| (skipped.path.as_str(), skipped.reason))
            .collect()
    }

    #[test]
    fn a_file_is_hashed_unless_size_and_mtime_match_the_snapshot() {
        for (size_changed, mtime_changed, hashed) in [
            (false, false, false),
            (true, false, true),
            (false, true, true),
            (true, true, true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = write(dir.path(), "a.md", "hello");
            let size = fs::metadata(&path).unwrap().len() + u64::from(size_changed);
            let mtime_ms = modified_of(&path) - i64::from(mtime_changed) * 60_000;
            let snapshot = snapshot(dir.path(), vec![(&path, size, mtime_ms)]);

            let scan = run(dir.path(), &snapshot, MAX_FILE_BYTES);

            assert_eq!(scan.entries.len(), 1, "{size_changed}/{mtime_changed}");
            assert_eq!(
                scan.entries[0].sha256.is_some(),
                hashed,
                "{size_changed}/{mtime_changed}"
            );
            assert_eq!(scan.entries[0].size, fs::metadata(&path).unwrap().len());
            assert_eq!(scan.entries[0].mtime_ms, modified_of(&path));
            assert!(scan.skipped.is_empty());
        }
    }

    #[test]
    fn files_absent_from_the_snapshot_are_hashed() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.md", "hello");
        write(dir.path(), "notes/b.md", "world");

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["a.md", "notes/b.md"]);
        assert_eq!(
            scan.entries[0].sha256.as_deref(),
            Some(crate::files::sha256_hex(b"hello").as_str())
        );
        assert_eq!(
            scan.entries[1].sha256.as_deref(),
            Some(crate::files::sha256_hex(b"world").as_str())
        );
    }

    #[test]
    fn snapshot_lookup_uses_the_normalized_path() {
        let dir = tempfile::tempdir().unwrap();
        let decomposed = "e\u{301}.md";
        let path = write(dir.path(), decomposed, "hello");
        let mut snapshot = empty_snapshot(dir.path());
        snapshot.files.insert(
            RelPath::from_remote(decomposed).unwrap(),
            record(5, modified_of(&path)),
        );

        let scan = run(dir.path(), &snapshot, MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["\u{e9}.md"]);
        assert_eq!(scan.entries[0].sha256, None);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_skipped_and_never_followed() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "secret.md", "outside");
        write(dir.path(), "real.md", "inside");
        std::os::unix::fs::symlink(outside.path().join("secret.md"), dir.path().join("file.md"))
            .unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("folder")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("nowhere.md"), dir.path().join("broken.md"))
            .unwrap();

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["real.md"]);
        assert!(scan.skipped.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn entries_that_are_not_regular_files_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "real.md", "inside");
        let _socket = UnixListener::bind(dir.path().join("app.sock")).unwrap();

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["real.md"]);
        assert!(scan.skipped.is_empty());
    }

    #[test]
    fn oversized_files_are_skipped_at_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "small.md", "x");
        for (name, size) in [("edge.md", MAX_FILE_BYTES), ("big.md", MAX_FILE_BYTES + 1)] {
            fs::File::create(dir.path().join(name))
                .unwrap()
                .set_len(size)
                .unwrap();
        }

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["edge.md", "small.md"]);
        assert_eq!(
            skipped(&scan),
            [("big.md", SkipReason::TooLarge)],
            "the limit itself is still synced"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn names_a_windows_device_cannot_store_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.md", "x");
        write(dir.path(), "notes/b:c.md", "x");

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["a.md"]);
        assert_eq!(skipped(&scan), [("notes/b:c.md", SkipReason::InvalidName)]);
    }

    #[test]
    fn ignored_and_builtin_entries_are_not_scanned() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".mivarkignore", "secret/\n");
        write(dir.path(), "a.md", "x");
        write(dir.path(), "secret/token.md", "x");
        write(dir.path(), ".DS_Store", "x");

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), [".mivarkignore", "a.md"]);
    }

    #[test]
    fn case_keys_are_reported_for_every_distinct_spelling_and_prefix() {
        let paths = |paths: &[&str]| -> Vec<RelPath> {
            paths
                .iter()
                .map(|path| RelPath::from_remote(path).unwrap())
                .collect()
        };

        let unique = paths(&["Docs/a.md", "Docs/b.md", "notes.md"]);
        assert!(case_keys_in_conflict(&unique).is_empty());

        let paths = paths(&[
            "Readme.md",
            "README.md",
            "Docs/a.md",
            "docs/b.md",
            "notes.md",
        ]);
        let conflicts = case_keys_in_conflict(&paths);
        assert_eq!(conflicts.len(), 2);
        for path in &paths {
            let conflicting = path.as_str() != "notes.md";
            assert_eq!(in_case_conflict(path, &conflicts), conflicting, "{path:?}");
        }
    }

    #[test]
    fn paths_that_differ_only_by_case_are_all_removed() {
        let dir = tempfile::tempdir().unwrap();
        if !distinguishes_case(dir.path()) {
            return;
        }
        write(dir.path(), "Readme.md", "a");
        write(dir.path(), "README.md", "b");
        write(dir.path(), "Docs/a.md", "c");
        write(dir.path(), "docs/b.md", "d");
        write(dir.path(), "notes.md", "e");

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["notes.md"]);
        assert_eq!(
            skipped(&scan),
            [
                ("Docs/a.md", SkipReason::CaseConflict),
                ("README.md", SkipReason::CaseConflict),
                ("Readme.md", SkipReason::CaseConflict),
                ("docs/b.md", SkipReason::CaseConflict),
            ]
        );
    }

    #[test]
    fn paths_that_differ_only_by_normalization_are_all_removed() {
        let dir = tempfile::tempdir().unwrap();
        if !distinguishes_normalization(dir.path()) {
            return;
        }
        write(dir.path(), "\u{e9}.md", "a");
        write(dir.path(), "e\u{301}.md", "b");
        write(dir.path(), "notes.md", "c");

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert_eq!(paths(&scan.entries), ["notes.md"]);
        assert_eq!(
            skipped(&scan),
            [
                ("e\u{301}.md", SkipReason::CaseConflict),
                ("\u{e9}.md", SkipReason::CaseConflict),
            ]
        );
    }

    #[test]
    fn a_set_cancel_flag_stops_the_scan() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.md", "x");
        write(dir.path(), "b.md", "y");

        let scan = scan(
            dir.path(),
            &empty_snapshot(dir.path()),
            MAX_FILE_BYTES,
            &AtomicBool::new(true),
        )
        .unwrap();

        assert!(scan.cancelled);
        assert!(scan.entries.is_empty());
        assert!(scan.skipped.is_empty());
    }

    #[test]
    fn an_unset_cancel_flag_scans_every_file() {
        let dir = tempfile::tempdir().unwrap();
        let total = CANCEL_CHECK_FILES * 2 + 1;
        for index in 0..total {
            write(dir.path(), &format!("{index}.md"), "x");
        }

        let scan = run(dir.path(), &empty_snapshot(dir.path()), MAX_FILE_BYTES);

        assert!(!scan.cancelled);
        assert_eq!(scan.entries.len(), total);
    }

    #[test]
    fn a_missing_root_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("missing");

        let error = scan(
            &root,
            &empty_snapshot(&root),
            MAX_FILE_BYTES,
            &AtomicBool::new(false),
        )
        .unwrap_err();

        assert_eq!(error.code, FileErrorCode::NotFound);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_directory_fails_the_scan() {
        let dir = tempfile::tempdir().unwrap();
        let locked = dir.path().join("locked");
        write(dir.path(), "locked/keep.md", "x");
        write(dir.path(), "a.md", "x");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let readable = fs::read_dir(&locked).is_ok();
        let result = scan(
            dir.path(),
            &empty_snapshot(dir.path()),
            MAX_FILE_BYTES,
            &AtomicBool::new(false),
        );
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        if readable {
            return;
        }

        let error = result.unwrap_err();
        assert_eq!(error.code, FileErrorCode::Unknown);
        assert!(error.message.contains("locked"), "{}", error.message);
    }

    fn distinguishes_case(dir: &Path) -> bool {
        let first = dir.join("Case");
        let second = dir.join("cASE");
        fs::write(&first, "1").unwrap();
        let created = fs::write(&second, "2").is_ok();
        let distinct = created && fs::read_to_string(&first).unwrap() == "1";
        let _ = fs::remove_file(&first);
        let _ = fs::remove_file(&second);
        distinct
    }

    fn distinguishes_normalization(dir: &Path) -> bool {
        let first = dir.join("\u{e9}");
        let second = dir.join("\u{e9}".nfd().collect::<String>());
        fs::write(&first, "1").unwrap();
        let created = fs::write(&second, "2").is_ok();
        let distinct = created && fs::read_to_string(&first).unwrap() == "1";
        let _ = fs::remove_file(&first);
        let _ = fs::remove_file(&second);
        distinct
    }
}
