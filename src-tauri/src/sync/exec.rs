use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use ignore::WalkBuilder;
use opendal::Operator;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::{JoinSet, spawn_blocking};

use super::backup;
use super::ignore::IGNORE_FILE;
use super::params::{LWW_TOLERANCE_MS, SNAPSHOT_EVERY, STALE_TEMP_AGE, SYNC_TEMP_PREFIX};
use super::plan::{Action, Side};
use super::relpath::RelPath;
use super::remote::{self, Capabilities, WriteCondition, WriteMeta};
use super::scan::LocalEntry;
use super::state::{self, BaseRecord, Snapshot};
use crate::error::{FileError, FileErrorCode, io_error};
use crate::files::{self, AtomicWrite};

/// A path whose conflict this run decided.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverwrittenEntry {
    pub path: String,
    pub winner: Side,
    /// Relative to the application's backup directory, so the interface can
    /// reveal it without learning where that directory is.
    pub backup_rel_path: Option<String>,
}

#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunError {
    pub path: String,
    pub message: String,
}

/// What a run did, in the shape the status event carries.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    pub uploaded: u64,
    pub downloaded: u64,
    pub deleted_local: u64,
    pub deleted_remote: u64,
    pub overwritten: Vec<OverwrittenEntry>,
    pub skipped: Vec<SkippedRun>,
    /// Files the scan or the listing left out, which the plan left alone.
    pub plan_skipped: Vec<super::scan::Skipped>,
    pub retry_next_run: bool,
    pub downloaded_ignore_file: bool,
    pub cancelled: bool,
    pub errors: Vec<RunError>,
}

/// An item the run left for the next one, with the reason.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedRun {
    pub path: String,
    pub reason: SkipReasonRun,
}

#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReasonRun {
    /// The user saved the file again after the scan.
    LocalChanged,
    /// Another device wrote the remote object first.
    RemoteChanged,
    /// The run was cancelled before the item was reached.
    Cancelled,
    /// The file is gone or cannot be read, so there is nothing to send.
    Unreadable,
}

/// The version of a local file as the scan saw it, compared again under the
/// workspace lock before anything is replaced or removed.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalVersion {
    pub size: u64,
    pub mtime_ms: i64,
}

/// Called with the workspace lock held, right before a downloaded file is
/// moved into place. It lets a test rewrite the local file at the last
/// moment without a mock.
#[allow(dead_code, reason = "Wired in M1-B")]
pub type BeforeCommit = Arc<dyn Fn(&Path) + Send + Sync>;

/// Reports finished items as the run goes. It is called on the loop that
/// applies them, so it borrows what it reports to instead of owning it.
#[allow(dead_code, reason = "Wired in M1-B")]
pub type Progress<'a> = &'a (dyn Fn(usize, usize) + Send + Sync);

#[allow(dead_code, reason = "Wired in M1-B")]
pub struct ExecContext<'a> {
    pub op: &'a Operator,
    pub capabilities: Capabilities,
    pub root: &'a Path,
    /// The same lock the editor takes to save a file, so a download never
    /// replaces a file between a save and the next scan.
    pub workspace_files: Arc<std::sync::Mutex<()>>,
    pub snapshot: &'a mut Snapshot,
    pub state_dir: &'a Path,
    pub backup_root: &'a Path,
    pub snapshot_stem: &'a str,
    pub device_id: &'a str,
    pub cancel: Arc<AtomicBool>,
    pub progress: Progress<'a>,
    pub concurrency: usize,
    pub before_commit_hook: Option<BeforeCommit>,
}

/// Where the scan found the local side of a path.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone, Debug)]
pub enum LocalSide {
    Present(LocalEntry),
    #[allow(dead_code, reason = "Wired in M1-B")]
    Absent,
}

/// The local listings the plan was made from, by path.
#[allow(dead_code, reason = "Wired in M1-B")]
pub type LocalIndex = BTreeMap<RelPath, LocalSide>;

/// Builds the index the executor compares against under the lock.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn local_index(local: &[LocalEntry]) -> LocalIndex {
    local
        .iter()
        .map(|entry| (entry.path.clone(), LocalSide::Present(entry.clone())))
        .collect()
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn random_hex() -> String {
    format!("{:016x}", rand::random::<u64>())
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn temp_path(root: &Path, rel: &RelPath) -> PathBuf {
    let parent = rel.parent().to_local(root);
    parent.join(format!("{SYNC_TEMP_PREFIX}{}", random_hex()))
}

/// The version of a local file right now, or `None` when it is absent.
#[allow(dead_code, reason = "Wired in M1-B")]
fn local_version(path: &Path) -> io::Result<Option<LocalVersion>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(LocalVersion {
            size: meta.len(),
            mtime_ms: modified_ms(&meta),
        })),
        Ok(_) => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn modified_ms(meta: &fs::Metadata) -> i64 {
    let Ok(modified) = meta.modified() else {
        return 0;
    };
    match modified.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn io_failed(path: &Path, error: &io::Error) -> FileError {
    io_error(&path.to_string_lossy(), error)
}

/// The scan's version of a local file, or `None` when the scan did not see it.
#[allow(dead_code, reason = "Wired in M1-B")]
fn scanned_version(local: &LocalIndex, path: &RelPath) -> Option<LocalVersion> {
    match local.get(path) {
        Some(LocalSide::Present(entry)) => Some(LocalVersion {
            size: entry.size,
            mtime_ms: entry.mtime_ms,
        }),
        _ => None,
    }
}

/// Whether the local file is still the version the scan saw.
#[allow(dead_code, reason = "Wired in M1-B")]
fn still_scanned(local: &LocalIndex, path: &RelPath, abs: &Path) -> bool {
    match (scanned_version(local, path), local_version(abs)) {
        (Some(scanned), Ok(Some(now))) => scanned == now,
        (None, Ok(None)) => true,
        _ => false,
    }
}

/// Removes temporary files a crashed or killed run left behind. They sit in
/// the project tree under the built-in exclusions, so the walk that finds
/// them applies no rules: it only looks for the prefix.
#[allow(dead_code, reason = "Wired in M1-B")]
pub fn cleanup_stale_temps(root: &Path) -> Result<(), FileError> {
    let cutoff = SystemTime::now()
        .checked_sub(STALE_TEMP_AGE)
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let stale = stale_temps(root, cutoff)?;
    for path in stale {
        fs::remove_file(&path).map_err(|error| io_failed(&path, &error))?;
    }
    Ok(())
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn stale_temps(root: &Path, cutoff: SystemTime) -> Result<Vec<PathBuf>, FileError> {
    let mut builder = WalkBuilder::new(root);
    builder.standard_filters(false).follow_links(false);
    let mut stale = Vec::new();
    for item in builder.build() {
        let item = item.map_err(|error| scan_walk_failed(root, &error.to_string()))?;
        let Some(name) = item.file_name().to_str() else {
            continue;
        };
        if !is_temp_name(name) {
            continue;
        }
        // A file removed after the listing is not stale, it is gone.
        let Ok(meta) = item.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if modified < cutoff {
            stale.push(item.path().to_path_buf());
        }
    }
    Ok(stale)
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn is_temp_name(name: &str) -> bool {
    name.starts_with(SYNC_TEMP_PREFIX)
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn scan_walk_failed(root: &Path, detail: &str) -> FileError {
    FileError::new(
        FileErrorCode::Unknown,
        format!("cannot walk {}: {detail}", root.display()),
        true,
    )
}

/// What one action came to. The snapshot is only changed by the loop that
/// collects these, never by a task that is still transferring.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Debug)]
enum ItemResult {
    /// Both sides now hold this content, which the record describes.
    #[allow(dead_code, reason = "Wired in M1-B")]
    InSync(BaseRecord),
    /// The content already matches; only the local version in the record is stale.
    #[allow(dead_code, reason = "Wired in M1-B")]
    Adopt(LocalVersion),
    /// The path no longer has a snapshot record.
    Removed,
    /// The action was left for a later run.
    Deferred(Deferred),
    /// The action could not be done.
    #[allow(dead_code, reason = "Wired in M1-B")]
    Failed(RunError),
}

/// Why an action was left for a later run.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Debug)]
enum Deferred {
    /// The local file changed after the scan, so replacing it would undo a save.
    LocalChanged,
    /// Another device wrote the remote object first.
    #[allow(dead_code, reason = "Wired in M1-B")]
    RemoteChanged,
    /// The run was cancelled before the item was reached.
    Cancelled,
}

/// Everything a task needs while it transfers. It owns its data, so a task
/// can outlive the borrow of the plan item it was started from.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Clone)]
struct Transfer {
    commit: Arc<Commit>,
    op: Operator,
    capabilities: Capabilities,
    root: PathBuf,
    backup_root: PathBuf,
    snapshot_stem: String,
    device_id: String,
    cancel: Arc<AtomicBool>,
    now: SystemTime,
}

/// The state a task may touch only under the workspace lock.
#[allow(dead_code, reason = "Wired in M1-B")]
struct Commit {
    workspace_files: Arc<std::sync::Mutex<()>>,
    before_commit_hook: Option<BeforeCommit>,
    local: LocalIndex,
}

/// What a transfer did, besides the snapshot record.
#[allow(dead_code, reason = "Wired in M1-B")]
#[derive(Debug, Default)]
struct Tally {
    uploaded: bool,
    downloaded: bool,
    deleted_local: bool,
    deleted_remote: bool,
    /// The downloaded file holds the ignore rules, so the next run sees new ones.
    ignore_file: bool,
    /// Set when a conflict decided against one side, which was backed up.
    overwritten: Option<OverwrittenEntry>,
}

/// The outcome of an item, paired with the path it belongs to.
#[allow(dead_code, reason = "Wired in M1-B")]
struct Done {
    path: RelPath,
    result: ItemResult,
    tally: Tally,
}

impl Done {
    #[allow(dead_code, reason = "Wired in M1-B")]
    fn new(path: RelPath, result: ItemResult) -> Self {
        Self {
            path,
            result,
            tally: Tally::default(),
        }
    }
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn is_snapshot_only(action: &&Action) -> bool {
    matches!(action, Action::Adopt { .. } | Action::Forget { .. })
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn is_transfer(action: &&Action) -> bool {
    matches!(
        action,
        Action::Upload { .. } | Action::Download { .. } | Action::Resolve { .. }
    )
}

#[allow(dead_code, reason = "Wired in M1-B")]
fn is_deletion(action: &&Action) -> bool {
    matches!(
        action,
        Action::DeleteLocal { .. } | Action::DeleteRemote { .. }
    )
}

/// Runs the plan. Transfers run with bounded concurrency while the snapshot
/// is only touched between items, so a cancelled run keeps what finished.
#[allow(dead_code, reason = "Wired in M1-B")]
pub async fn execute(
    ctx: ExecContext<'_>,
    local: &[LocalEntry],
    plan: &[Action],
    plan_skipped: &[super::scan::Skipped],
) -> Result<RunOutcome, FileError> {
    cleanup_stale_temps(ctx.root)?;
    let ExecContext {
        op,
        capabilities,
        root,
        workspace_files,
        snapshot,
        state_dir,
        backup_root,
        snapshot_stem,
        device_id,
        cancel,
        progress,
        concurrency,
        before_commit_hook,
    } = ctx;
    let commit = Arc::new(Commit {
        workspace_files,
        before_commit_hook,
        local: local_index(local),
    });
    let transfer = Arc::new(Transfer {
        commit: commit.clone(),
        op: op.clone(),
        capabilities,
        root: root.to_path_buf(),
        backup_root: backup_root.to_path_buf(),
        snapshot_stem: snapshot_stem.to_owned(),
        device_id: device_id.to_owned(),
        cancel: cancel.clone(),
        now: SystemTime::now(),
    });
    let total = plan.len();
    let mut outcome = RunOutcome {
        plan_skipped: plan_skipped.to_vec(),
        ..RunOutcome::default()
    };
    let mut done = 0usize;
    for action in plan.iter().filter(is_snapshot_only) {
        if cancel.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            return Ok(outcome);
        }
        apply(
            snapshot,
            &mut outcome,
            snapshot_action(action, &commit.local),
        );
        done += 1;
        progress(done, total);
        if done.is_multiple_of(SNAPSHOT_EVERY) {
            state::save(state_dir, snapshot)?;
        }
    }
    let concurrency = concurrency.max(1);
    let semaphore = Arc::new(Semaphore::new(concurrency));
    let mut running: JoinSet<Done> = JoinSet::new();
    let mut pending = plan.iter().filter(is_transfer).peekable();
    while pending.peek().is_some() && !cancel.load(Ordering::Relaxed) {
        let permit = semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|error| run_failed(&error.to_string()))?;
        let action = pending.next().unwrap();
        running.spawn(run_transfer(
            transfer.clone(),
            commit.clone(),
            action.clone(),
            permit,
        ));
    }
    while let Some(joined) = running.join_next().await {
        let item = joined.map_err(|error| run_failed(&error.to_string()))?;
        apply(snapshot, &mut outcome, item);
        done += 1;
        progress(done, total);
        if done.is_multiple_of(SNAPSHOT_EVERY) {
            state::save(state_dir, snapshot)?;
        }
    }
    for action in plan.iter().filter(is_deletion) {
        if cancel.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            return Ok(outcome);
        }
        apply(
            snapshot,
            &mut outcome,
            run_deletion(&transfer, action).await,
        );
        done += 1;
        progress(done, total);
        if done.is_multiple_of(SNAPSHOT_EVERY) {
            state::save(state_dir, snapshot)?;
        }
    }
    Ok(outcome)
}

/// Reports a task that panicked, so the run ends with an error instead of
/// hanging on a result that never comes.
#[allow(dead_code, reason = "Wired in M1-B")]
fn run_failed(message: &str) -> FileError {
    FileError::new(
        FileErrorCode::Unknown,
        format!("a sync task did not finish: {message}"),
        true,
    )
}

/// `Adopt` keeps the content and refreshes the local version in the record.
/// `Forget` drops a record whose file is gone from both sides.
#[allow(dead_code, reason = "Wired in M1-B")]
fn snapshot_action(action: &Action, local: &LocalIndex) -> Done {
    let path = action.path().clone();
    match action {
        Action::Adopt { .. } => match local.get(&path) {
            Some(LocalSide::Present(entry)) => Done {
                path,
                result: ItemResult::Adopt(LocalVersion {
                    size: entry.size,
                    mtime_ms: entry.mtime_ms,
                }),
                tally: Tally::default(),
            },
            _ => Done::new(path, ItemResult::Deferred(Deferred::LocalChanged)),
        },
        _ => Done::new(path, ItemResult::Removed),
    }
}

/// Folds one finished item into the snapshot and the counters. The only
/// place the snapshot changes during a run.
#[allow(dead_code, reason = "Wired in M1-B")]
fn apply(snapshot: &mut Snapshot, outcome: &mut RunOutcome, item: Done) {
    let Done {
        path,
        result,
        tally,
    } = item;
    outcome.uploaded += u64::from(tally.uploaded);
    outcome.downloaded += u64::from(tally.downloaded);
    outcome.deleted_local += u64::from(tally.deleted_local);
    outcome.deleted_remote += u64::from(tally.deleted_remote);
    outcome.downloaded_ignore_file |= tally.ignore_file;
    outcome.overwritten.extend(tally.overwritten);
    match result {
        ItemResult::InSync(record) => {
            snapshot.files.insert(path, record);
        }
        ItemResult::Adopt(local) => {
            if let Some(record) = snapshot.files.get_mut(&path) {
                record.size = local.size;
                record.mtime_ms = local.mtime_ms;
            }
        }
        ItemResult::Removed => {
            snapshot.files.remove(&path);
        }
        ItemResult::Deferred(reason) => outcome.skipped.push(SkippedRun {
            path: path.as_str().to_owned(),
            reason: match reason {
                Deferred::LocalChanged => SkipReasonRun::LocalChanged,
                Deferred::RemoteChanged => SkipReasonRun::RemoteChanged,
                Deferred::Cancelled => SkipReasonRun::Cancelled,
            },
        }),
        ItemResult::Failed(error) => outcome.errors.push(error),
    }
}

/// The body of one transfer task. It owns the permit until it returns, so
/// no more than `concurrency` transfers are ever in flight.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn run_transfer(
    transfer: Arc<Transfer>,
    commit: Arc<Commit>,
    action: Action,
    permit: OwnedSemaphorePermit,
) -> Done {
    let path = action.path().clone();
    if transfer.cancel.load(Ordering::Relaxed) {
        return Done::new(path, ItemResult::Deferred(Deferred::Cancelled));
    }
    let done = match action {
        Action::Upload {
            if_match,
            create_only,
            ..
        } => {
            let result = upload(&transfer, &path, if_match, create_only).await;
            let tally = Tally {
                uploaded: matches!(result, ItemResult::InSync(_)),
                ..Tally::default()
            };
            Done {
                path,
                result,
                tally,
            }
        }
        Action::Download { .. } => {
            let result = download(&transfer, &commit, &path).await;
            let synced = matches!(result, ItemResult::InSync(_));
            let tally = Tally {
                downloaded: synced,
                ignore_file: synced && path.file_name() == IGNORE_FILE,
                ..Tally::default()
            };
            Done {
                path,
                result,
                tally,
            }
        }
        Action::Resolve { winner, .. } => resolve(&transfer, &commit, &path, winner).await,
        _ => {
            let error = run_error(&path, "the plan asked for an action that is not a transfer");
            Done::new(path, ItemResult::Failed(error))
        }
    };
    drop(permit);
    done
}

/// A failure of one item, recorded with the path it concerns.
#[allow(dead_code, reason = "Wired in M1-B")]
fn run_error(path: &RelPath, message: &str) -> RunError {
    RunError {
        path: path.as_str().to_owned(),
        message: message.to_owned(),
    }
}

/// Turns a remote error into the item result the plan needs: a condition
/// failure is not an error, it asks for another run.
#[allow(dead_code, reason = "Wired in M1-B")]
fn item_failed(path: &RelPath, error: FileError) -> ItemResult {
    if error.code == FileErrorCode::ConditionFailed {
        return ItemResult::Deferred(Deferred::RemoteChanged);
    }
    ItemResult::Failed(RunError {
        path: path.as_str().to_owned(),
        message: error.message,
    })
}

#[allow(dead_code, reason = "Wired in M1-B")]
async fn upload(
    transfer: &Transfer,
    path: &RelPath,
    if_match: Option<String>,
    create_only: bool,
) -> ItemResult {
    let local = path.to_local(&transfer.root);
    let version = match local_version(&local) {
        Ok(Some(version)) => version,
        Ok(None) => return deferred(Deferred::LocalChanged),
        Err(error) => return failed(path, &io_failed(&local, &error)),
    };
    let sha256 = match hash_local(&local) {
        Ok(sha256) => sha256,
        Err(error) => return failed(path, &error),
    };
    let meta = WriteMeta {
        sha256: sha256.clone(),
        mtime_ms: version.mtime_ms,
        device: transfer.device_id.clone(),
    };
    let cond = match (create_only, if_match) {
        (true, _) => WriteCondition::CreateOnly,
        (false, Some(tag)) => WriteCondition::Replace { if_match: tag },
        (false, None) => WriteCondition::Unconditional,
    };
    let stored = remote::write_from_file(
        &transfer.op,
        path,
        &local,
        version.size,
        &meta,
        cond,
        transfer.capabilities,
    )
    .await;
    let meta = match stored {
        Ok(Some(meta)) => meta,
        Ok(None) => {
            return failed(
                path,
                &FileError::new(
                    FileErrorCode::Unknown,
                    "the storage returned no metadata after the write",
                    true,
                ),
            );
        }
        Err(error) => return item_failed(path, error),
    };
    ItemResult::InSync(BaseRecord {
        size: version.size,
        mtime_ms: version.mtime_ms,
        sha256,
        remote_tag: meta.tag,
        remote_size: meta.size,
        remote_modified_ms: meta.modified_ms,
    })
}

/// The item could not be done; the run goes on with the others.
#[allow(dead_code, reason = "Wired in M1-B")]
fn failed(path: &RelPath, error: &FileError) -> ItemResult {
    ItemResult::Failed(RunError {
        path: path.as_str().to_owned(),
        message: error.message.clone(),
    })
}

/// The item is left for the next run.
#[allow(dead_code, reason = "Wired in M1-B")]
fn deferred(reason: Deferred) -> ItemResult {
    ItemResult::Deferred(reason)
}

/// The content hash of a local file, streamed.
#[allow(dead_code, reason = "Wired in M1-B")]
fn hash_local(local: &Path) -> Result<String, FileError> {
    let mut file = fs::File::open(local).map_err(|error| io_failed(local, &error))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| io_failed(local, &error))?;
        if read == 0 {
            return Ok(hex::encode(hasher.finalize()));
        }
        hasher.update(&buffer[..read]);
    }
}

#[allow(dead_code, reason = "Wired in M1-B")]
async fn download(transfer: &Transfer, commit: &Arc<Commit>, path: &RelPath) -> ItemResult {
    let target = path.to_local(&transfer.root);
    let tmp = temp_path(&transfer.root, path);
    if let Some(parent) = target.parent()
        && let Err(error) = fs::create_dir_all(parent)
    {
        return failed(path, &io_failed(parent, &error));
    }
    let sha256 = match remote::read_to_file(&transfer.op, path, &tmp).await {
        Ok(Some(sha256)) => sha256,
        Ok(None) => return deferred(Deferred::RemoteChanged),
        Err(error) => return item_failed(path, error),
    };
    let committed = commit_download(commit, path, &target, &tmp, sha256).await;
    if !matches!(committed, ItemResult::InSync(_)) {
        return committed;
    }
    let remote = match remote::stat_meta(&transfer.op, path).await {
        Ok(Some(remote)) => remote,
        Ok(None) => return deferred(Deferred::RemoteChanged),
        Err(error) => return item_failed(path, error),
    };
    let ItemResult::InSync(record) = committed else {
        unreachable!("checked above");
    };
    ItemResult::InSync(BaseRecord {
        remote_tag: remote.tag,
        remote_size: remote.size,
        remote_modified_ms: remote.modified_ms,
        ..record
    })
}

/// Moves a downloaded file into place. Runs under the workspace lock, which
/// is only held for this step and never while the network is in flight.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn commit_download(
    commit: &Arc<Commit>,
    path: &RelPath,
    target: &Path,
    tmp: &Path,
    sha256: String,
) -> ItemResult {
    let job = {
        let commit = commit.clone();
        let path = path.clone();
        let target = target.to_path_buf();
        let tmp = tmp.to_path_buf();
        move || {
            let _guard = commit
                .workspace_files
                .lock()
                .expect("workspace files poisoned");
            if let Some(hook) = &commit.before_commit_hook {
                hook(&target);
            }
            let mode = if commit.local.contains_key(&path) {
                AtomicWrite::Replace
            } else {
                AtomicWrite::CreateNew
            };
            let check = || {
                if still_scanned(&commit.local, &path, &target) {
                    Ok(())
                } else {
                    Err(FileError::new(
                        FileErrorCode::ExternalModification,
                        "the file was saved while it was downloaded",
                        true,
                    ))
                }
            };
            files::commit_temp_file(&tmp, &target, mode, check)
        }
    };
    let result = spawn_blocking(job).await;
    let error = match result {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(error),
        Err(error) => Some(run_failed(&error.to_string())),
    };
    // The lock is released here; a save that lands after the commit is seen
    // by the next scan, so the version is read again rather than remembered.
    let version = match &error {
        None => local_version(target),
        Some(_) => Ok(None),
    };
    match (error, version) {
        (None, Ok(Some(version))) => ItemResult::InSync(BaseRecord {
            size: version.size,
            mtime_ms: version.mtime_ms,
            sha256,
            remote_tag: None,
            remote_size: 0,
            remote_modified_ms: None,
        }),
        (None, _) | (_, Err(_)) => ItemResult::Deferred(Deferred::LocalChanged),
        (Some(error), _) => {
            let _ = fs::remove_file(tmp);
            if matches!(
                error.code,
                FileErrorCode::ExternalModification | FileErrorCode::PathExists
            ) {
                ItemResult::Deferred(Deferred::LocalChanged)
            } else {
                failed(path, &error)
            }
        }
    }
}

/// The remote side of a conflict: what a stat read, and the content hash if
/// it is known without a download.
#[allow(dead_code, reason = "Wired in M1-B")]
struct RemoteSide {
    meta: remote::RemoteMeta,
    sha256: Option<String>,
    /// Set when the content was downloaded to learn its hash.
    #[allow(dead_code, reason = "Wired in M1-B")]
    tmp: Option<PathBuf>,
}

#[allow(dead_code, reason = "Wired in M1-B")]
async fn stat_remote(transfer: &Transfer, path: &RelPath) -> Result<RemoteSide, ItemResult> {
    let meta = match remote::stat_meta(&transfer.op, path).await {
        Ok(Some(meta)) => meta,
        Ok(None) => return Err(deferred(Deferred::RemoteChanged)),
        Err(error) => return Err(item_failed(path, error)),
    };
    Ok(RemoteSide {
        sha256: meta.sha256.clone(),
        meta,
        tmp: None,
    })
}

/// Time the LWW rule compares, or `None` when the remote states none.
#[allow(dead_code, reason = "Wired in M1-B")]
fn remote_time(meta: &remote::RemoteMeta) -> Option<i64> {
    meta.mtime_ms.or(meta.modified_ms)
}

/// The side whose content survives. Modification times decide when both are
/// known and far enough apart; otherwise the larger hash wins, so every
/// device picks the same side without a clock to agree on.
#[allow(dead_code, reason = "Wired in M1-B")]
fn lww_winner(local_ms: i64, local_sha256: &str, remote: &RemoteSide) -> Side {
    let Some(remote_ms) = remote_time(&remote.meta) else {
        return by_hash(local_sha256, remote);
    };
    if local_ms.abs_diff(remote_ms) > LWW_TOLERANCE_MS as u64 {
        return if local_ms > remote_ms {
            Side::Local
        } else {
            Side::Remote
        };
    }
    by_hash(local_sha256, remote)
}

/// The larger hash wins, which every device agrees on without a clock.
#[allow(dead_code, reason = "Wired in M1-B")]
fn by_hash(local_sha256: &str, remote: &RemoteSide) -> Side {
    if local_sha256 > remote.sha256.as_deref().unwrap_or("") {
        Side::Local
    } else {
        Side::Remote
    }
}

/// Decides a path both sides changed. The losing content is copied to the
/// backup directory before it is replaced.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn resolve(
    transfer: &Transfer,
    commit: &Arc<Commit>,
    path: &RelPath,
    winner: Option<Side>,
) -> Done {
    let local = path.to_local(&transfer.root);
    let version = match local_version(&local) {
        Ok(Some(version)) => version,
        Ok(None) => {
            return Done::new(path.clone(), ItemResult::Deferred(Deferred::LocalChanged));
        }
        Err(error) => return Done::new(path.clone(), failed(path, &io_failed(&local, &error))),
    };
    let mut remote = match stat_remote(transfer, path).await {
        Ok(remote) => remote,
        Err(result) => return Done::new(path.clone(), result),
    };
    let local_sha256 = match hash_local(&local) {
        Ok(hash) => hash,
        Err(error) => return Done::new(path.clone(), failed(path, &error)),
    };
    if remote.sha256.is_none() {
        let tmp = temp_path(&transfer.root, path);
        match remote::read_to_file(&transfer.op, path, &tmp).await {
            Ok(Some(hash)) => {
                remote.sha256 = Some(hash);
                remote.tmp = Some(tmp);
            }
            Ok(None) => return Done::new(path.clone(), deferred(Deferred::RemoteChanged)),
            Err(error) => return Done::new(path.clone(), item_failed(path, error)),
        }
    }
    if remote.sha256.as_deref() == Some(local_sha256.as_str()) {
        if let Some(tmp) = remote.tmp {
            let _ = fs::remove_file(&tmp);
        }
        return Done {
            path: path.clone(),
            result: ItemResult::Adopt(version),
            tally: Tally::default(),
        };
    }
    let side = winner.unwrap_or_else(|| lww_winner(version.mtime_ms, &local_sha256, &remote));
    match side {
        Side::Local => overwrite_remote(transfer, path, &remote).await,
        Side::Remote => overwrite_local(transfer, commit, path, &local, &remote).await,
    }
}

/// Copies the losing content to the backup directory. A file the run already
/// downloaded is moved there; one it has not is fetched first.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn backup_remote(
    transfer: &Transfer,
    path: &RelPath,
    remote: &RemoteSide,
) -> Result<Option<OverwrittenEntry>, ItemResult> {
    let owned = match remote.tmp.clone() {
        Some(tmp) => tmp,
        None => {
            let tmp = temp_path(&transfer.root, path);
            match remote::read_to_file(&transfer.op, path, &tmp).await {
                Ok(Some(_)) => tmp,
                Ok(None) => return Err(deferred(Deferred::RemoteChanged)),
                Err(error) => return Err(item_failed(path, error)),
            }
        }
    };
    let outcome = backup::backup_local(
        &owned,
        &transfer.backup_root,
        &transfer.snapshot_stem,
        path,
        Side::Remote,
        transfer.now,
    );
    // The temporary file is only a staging copy; the object stays remote
    // until the replacement upload succeeds.
    let _ = fs::remove_file(&owned);
    match outcome {
        Ok(backup::BackupOutcome::Saved(saved)) => Ok(Some(OverwrittenEntry {
            path: path.as_str().to_owned(),
            winner: Side::Local,
            backup_rel_path: backup::relative_to_backup(&transfer.backup_root, &saved)
                .map(|rel| rel.to_string_lossy().into_owned()),
        })),
        Ok(backup::BackupOutcome::SkippedTooLarge) => Ok(None),
        Err(error) => Err(failed(path, &error)),
    }
}

/// The local version wins: the remote content is backed up, then replaced
/// under the tag the stat read, so a write that landed in between is seen.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn overwrite_remote(transfer: &Transfer, path: &RelPath, remote: &RemoteSide) -> Done {
    let overwritten = match backup_remote(transfer, path, remote).await {
        Ok(entry) => entry,
        Err(result) => return Done::new(path.clone(), result),
    };
    let if_match = remote.meta.tag.clone();
    let uploaded = upload(transfer, path, if_match, false).await;
    let tally = Tally {
        uploaded: matches!(uploaded, ItemResult::InSync(_)),
        overwritten,
        ..Tally::default()
    };
    Done {
        path: path.clone(),
        result: uploaded,
        tally,
    }
}

/// The remote version wins: the local file is backed up, then replaced by
/// the downloaded content under the workspace lock.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn overwrite_local(
    transfer: &Transfer,
    commit: &Arc<Commit>,
    path: &RelPath,
    local: &Path,
    remote: &RemoteSide,
) -> Done {
    let backup = match backup::backup_local(
        local,
        &transfer.backup_root,
        &transfer.snapshot_stem,
        path,
        Side::Local,
        transfer.now,
    ) {
        Ok(backup::BackupOutcome::Saved(saved)) => {
            backup::relative_to_backup(&transfer.backup_root, &saved)
                .map(|rel| rel.to_string_lossy().into_owned())
        }
        // Too large to keep a copy of, which the entry reports by leaving
        // the backup path empty.
        Ok(backup::BackupOutcome::SkippedTooLarge) => None,
        Err(error) => return Done::new(path.clone(), failed(path, &error)),
    };
    let tmp = match remote.tmp.clone() {
        Some(tmp) => tmp,
        None => {
            let tmp = temp_path(&transfer.root, path);
            match remote::read_to_file(&transfer.op, path, &tmp).await {
                Ok(Some(_)) => tmp,
                Ok(None) => return Done::new(path.clone(), deferred(Deferred::RemoteChanged)),
                Err(error) => return Done::new(path.clone(), item_failed(path, error)),
            }
        }
    };
    let sha256 = remote.sha256.clone().unwrap_or_default();
    let result = commit_download(commit, path, local, &tmp, sha256).await;
    if !matches!(result, ItemResult::InSync(_)) {
        return Done::new(path.clone(), result);
    }
    let remote_meta = match remote::stat_meta(&transfer.op, path).await {
        Ok(Some(meta)) => meta,
        Ok(None) => return Done::new(path.clone(), deferred(Deferred::RemoteChanged)),
        Err(error) => return Done::new(path.clone(), item_failed(path, error)),
    };
    let ItemResult::InSync(record) = result else {
        unreachable!("checked above");
    };
    Done {
        path: path.clone(),
        result: ItemResult::InSync(BaseRecord {
            remote_tag: remote_meta.tag,
            remote_size: remote_meta.size,
            remote_modified_ms: remote_meta.modified_ms,
            ..record
        }),
        tally: Tally {
            downloaded: true,
            overwritten: Some(OverwrittenEntry {
                path: path.as_str().to_owned(),
                winner: Side::Remote,
                backup_rel_path: backup,
            }),
            ..Tally::default()
        },
    }
}

/// One deletion. Deletions run one after another, after every transfer.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn run_deletion(transfer: &Transfer, action: &Action) -> Done {
    let path = action.path().clone();
    let result = match action {
        Action::DeleteLocal { .. } => delete_local(transfer, &path).await,
        Action::DeleteRemote { if_match, .. } => delete_remote(transfer, &path, if_match).await,
        _ => ItemResult::Failed(run_error(
            &path,
            "the plan asked for a deletion that is not one",
        )),
    };
    let tally = Tally {
        deleted_local: matches!(action, Action::DeleteLocal { .. })
            && matches!(result, ItemResult::Removed),
        deleted_remote: matches!(action, Action::DeleteRemote { .. })
            && matches!(result, ItemResult::Removed),
        ..Tally::default()
    };
    Done {
        path,
        result,
        tally,
    }
}

/// Moves the local file to the trash, but only if it is still the version
/// the scan saw. The workspace lock is held for the check and the removal.
#[allow(dead_code, reason = "Wired in M1-B")]
async fn delete_local(transfer: &Transfer, path: &RelPath) -> ItemResult {
    let commit = transfer.commit.clone();
    let path_in_job = path.clone();
    let target = path.to_local(&transfer.root);
    let job = move || {
        let path = path_in_job;
        let _guard = commit
            .workspace_files
            .lock()
            .expect("workspace files poisoned");
        if !still_scanned(&commit.local, &path, &target) {
            return Ok(ItemResult::Deferred(Deferred::LocalChanged));
        }
        match trash::delete(&target) {
            Ok(()) => Ok(ItemResult::Removed),
            Err(error) => Err(io_error(
                &target.to_string_lossy(),
                &std::io::Error::other(error),
            )),
        }
    };
    match spawn_blocking(job).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => failed(path, &error),
        Err(error) => failed(path, &run_failed(&error.to_string())),
    }
}

#[allow(dead_code, reason = "Wired in M1-B")]
async fn delete_remote(
    transfer: &Transfer,
    path: &RelPath,
    if_match: &Option<String>,
) -> ItemResult {
    let if_match = if_match.as_deref();
    match remote::delete(&transfer.op, path, if_match, transfer.capabilities).await {
        Ok(_) => ItemResult::Removed,
        Err(error) => item_failed(path, error),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use opendal::services::Memory;

    use super::*;

    fn rel(key: &str) -> RelPath {
        RelPath::from_remote(key).unwrap()
    }

    fn write(root: &Path, name: &str, body: &str) -> PathBuf {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, body).unwrap();
        path
    }

    fn side(mtime_ms: Option<i64>, modified_ms: Option<i64>, sha256: &str) -> RemoteSide {
        RemoteSide {
            meta: remote::RemoteMeta {
                tag: Some("\"tag\"".into()),
                size: 1,
                modified_ms,
                sha256: None,
                mtime_ms,
                device: None,
            },
            sha256: Some(sha256.into()),
            tmp: None,
        }
    }

    #[test]
    fn the_newer_modification_time_wins_when_the_times_are_far_apart() {
        assert_eq!(
            lww_winner(10_000, "a", &side(Some(1_000), None, "b")),
            Side::Local
        );
        assert_eq!(
            lww_winner(1_000, "a", &side(Some(10_000), None, "b")),
            Side::Remote
        );
    }

    #[test]
    fn the_larger_hash_wins_within_the_tolerance_or_without_a_remote_time() {
        assert_eq!(
            lww_winner(3_000, "a", &side(Some(2_000), None, "b")),
            Side::Remote
        );
        assert_eq!(
            lww_winner(3_000, "b", &side(Some(2_000), None, "a")),
            Side::Local
        );
        assert_eq!(lww_winner(3_000, "b", &side(None, None, "a")), Side::Local);
        assert_eq!(lww_winner(3_000, "a", &side(None, None, "b")), Side::Remote);
    }

    #[test]
    fn the_remote_falls_back_to_the_storage_time_when_it_states_no_mtime() {
        assert_eq!(
            lww_winner(10_000, "a", &side(None, Some(1_000), "b")),
            Side::Local
        );
        assert_eq!(
            lww_winner(1_000, "a", &side(None, Some(10_000), "b")),
            Side::Remote
        );
    }

    #[tokio::test]
    async fn a_download_replaces_the_file_only_when_it_is_still_the_scanned_version() {
        let dir = tempfile::tempdir().unwrap();
        let target = write(dir.path(), "notes.md", "remote");
        let path = rel("notes.md");
        let scanned = local_index(&[LocalEntry {
            path: path.clone(),
            size: 6,
            mtime_ms: modified_of(&target),
            sha256: None,
        }]);
        let commit = Arc::new(Commit {
            workspace_files: Arc::new(std::sync::Mutex::new(())),
            before_commit_hook: None,
            local: scanned,
        });
        let op = Operator::new(Memory::default()).unwrap();
        op.write("notes.md", "from the remote").await.unwrap();
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");
        remote::read_to_file(&op, &path, &tmp).await.unwrap();

        let result = commit_download(&commit, &path, &target, &tmp, "hash".into()).await;

        assert!(matches!(result, ItemResult::InSync(_)));
        assert_eq!(fs::read_to_string(&target).unwrap(), "from the remote");
        assert!(!tmp.exists());
    }

    #[tokio::test]
    async fn a_download_leaves_the_file_alone_when_it_was_saved_meanwhile() {
        let dir = tempfile::tempdir().unwrap();
        let target = write(dir.path(), "notes.md", "remote");
        let scanned_mtime = modified_of(&target) - 10_000;
        let path = rel("notes.md");
        let scanned = local_index(&[LocalEntry {
            path: path.clone(),
            size: 6,
            mtime_ms: scanned_mtime,
            sha256: None,
        }]);
        let hook: BeforeCommit = Arc::new(|target: &Path| {
            fs::write(target, "saved by the user").unwrap();
        });
        let commit = Arc::new(Commit {
            workspace_files: Arc::new(std::sync::Mutex::new(())),
            before_commit_hook: Some(hook),
            local: scanned,
        });
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&tmp, "from the remote").unwrap();

        let result = commit_download(&commit, &path, &target, &tmp, "hash".into()).await;

        assert!(matches!(
            result,
            ItemResult::Deferred(Deferred::LocalChanged)
        ));
        assert_eq!(fs::read_to_string(&target).unwrap(), "saved by the user");
        assert!(!tmp.exists(), "the temporary file is removed");
    }

    #[tokio::test]
    async fn a_download_of_a_new_file_uses_an_exclusive_rename() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("new.md");
        let path = rel("new.md");
        let commit = Arc::new(Commit {
            workspace_files: Arc::new(std::sync::Mutex::new(())),
            before_commit_hook: None,
            local: local_index(&[]),
        });
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&tmp, "fresh").unwrap();

        let result = commit_download(&commit, &path, &target, &tmp, "hash".into()).await;

        assert!(matches!(result, ItemResult::InSync(_)));
        assert_eq!(fs::read_to_string(&target).unwrap(), "fresh");
    }

    #[tokio::test]
    async fn a_download_of_a_new_file_gives_way_to_one_created_meanwhile() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("new.md");
        let path = rel("new.md");
        let hook: BeforeCommit = Arc::new(|target: &Path| {
            fs::write(target, "created by the user").unwrap();
        });
        let commit = Arc::new(Commit {
            workspace_files: Arc::new(std::sync::Mutex::new(())),
            before_commit_hook: Some(hook),
            local: local_index(&[]),
        });
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");
        fs::write(&tmp, "fresh").unwrap();

        let result = commit_download(&commit, &path, &target, &tmp, "hash".into()).await;

        assert!(matches!(
            result,
            ItemResult::Deferred(Deferred::LocalChanged)
        ));
        assert_eq!(fs::read_to_string(&target).unwrap(), "created by the user");
    }

    #[test]
    fn stale_temp_files_are_removed_and_fresh_ones_kept() {
        let dir = tempfile::tempdir().unwrap();
        let stale = write(dir.path(), "notes/.mivark-sync-tmp-0000000000000001", "old");
        let fresh = write(dir.path(), "notes/.mivark-sync-tmp-0000000000000002", "new");
        let keep = write(dir.path(), "notes/a.md", "keep");
        let old = SystemTime::now() - Duration::from_secs(2 * 60 * 60);
        fs::File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(old)
            .unwrap();

        cleanup_stale_temps(dir.path()).unwrap();

        assert!(!stale.exists());
        assert!(fresh.exists());
        assert!(keep.exists());
    }

    fn modified_of(path: &Path) -> i64 {
        modified_ms(&fs::symlink_metadata(path).unwrap())
    }
}
