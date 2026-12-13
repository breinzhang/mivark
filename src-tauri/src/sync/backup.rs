use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::params::{BACKUP_FILE_CAP, BACKUP_RETENTION, BACKUP_TOTAL_CAP};
use super::plan::Side;
use super::relpath::RelPath;
use crate::error::{FileError, io_error};

#[derive(Debug, PartialEq, Eq)]
pub enum BackupOutcome {
    /// The path below the application data directory, so the interface can
    /// reveal it without learning where that directory is.
    Saved(PathBuf),
    SkippedTooLarge,
}

/// Copies the file a run is about to replace, so the user can get it back.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn backup_local(
    source: &Path,
    backup_root: &Path,
    snapshot_stem: &str,
    rel: &RelPath,
    side: Side,
    now: SystemTime,
) -> Result<BackupOutcome, FileError> {
    let size = fs::symlink_metadata(source)
        .map_err(|error| io_error(&source.to_string_lossy(), &error))?
        .len();
    if size > BACKUP_FILE_CAP {
        return Ok(BackupOutcome::SkippedTooLarge);
    }
    let target = target_path(backup_root, snapshot_stem, rel, side, now)?;
    let directory = target.parent().unwrap_or(backup_root);
    fs::create_dir_all(directory)
        .map_err(|error| io_error(&directory.to_string_lossy(), &error))?;
    let mut input =
        fs::File::open(source).map_err(|error| io_error(&source.to_string_lossy(), &error))?;
    let mut output =
        fs::File::create(&target).map_err(|error| io_error(&target.to_string_lossy(), &error))?;
    let mut copied = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|error| io_error(&source.to_string_lossy(), &error))?;
        if read == 0 {
            break;
        }
        // The size was read a moment ago; a file that grew past the cap
        // since then leaves no half copy behind.
        copied += read as u64;
        if copied > BACKUP_FILE_CAP {
            drop(output);
            let _ = fs::remove_file(&target);
            return Ok(BackupOutcome::SkippedTooLarge);
        }
        output
            .write_all(&buffer[..read])
            .map_err(|error| io_error(&target.to_string_lossy(), &error))?;
    }
    output
        .sync_all()
        .map_err(|error| io_error(&target.to_string_lossy(), &error))?;
    Ok(BackupOutcome::Saved(target))
}

/// Backs up content a run already holds, such as the temporary file a
/// conflict was decided from.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn backup_bytes(
    bytes: &[u8],
    backup_root: &Path,
    snapshot_stem: &str,
    rel: &RelPath,
    side: Side,
    now: SystemTime,
) -> Result<BackupOutcome, FileError> {
    if bytes.len() as u64 > BACKUP_FILE_CAP {
        return Ok(BackupOutcome::SkippedTooLarge);
    }
    let target = target_path(backup_root, snapshot_stem, rel, side, now)?;
    let directory = target.parent().unwrap_or(backup_root);
    fs::create_dir_all(directory)
        .map_err(|error| io_error(&directory.to_string_lossy(), &error))?;
    fs::write(&target, bytes).map_err(|error| io_error(&target.to_string_lossy(), &error))?;
    Ok(BackupOutcome::Saved(target))
}

/// Removes the batches older than the retention, then the oldest ones until
/// the backups fit the size cap.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn prune(backup_root: &Path, now: SystemTime) -> Result<(), FileError> {
    let projects = match fs::read_dir(backup_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_error(&backup_root.to_string_lossy(), &error)),
    };
    let mut batches: Vec<(SystemTime, PathBuf, u64)> = Vec::new();
    for project in projects {
        let project = project.map_err(|error| io_error(&backup_root.to_string_lossy(), &error))?;
        let path = project.path();
        if path.is_dir() {
            batches.extend(read_batches(&path)?);
        }
    }
    // Oldest first, so both passes drop from the front.
    batches.sort();
    let kept_bytes: u64 = batches.iter().map(|(_, _, bytes)| bytes).sum();
    let mut kept_bytes = kept_bytes;
    for (time, batch, bytes) in &batches {
        let expired = now
            .duration_since(*time)
            .is_ok_and(|age| age > BACKUP_RETENTION);
        if expired || kept_bytes > BACKUP_TOTAL_CAP {
            remove_dir_all(batch)?;
            kept_bytes = kept_bytes.saturating_sub(*bytes);
        }
    }
    Ok(())
}

/// `BACKUP_DIR/<snapshot stem>/<yyyyMMdd-HHmmss>/<rel>.<side>`
fn target_path(
    backup_root: &Path,
    snapshot_stem: &str,
    rel: &RelPath,
    side: Side,
    now: SystemTime,
) -> Result<PathBuf, FileError> {
    Ok(backup_root
        .join(snapshot_stem)
        .join(stamp(now))
        .join(format!("{}.{}", rel.as_str(), side_suffix(side))))
}

fn side_suffix(side: Side) -> &'static str {
    match side {
        Side::Local => "local",
        Side::Remote => "remote",
    }
}

/// UTC, so the name of a batch does not change with the time zone or the
/// daylight saving transition a run may cross.
fn stamp(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    let clock = secs % 86_400;
    format!(
        "{year:04}{month:02}{day:02}-{:02}{:02}{:02}",
        clock / 3_600,
        clock % 3_600 / 60,
        clock % 60
    )
}

/// Days since 1970-01-01 to a proleptic Gregorian date.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

fn read_batches(project: &Path) -> Result<Vec<(SystemTime, PathBuf, u64)>, FileError> {
    let entries =
        fs::read_dir(project).map_err(|error| io_error(&project.to_string_lossy(), &error))?;
    let mut batches = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| io_error(&project.to_string_lossy(), &error))?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let time = fs::symlink_metadata(&path)
            .and_then(|meta| meta.modified())
            .map_err(|error| io_error(&path.to_string_lossy(), &error))?;
        let bytes = dir_bytes(&path)?;
        batches.push((time, path, bytes));
    }
    Ok(batches)
}

fn dir_bytes(path: &Path) -> Result<u64, FileError> {
    let mut total = 0u64;
    let entries = fs::read_dir(path).map_err(|error| io_error(&path.to_string_lossy(), &error))?;
    for entry in entries {
        let entry = entry.map_err(|error| io_error(&path.to_string_lossy(), &error))?;
        let meta = entry
            .metadata()
            .map_err(|error| io_error(&path.to_string_lossy(), &error))?;
        if meta.is_dir() {
            total += dir_bytes(&entry.path())?;
        } else if meta.is_file() {
            total += meta.len();
        }
    }
    Ok(total)
}

fn remove_dir_all(path: &Path) -> Result<(), FileError> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        // Another window finished a run and pruned this batch first.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error(&path.to_string_lossy(), &error)),
    }
}

/// Where the interface reveals a copy, relative to the backup directory.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn relative_to_backup(backup_root: &Path, saved: &Path) -> Option<PathBuf> {
    saved.strip_prefix(backup_root).ok().map(Into::into)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Duration;

    use super::*;

    const STEM: &str = "0123456789abcdef__src_0123456789ab";
    const DAY: Duration = Duration::from_secs(86_400);
    const MIB: usize = 1024 * 1024;

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    fn rel(key: &str) -> RelPath {
        RelPath::from_remote(key).unwrap()
    }

    fn batches(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_local_file_is_copied_under_the_batch_and_suffixed_by_side() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("notes.md");
        fs::write(&source, "first").unwrap();
        let root = dir.path().join("backups");
        // 2026-01-06 12:09:10 UTC
        let now = at(1_767_701_350);

        let outcome = backup_local(
            &source,
            &root,
            STEM,
            &rel("docs/notes.md"),
            Side::Local,
            now,
        )
        .unwrap();

        let expected = root
            .join(STEM)
            .join("20260106-120910")
            .join("docs/notes.md.local");
        assert_eq!(outcome, BackupOutcome::Saved(expected.clone()));
        assert_eq!(fs::read_to_string(&expected).unwrap(), "first");
    }

    #[test]
    fn bytes_are_written_with_the_remote_suffix_in_a_nested_directory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("backups");

        let outcome =
            backup_bytes(b"remote", &root, STEM, &rel("a/b.md"), Side::Remote, at(0)).unwrap();

        assert_eq!(
            outcome,
            BackupOutcome::Saved(
                root.join(STEM)
                    .join("19700101-000000")
                    .join("a/b.md.remote")
            )
        );
        assert_eq!(
            fs::read_to_string(
                root.join(STEM)
                    .join("19700101-000000")
                    .join("a/b.md.remote")
            )
            .unwrap(),
            "remote"
        );
    }

    #[test]
    fn the_stamp_covers_a_leap_day_and_the_end_of_a_year() {
        // 2024-02-29 23:59:59 UTC, then one second later.
        assert_eq!(stamp(at(1_709_251_199)), "20240229-235959");
        assert_eq!(stamp(at(1_709_251_200)), "20240301-000000");
        assert_eq!(stamp(at(1_735_689_599)), "20241231-235959");
        assert_eq!(stamp(at(1_735_689_600)), "20250101-000000");
        assert_eq!(stamp(at(951_782_400)), "20000229-000000");
    }

    #[test]
    fn a_file_over_the_cap_is_not_copied() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("big.bin");
        let file = fs::File::create(&source).unwrap();
        file.set_len(BACKUP_FILE_CAP + 1).unwrap();
        let root = dir.path().join("backups");

        let outcome =
            backup_local(&source, &root, STEM, &rel("big.bin"), Side::Local, at(0)).unwrap();

        assert_eq!(outcome, BackupOutcome::SkippedTooLarge);
        assert!(!root.exists());
    }

    #[test]
    fn a_file_at_the_cap_is_copied() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("edge.bin");
        fs::File::create(&source)
            .unwrap()
            .set_len(BACKUP_FILE_CAP)
            .unwrap();
        let root = dir.path().join("backups");

        let outcome =
            backup_local(&source, &root, STEM, &rel("edge.bin"), Side::Local, at(0)).unwrap();

        assert!(matches!(outcome, BackupOutcome::Saved(_)));
    }

    #[test]
    fn bytes_over_the_cap_are_not_written() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("backups");
        let bytes = vec![0u8; BACKUP_FILE_CAP as usize + 1];

        let outcome =
            backup_bytes(&bytes, &root, STEM, &rel("big.bin"), Side::Remote, at(0)).unwrap();

        assert_eq!(outcome, BackupOutcome::SkippedTooLarge);
        assert!(!root.exists());
    }

    #[test]
    fn a_batch_past_the_retention_is_removed_and_a_fresh_one_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("backups");
        let old = root.join(STEM).join("20200101-000000");
        let fresh = root.join(STEM).join("20260101-000000");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&fresh).unwrap();
        fs::write(old.join("a.md.local"), "old").unwrap();
        fs::write(fresh.join("a.md.local"), "new").unwrap();
        let now = UNIX_EPOCH + Duration::from_secs(1_767_701_350);
        set_mtime(&old, now - BACKUP_RETENTION - Duration::from_secs(60));
        set_mtime(&fresh, now - DAY);

        prune(&root, now).unwrap();

        assert!(!old.exists());
        assert!(fresh.exists());
    }

    #[test]
    fn a_batch_exactly_at_the_retention_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("backups");
        let edge = root.join(STEM).join("20260101-000000");
        fs::create_dir_all(&edge).unwrap();
        fs::write(edge.join("a.md.local"), "edge").unwrap();
        let now = UNIX_EPOCH + Duration::from_secs(1_767_701_350);
        set_mtime(&edge, now - BACKUP_RETENTION);

        prune(&root, now).unwrap();

        assert!(edge.exists());
    }

    #[test]
    fn the_oldest_batches_go_until_the_total_fits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("backups");
        let now = UNIX_EPOCH + Duration::from_secs(1_767_701_350);
        // Three batches of 400 MiB: two fit, three do not.
        for (name, age) in [
            ("20260101-000000", 3),
            ("20260102-000000", 2),
            ("20260103-000000", 1),
        ] {
            let batch = root.join(STEM).join(name);
            fs::create_dir_all(&batch).unwrap();
            let big = fs::File::create(batch.join("a.bin.local")).unwrap();
            big.set_len(400 * MIB as u64).unwrap();
            set_mtime(&batch, now - DAY * age);
        }

        prune(&root, now).unwrap();

        assert_eq!(
            batches(&root.join(STEM)),
            ["20260102-000000", "20260103-000000"]
        );
    }

    #[test]
    fn a_total_exactly_at_the_cap_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("backups");
        let now = UNIX_EPOCH + Duration::from_secs(1_767_701_350);
        for (name, mib) in [("20260101-000000", 512), ("20260102-000000", 512)] {
            let batch = root.join(STEM).join(name);
            fs::create_dir_all(&batch).unwrap();
            fs::File::create(batch.join("a.bin.local"))
                .unwrap()
                .set_len(mib * MIB as u64)
                .unwrap();
            set_mtime(&batch, now - DAY);
        }

        prune(&root, now).unwrap();

        assert_eq!(batches(&root.join(STEM)).len(), 2);
    }

    #[test]
    fn an_empty_or_missing_backup_directory_is_fine() {
        let dir = tempfile::tempdir().unwrap();

        prune(&dir.path().join("missing"), at(0)).unwrap();
        prune(dir.path(), at(0)).unwrap();
    }

    fn set_mtime(path: &Path, time: SystemTime) {
        fs::File::open(path).unwrap().set_modified(time).unwrap();
    }
}
