use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

use crate::error::{FileError, FileErrorCode};

use super::config::SourceConfig;
use super::exec::{RunOutcome, SkipReasonRun};
use super::plan::{Side, SyncMode};
use super::relpath::RelPath;
use super::safety::SafetyVerdict;
use super::scan::SkipReason;
use super::{backup, exec, ignore, plan, remote, safety, scan, state};

/// Where a project stands with one source.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncState {
    #[default]
    Idle,
    Scanning,
    Transferring,
    AwaitingConfirm,
    Error,
    AuthRequired,
}

/// How far a run has got.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub done: usize,
    pub total: usize,
    pub bytes: u64,
}

/// One item the run left undone, with the reason.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSkipped {
    pub path: String,
    pub reason: SyncSkipReason,
}

/// A file the run overwrote, and where its former content was kept.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOverwritten {
    pub path: String,
    pub winner: Side,
    pub backup_rel_path: Option<String>,
}

/// The result of one finished run, as the status event reports it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRunSummary {
    /// Unix milliseconds, so the interface can format the time itself.
    pub finished_at_ms: i64,
    pub uploaded: u64,
    pub downloaded: u64,
    pub deleted_local: u64,
    pub deleted_remote: u64,
    /// What was left undone: files the scan or the listing skipped, and items
    /// the executor deferred to the next run.
    pub skipped: Vec<SyncSkipped>,
    pub overwritten: Vec<SyncOverwritten>,
    pub errors: Vec<SyncError>,
    /// Another run is needed, because an item was left to a condition failure.
    pub retry_next_run: bool,
}

/// Why one item failed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncError {
    pub path: String,
    pub message: String,
}

/// A deletion the run will not do without the user's consent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfirmRequest {
    pub job_id: String,
    pub root: String,
    pub source_id: String,
    pub delete_local: Vec<String>,
    pub delete_remote: Vec<String>,
}

/// What the interface shows for one project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncStatus {
    pub job_id: Option<String>,
    pub root: String,
    pub source_id: String,
    pub state: SyncState,
    pub progress: SyncProgress,
    /// The message of the failure, while the state is error or authRequired.
    pub last_error: Option<String>,
    /// The last run asked for another one, or downloaded new ignore rules.
    pub rerun: bool,
    pub last_run: Option<SyncRunSummary>,
}

/// One running job.
struct Job {
    root: String,
    cancel: Arc<AtomicBool>,
    /// Set while the job waits for the answer to its confirmation request.
    confirm: Option<oneshot::Sender<bool>>,
    pending_confirm: Option<SyncConfirmRequest>,
}

/// Keeps one job per project and source, and routes cancel and confirm
/// requests to it.
#[derive(Default)]
pub struct JobRegistry {
    jobs: std::sync::Mutex<HashMap<String, Job>>,
}

impl JobRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Job>> {
        self.jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Starts a job unless one already runs for this project and source.
    /// Returns its id, and the cancel flag the caller hands to the run.
    pub fn begin(&self, root: &str, _source_id: &str) -> Option<(String, Arc<AtomicBool>)> {
        let mut jobs = self.lock();
        if jobs.values().any(|job| job.root == root) {
            return None;
        }
        let job_id = new_job_id();
        let cancel = Arc::new(AtomicBool::new(false));
        jobs.insert(
            job_id.clone(),
            Job {
                root: root.to_owned(),
                cancel: cancel.clone(),
                confirm: None,
                pending_confirm: None,
            },
        );
        Some((job_id, cancel))
    }

    /// Arms the confirmation channel of a job and returns the side the job
    /// waits on. The channel is in place before this returns, so an answer
    /// that arrives right after can no longer be lost. A job that was
    /// cancelled while it was on its way here gets a channel that is already
    /// closed, which reads as a refusal.
    pub fn arm_confirm(&self, job_id: &str) -> Result<oneshot::Receiver<bool>, FileError> {
        let mut jobs = self.lock();
        let job = jobs.get_mut(job_id).ok_or_else(|| unknown_job(job_id))?;
        let (sender, answer) = oneshot::channel();
        job.confirm = Some(sender);
        // Dropping the sender closes the channel without an answer.
        if job.cancel.load(Ordering::Relaxed) {
            drop(job.confirm.take());
        }
        Ok(answer)
    }

    pub fn set_pending_confirm(&self, request: SyncConfirmRequest) {
        if let Some(job) = self.lock().get_mut(&request.job_id) {
            job.pending_confirm = Some(request);
        }
    }

    pub fn pending_confirms(&self) -> Vec<SyncConfirmRequest> {
        self.lock()
            .values()
            .filter_map(|job| job.pending_confirm.clone())
            .collect()
    }

    pub fn clear_pending_confirm(&self, job_id: &str) {
        if let Some(job) = self.lock().get_mut(job_id) {
            job.pending_confirm = None;
            job.confirm = None;
        }
    }

    /// Answers a confirmation request. `false` when no job waits for one.
    pub fn confirm(&self, job_id: &str, accept: bool) -> bool {
        let mut jobs = self.lock();
        let Some(job) = jobs.get_mut(job_id) else {
            return false;
        };
        job.pending_confirm = None;
        job.confirm
            .take()
            .is_some_and(|sender| sender.send(accept).is_ok())
    }

    pub fn cancel(&self, job_id: &str) -> bool {
        let sender = {
            let mut jobs = self.lock();
            let Some(job) = jobs.get_mut(job_id) else {
                return false;
            };
            job.cancel.store(true, Ordering::Relaxed);
            job.pending_confirm = None;
            job.confirm.take()
        };
        sender.is_none_or(|sender| sender.send(false).is_ok())
    }

    /// Forgets a finished job.
    pub fn finish(&self, job_id: &str) {
        self.lock().remove(job_id);
    }
}

fn new_job_id() -> String {
    format!(
        "job_{:016x}{:08x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_millis() as u64)
            .unwrap_or(0),
        rand::random::<u32>()
    )
}

fn unknown_job(job_id: &str) -> FileError {
    FileError::new(
        FileErrorCode::NotFound,
        format!("no sync job {job_id}"),
        false,
    )
}

/// Where a run keeps its state, all resolved by the caller.
#[derive(Clone)]
pub struct SyncPaths {
    /// The project directory, normalized.
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub backup_root: PathBuf,
    pub device_id: String,
}

/// What a run works with, resolved by the caller so the pipeline needs no
/// application handle: configuration, secret and capability are known here.
pub struct RunSpec {
    pub paths: SyncPaths,
    pub source: SourceConfig,
    /// The name of the project's directory on the remote, from the binding.
    pub remote_name: String,
    pub secret: String,
    pub mode: SyncMode,
    pub max_file_bytes: u64,
    pub concurrency: u8,
    pub workspace_files: Arc<std::sync::Mutex<()>>,
    pub cancel: Arc<AtomicBool>,
    /// Called with the workspace lock held right before a downloaded file is
    /// moved into place. The application leaves it unset; the integration
    /// tests use it to save a file at that moment.
    pub before_commit_hook: Option<exec::BeforeCommit>,
}

/// Everything the pipeline reports while it runs, in order.
pub trait RunEvents: Send + Sync {
    fn state(&self, state: SyncState);
    fn progress(&self, progress: SyncProgress);
    /// Asks for consent to delete. The answer says whether to go on.
    fn confirm(&self, request: SyncConfirmRequest) -> impl Future<Output = bool> + Send;
}

/// Runs one sync of one project against one source, from scan to backup
/// pruning. The snapshot is saved when the run ends, whatever it came to.
pub async fn run_sync_once<F>(
    job_id: &str,
    spec: RunSpec,
    events: &F,
) -> Result<RunOutcome, FileError>
where
    F: RunEvents,
{
    let RunSpec {
        paths,
        source,
        remote_name,
        secret,
        mode,
        max_file_bytes,
        concurrency,
        workspace_files,
        cancel,
        before_commit_hook,
    } = spec;
    let normalized_root = paths.root.to_string_lossy().into_owned();
    let snapshot_stem = state::snapshot_key(&normalized_root, &source.id);
    if !paths.root.exists() {
        return Err(abort_error(safety::AbortReason::LocalRootMissing));
    }
    events.state(SyncState::Scanning);
    let scan_root = paths.root.clone();
    let scan_cancel = cancel.clone();
    let snapshot = load_snapshot(&paths.state_dir, &normalized_root, &source.id)?;
    let (mut snapshot, scanned, rules) = tokio::task::spawn_blocking(move || {
        let rules = Arc::new(ignore::IgnoreRules::load(&scan_root));
        exec::cleanup_stale_temps(&scan_root, rules.clone())?;
        let scanned = scan::scan_with_rules(
            &scan_root,
            &snapshot,
            max_file_bytes,
            &scan_cancel,
            rules.clone(),
        )?;
        Ok::<_, FileError>((snapshot, scanned, rules))
    })
    .await
    .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), false))??;
    if scanned.cancelled {
        return Ok(RunOutcome {
            cancelled: true,
            ..RunOutcome::default()
        });
    }
    let mut capabilities = source
        .capabilities
        .map(remote::Capabilities::from)
        .unwrap_or_default();
    if source
        .webdav
        .as_ref()
        .is_some_and(|w| w.disable_depth_infinity)
    {
        capabilities.recursive_list = false;
    }
    let concurrency = source.concurrency(concurrency as usize);
    let op = remote::build_operator(&source, &remote_name, &secret, concurrency)?;
    let listed = remote::list(&op, &rules, capabilities.recursive_list)
        .await?
        .unwrap_or_default();
    // A prefix that does not exist is a first sync. It is not one when the
    // snapshot remembers files: the bucket may have been removed or renamed,
    // and planning would turn every tracked file into a local deletion.
    if listed.absent && !snapshot.files.is_empty() {
        return Err(FileError::new(
            FileErrorCode::NotFound,
            "the remote folder of this project is missing while files are tracked",
            true,
        ));
    }
    events.state(SyncState::Transferring);
    let plan = plan::plan(&scanned.entries, &listed.entries, &snapshot, mode);
    let plan = plan::withhold(
        plan,
        scanned
            .skipped
            .iter()
            .cloned()
            .chain(listed.skipped.iter().cloned()),
    );
    let verdict = safety::check(&plan, &snapshot, safety::local_root_state(&paths.root)?);
    let accepted = match verdict {
        SafetyVerdict::Proceed => true,
        SafetyVerdict::Abort(reason) => {
            return Err(abort_error(reason));
        }
        SafetyVerdict::NeedsConfirm {
            delete_local,
            delete_remote,
        } => {
            events.state(SyncState::AwaitingConfirm);
            events
                .confirm(confirm_request(
                    job_id,
                    &normalized_root,
                    &source.id,
                    delete_local,
                    delete_remote,
                ))
                .await
        }
    };
    if !accepted {
        // Nothing was changed, and the snapshot stays as it was loaded.
        return Ok(RunOutcome {
            cancelled: true,
            ..RunOutcome::default()
        });
    }
    events.state(SyncState::Transferring);
    let outcome = exec::execute(
        exec::ExecContext {
            op: &op,
            max_file_bytes,
            capabilities,
            root: &paths.root,
            workspace_files,
            snapshot: &mut snapshot,
            state_dir: &paths.state_dir,
            backup_root: &paths.backup_root,
            snapshot_stem: &snapshot_stem,
            device_id: &paths.device_id,
            cancel: cancel.clone(),
            progress: &|done, total, bytes| {
                events.progress(SyncProgress { done, total, bytes });
            },
            concurrency: concurrency.max(1),
            before_commit_hook,
        },
        &scanned.entries,
        &plan.actions,
        &plan.skipped,
    )
    .await?;
    state::save(&paths.state_dir, &snapshot)?;
    backup::prune(&paths.backup_root, SystemTime::now())?;
    Ok(outcome)
}

fn load_snapshot(
    state_dir: &Path,
    normalized_root: &str,
    source_id: &str,
) -> Result<state::Snapshot, FileError> {
    Ok(state::load(state_dir, normalized_root, source_id)?
        .unwrap_or_else(|| state::Snapshot::new(normalized_root, source_id)))
}

fn confirm_request(
    job_id: &str,
    root: &str,
    source_id: &str,
    delete_local: Vec<RelPath>,
    delete_remote: Vec<RelPath>,
) -> SyncConfirmRequest {
    let names = |paths: Vec<RelPath>| {
        paths
            .into_iter()
            .map(|path| path.as_str().to_owned())
            .collect()
    };
    SyncConfirmRequest {
        job_id: job_id.to_owned(),
        root: root.to_owned(),
        source_id: source_id.to_owned(),
        delete_local: names(delete_local),
        delete_remote: names(delete_remote),
    }
}

/// The message names the reason by its wire name, which the interface can
/// look up in its catalogs.
fn abort_error(reason: safety::AbortReason) -> FileError {
    let reason = serde_json::to_value(reason)
        .and_then(|value| {
            value.as_str().map(str::to_owned).ok_or_else(|| {
                serde_json::Error::io(std::io::Error::other("abort reason is not a string"))
            })
        })
        .unwrap_or_else(|_| "localRootMissing".to_owned());
    FileError::new(
        FileErrorCode::InvalidPath,
        format!("the sync was stopped: {reason}"),
        false,
    )
}

/// Why a run left an item undone, across the scanner and the executor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncSkipReason {
    CaseConflict,
    TooLarge,
    InvalidName,
    LocalChanged,
    RemoteChanged,
    Cancelled,
    Unreadable,
}

impl From<SkipReason> for SyncSkipReason {
    fn from(reason: SkipReason) -> Self {
        match reason {
            SkipReason::CaseConflict => Self::CaseConflict,
            SkipReason::TooLarge => Self::TooLarge,
            SkipReason::InvalidName => Self::InvalidName,
        }
    }
}

impl From<SkipReasonRun> for SyncSkipReason {
    fn from(reason: SkipReasonRun) -> Self {
        match reason {
            SkipReasonRun::LocalChanged => Self::LocalChanged,
            SkipReasonRun::RemoteChanged => Self::RemoteChanged,
            SkipReasonRun::Cancelled => Self::Cancelled,
            SkipReasonRun::Unreadable => Self::Unreadable,
        }
    }
}

impl SyncRunSummary {
    /// The summary of a run, with every item it left undone.
    pub fn new(outcome: &RunOutcome, finished_at_ms: i64) -> Self {
        Self {
            finished_at_ms,
            uploaded: outcome.uploaded,
            downloaded: outcome.downloaded,
            deleted_local: outcome.deleted_local,
            deleted_remote: outcome.deleted_remote,
            skipped: outcome
                .plan_skipped
                .iter()
                .map(|item| SyncSkipped {
                    path: item.path.clone(),
                    reason: item.reason.into(),
                })
                .chain(outcome.skipped.iter().map(|item| SyncSkipped {
                    path: item.path.clone(),
                    reason: item.reason.into(),
                }))
                .collect(),
            overwritten: outcome
                .overwritten
                .iter()
                .map(|item| SyncOverwritten {
                    path: item.path.clone(),
                    winner: item.winner,
                    backup_rel_path: item.backup_rel_path.clone(),
                })
                .collect(),
            errors: outcome
                .errors
                .iter()
                .map(|item| SyncError {
                    path: item.path.clone(),
                    message: item.message.clone(),
                })
                .collect(),
            retry_next_run: outcome.retry_next_run,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_job_for_the_same_project_is_refused() {
        let registry = JobRegistry::new();
        let (first, _) = registry.begin("/notes", "src_a").unwrap();
        assert!(registry.begin("/notes", "src_a").is_none());
        assert!(registry.begin("/notes", "src_b").is_none());
        assert!(registry.begin("/other", "src_a").is_some());
        registry.finish(&first);
        assert!(registry.begin("/notes", "src_a").is_some());
    }

    #[test]
    fn a_confirmation_reaches_the_job_that_asks_for_it() {
        let registry = JobRegistry::new();
        let (job, _) = registry.begin("/notes", "src_a").unwrap();
        let answer = registry.arm_confirm(&job).unwrap();

        assert!(registry.confirm(&job, true));

        assert_eq!(answer.blocking_recv(), Ok(true));
        // The channel is spent, so a second answer has nowhere to go.
        assert!(!registry.confirm(&job, false));
    }

    #[test]
    fn a_job_cancelled_before_it_asks_is_refused_without_waiting() {
        let registry = JobRegistry::new();
        let (job, cancel) = registry.begin("/notes", "src_a").unwrap();
        cancel.store(true, Ordering::Relaxed);

        let answer = registry.arm_confirm(&job).unwrap();

        // The sender is gone, so the job does not hang until it is answered.
        assert!(answer.blocking_recv().is_err());
    }

    #[test]
    fn a_refusal_is_delivered_as_false() {
        let registry = JobRegistry::new();
        let (job, _) = registry.begin("/notes", "src_a").unwrap();
        let answer = registry.arm_confirm(&job).unwrap();

        assert!(registry.confirm(&job, false));

        assert_eq!(answer.blocking_recv(), Ok(false));
    }

    #[test]
    fn cancelling_answers_an_open_confirmation_with_a_refusal() {
        let registry = JobRegistry::new();
        let (job, cancel) = registry.begin("/notes", "src_a").unwrap();
        let answer = registry.arm_confirm(&job).unwrap();

        assert!(registry.cancel(&job));

        assert!(cancel.load(Ordering::Relaxed));
        assert_eq!(answer.blocking_recv(), Ok(false));
    }

    #[test]
    fn requests_for_an_unknown_job_are_reported() {
        let registry = JobRegistry::new();

        assert!(registry.arm_confirm("job_missing").is_err());
        assert!(!registry.confirm("job_missing", true));
        assert!(!registry.cancel("job_missing"));
        // Forgetting one that never existed is not an error.
        registry.finish("job_missing");
    }

    #[test]
    fn a_finished_job_frees_its_place() {
        let registry = JobRegistry::new();
        let (job, _) = registry.begin("/notes", "src_a").unwrap();

        registry.finish(&job);

        assert!(!registry.cancel(&job));
        assert!(registry.begin("/notes", "src_a").is_some());
    }

    #[test]
    fn the_summary_carries_the_counters_and_both_kinds_of_skipped_items() {
        use super::super::scan::Skipped as SkipReasonItem;

        let outcome = RunOutcome {
            uploaded: 2,
            downloaded: 1,
            deleted_local: 3,
            deleted_remote: 4,
            retry_next_run: true,
            skipped: vec![super::super::exec::SkippedRun {
                path: "c.md".into(),
                reason: SkipReasonRun::LocalChanged,
            }],
            plan_skipped: vec![SkipReasonItem {
                path: "big.bin".into(),
                reason: SkipReason::TooLarge,
            }],
            ..RunOutcome::default()
        };

        let summary = SyncRunSummary::new(&outcome, 1_700_000_000_000);

        assert_eq!(summary.finished_at_ms, 1_700_000_000_000);
        assert_eq!((summary.uploaded, summary.downloaded), (2, 1));
        assert_eq!((summary.deleted_local, summary.deleted_remote), (3, 4));
        assert!(summary.retry_next_run);
        assert_eq!(summary.skipped.len(), 2);
        assert_eq!(summary.skipped[0].reason, SyncSkipReason::TooLarge);
        assert_eq!(summary.skipped[1].reason, SyncSkipReason::LocalChanged);
    }

    #[test]
    fn the_wire_names_match_what_the_interface_listens_for() {
        assert_eq!(
            serde_json::to_string(&SyncState::AwaitingConfirm).unwrap(),
            "\"awaitingConfirm\""
        );
        assert_eq!(
            serde_json::to_string(&SyncState::AuthRequired).unwrap(),
            "\"authRequired\""
        );
        let status = ProjectSyncStatus {
            job_id: Some("job".into()),
            root: "/notes".into(),
            source_id: "src_a".into(),
            state: SyncState::Transferring,
            progress: SyncProgress {
                done: 1,
                total: 4,
                bytes: 0,
            },
            last_error: None,
            last_run: None,
            rerun: false,
        };
        let value = serde_json::to_value(&status).unwrap();
        for key in [
            "root",
            "sourceId",
            "state",
            "progress",
            "lastError",
            "lastRun",
            "rerun",
            "jobId",
        ] {
            assert!(value.get(key).is_some(), "{key}");
        }
        assert_eq!(value["progress"]["done"], 1);
    }
}
