use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::config::{self, ProjectBinding, SyncConfig};
use super::exec::RunOutcome;
use super::job::{
    JobRegistry, ProjectSyncStatus, RunEvents, RunSpec, SyncConfirmRequest, SyncPaths,
    SyncProgress, SyncRunSummary, SyncState, run_sync_once,
};
use super::params::{
    BACKUP_DIR, FOCUS_MIN_GAP, RETRY_BACKOFF_BASE, RETRY_BACKOFF_MAX, SAVE_DEBOUNCE, STATE_DIR,
};
use super::plan::SyncMode;
use super::secret::SecretStore;
use crate::error::{FileError, FileErrorCode};

/// Identifies the schedule of one project and source.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ScheduleKey {
    pub root: String,
    pub source_id: String,
}

/// Why a project is waiting instead of running.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wait {
    /// A local change is still settling; the run starts at this instant.
    Debounce(Instant),
    /// The last run failed; a retry is due at this instant.
    Backoff(Instant),
    /// The next run of the interval.
    Interval(Instant),
    /// The minimum gap after the last run.
    Gap(Instant),
}

impl Wait {
    fn instant(self) -> Instant {
        match self {
            Wait::Debounce(due) | Wait::Backoff(due) | Wait::Interval(due) | Wait::Gap(due) => due,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Due now.
    Due,
    Waiting(Wait),
    Running,
    /// A job runs and another run was asked for in the meantime.
    RunningWithRerun,
    /// Nothing is scheduled.
    Resting,
    /// The credentials were refused; no automatic run happens until the user
    /// asks for one.
    AuthRequired,
}

/// How a run ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    /// The run left items for the next one, such as a failed condition.
    Rerun,
    Failed,
    AuthFailed,
    Cancelled,
}

/// The wait after this many failed runs in a row: it doubles each time, up
/// to the cap.
pub fn retry_delay(failures_in_a_row: u32) -> Duration {
    let doublings = u64::from(failures_in_a_row.saturating_sub(1).min(16));
    let seconds = RETRY_BACKOFF_BASE
        .as_secs()
        .saturating_mul(1_u64 << doublings);
    Duration::from_secs(seconds.min(RETRY_BACKOFF_MAX.as_secs()))
}

/// The schedule of every project, without I/O. Every method takes the clock
/// from the caller, so tests move time by hand.
/// The events the service sends to every window.
pub const STATUS_EVENT: &str = "mivark://sync-status";
pub const CONFIRM_EVENT: &str = "mivark://sync-confirm";
pub const CONFIG_EVENT: &str = "mivark://sync-config";

/// A project the scheduler is waiting to run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pending {
    pub key: ScheduleKey,
    pub wait: Wait,
}

#[derive(Default)]
pub struct Scheduler {
    phases: HashMap<ScheduleKey, Phase>,
    modes: HashMap<ScheduleKey, SyncMode>,
    /// How long each project waits between timed runs; absent when the
    /// project only syncs on request.
    intervals: HashMap<ScheduleKey, Duration>,
    failures: HashMap<ScheduleKey, u32>,
    last_sync: HashMap<ScheduleKey, Instant>,
}

impl Scheduler {
    pub fn new() -> Self {
        Self::default()
    }

    /// A run the user asked for. It starts at once, also after a refusal of
    /// the credentials, unless one is going; then it follows that one.
    pub fn request(&mut self, key: &ScheduleKey) {
        match self.phases.get(key) {
            Some(Phase::Running) | Some(Phase::RunningWithRerun) => {
                self.phases.insert(key.clone(), Phase::RunningWithRerun);
            }
            _ => {
                self.phases.insert(key.clone(), Phase::Due);
                self.failures.remove(key);
            }
        }
    }

    /// Queues an automatic trigger. A run that is going takes note of it as
    /// the one rerun it owes, and an earlier wait is kept over a later one.
    fn queue(&mut self, key: &ScheduleKey, wait: Wait) {
        let takes_over = match self.phases.get(key) {
            Some(Phase::Running) => {
                self.phases.insert(key.clone(), Phase::RunningWithRerun);
                return;
            }
            Some(Phase::Due | Phase::RunningWithRerun | Phase::AuthRequired) => return,
            // Each change restarts the settle time; any other trigger only
            // brings a run forward, never postpones it.
            Some(Phase::Waiting(current)) => match (current, wait) {
                (Wait::Debounce(_), Wait::Debounce(_)) => true,
                _ => wait.instant() < current.instant(),
            },
            _ => true,
        };
        if takes_over {
            self.phases.insert(key.clone(), Phase::Waiting(wait));
        }
    }

    /// A local file changed. The run starts once the change has settled.
    pub fn note_local_change(&mut self, key: &ScheduleKey, now: Instant) {
        self.queue(key, Wait::Debounce(now + SAVE_DEBOUNCE));
    }

    /// The project was opened or the window regained focus.
    pub fn request_after_gap(&mut self, key: &ScheduleKey, now: Instant) {
        match self.last_sync.get(key) {
            Some(last) if now.saturating_duration_since(*last) < FOCUS_MIN_GAP => {
                self.queue(key, Wait::Gap(*last + FOCUS_MIN_GAP));
            }
            _ => self.queue(key, Wait::Gap(now)),
        }
    }

    /// Arms the timed run of a project.
    pub fn set_interval(&mut self, key: &ScheduleKey, every: Duration, now: Instant) {
        self.intervals.insert(key.clone(), every);
        if !self.phases.contains_key(key) {
            self.phases
                .insert(key.clone(), Phase::Waiting(Wait::Interval(now + every)));
        }
    }

    fn remove_matching(&mut self, matches: impl Fn(&ScheduleKey) -> bool) {
        let keys: Vec<_> = self
            .phases
            .keys()
            .filter(|key| matches(key))
            .cloned()
            .collect();
        for key in keys {
            self.remove(&key);
        }
    }

    /// Forgets a project that no longer syncs automatically.
    pub fn remove(&mut self, key: &ScheduleKey) {
        self.phases.remove(key);
        self.modes.remove(key);
        self.intervals.remove(key);
        self.failures.remove(key);
        self.last_sync.remove(key);
    }

    /// The project whose wait is over, marked as running. A project that is
    /// not due, or that only syncs on request, is never returned.
    pub fn take_due(&mut self, now: Instant) -> Option<ScheduleKey> {
        let due = self
            .phases
            .iter()
            .filter_map(|(key, phase)| match phase {
                Phase::Due => Some((key.clone(), now)),
                Phase::Waiting(wait) => Some((key.clone(), wait.instant())),
                _ => None,
            })
            .filter(|(_, due)| *due <= now)
            .min_by_key(|(_, due)| *due);
        let (key, _) = due?;
        self.last_sync.insert(key.clone(), now);
        self.phases.insert(key.clone(), Phase::Running);
        Some(key)
    }

    /// When a project is due next, counting one that is due now.
    pub fn next_due(&self, now: Instant) -> Option<Instant> {
        self.phases
            .values()
            .filter_map(|phase| match phase {
                Phase::Due => Some(now),
                Phase::Waiting(wait) => Some(wait.instant()),
                _ => None,
            })
            .min()
    }

    /// Every project the scheduler knows that is not among the live ones,
    /// except one whose job is going: that reports when it ends and must
    /// find its place.
    pub fn stale(&self, live: &[ScheduleKey]) -> Vec<ScheduleKey> {
        self.phases
            .iter()
            .filter(|(key, _)| !live.contains(key))
            .filter(|(_, phase)| !matches!(phase, Phase::Running | Phase::RunningWithRerun))
            .map(|(key, _)| key.clone())
            .collect()
    }

    /// Every project that waits for something, with what it waits for.
    pub fn pending(&self) -> impl Iterator<Item = Pending> + '_ {
        self.phases.iter().filter_map(|(key, phase)| match phase {
            Phase::Waiting(wait) => Some(Pending {
                key: key.clone(),
                wait: *wait,
            }),
            _ => None,
        })
    }

    pub fn has_due_or_rerun(&self) -> bool {
        self.phases
            .values()
            .any(|phase| matches!(phase, Phase::Due | Phase::RunningWithRerun))
    }

    pub fn running(&mut self, key: &ScheduleKey) {
        if !matches!(self.phases.get(key), Some(Phase::RunningWithRerun)) {
            self.phases.insert(key.clone(), Phase::Running);
        }
    }

    /// A run could not start for a project the scheduler had called due,
    /// because a job already runs for it. The project is left to that job.
    pub fn abandon(&mut self, key: &ScheduleKey, same_key_running: bool, now: Instant) {
        if matches!(self.phases.get(key), Some(Phase::Running)) {
            self.phases.insert(
                key.clone(),
                if same_key_running {
                    Phase::RunningWithRerun
                } else {
                    Phase::Waiting(Wait::Backoff(now + RETRY_BACKOFF_BASE))
                },
            );
        }
    }

    /// A run finished. A rerun asked for meanwhile is due at once, a failure
    /// waits for its backoff, and a success starts the interval again.
    pub fn finished(&mut self, key: &ScheduleKey, outcome: Outcome, now: Instant) {
        let rerun = matches!(self.phases.get(key), Some(Phase::RunningWithRerun));
        let interval = self.intervals.get(key).copied();
        let rest = || {
            interval.map_or(Phase::Resting, |every| {
                Phase::Waiting(Wait::Interval(now + every))
            })
        };
        let next = match outcome {
            Outcome::AuthFailed => Phase::AuthRequired,
            Outcome::Failed => {
                let failures = self.failures.entry(key.clone()).or_insert(0);
                *failures += 1;
                Phase::Waiting(Wait::Backoff(now + retry_delay(*failures)))
            }
            // The user stopped the run, which ends what was asked meanwhile.
            Outcome::Cancelled => rest(),
            Outcome::Rerun => {
                let failures = self.failures.entry(key.clone()).or_insert(0);
                *failures += 1;
                match *failures {
                    1 => Phase::Due,
                    2 | 3 => Phase::Waiting(Wait::Backoff(now + retry_delay(*failures))),
                    _ => rest(),
                }
            }
            Outcome::Done if rerun => {
                self.failures.remove(key);
                Phase::Due
            }
            Outcome::Done => {
                self.failures.remove(key);
                rest()
            }
        };
        self.phases.insert(key.clone(), next);
    }
}

/// Where the service keeps its files, resolved once from the application.
#[derive(Clone)]
pub struct SyncDirs {
    /// The directory the configuration file lives in.
    pub config_dir: PathBuf,
    pub state_dir: PathBuf,
    pub backup_root: PathBuf,
}

impl SyncDirs {
    pub fn of(app: &AppHandle) -> Result<Self, FileError> {
        let base = app
            .path()
            .app_local_data_dir()
            .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), false))?;
        Ok(Self::under(base))
    }

    pub fn under(base: PathBuf) -> Self {
        Self {
            state_dir: base.join(STATE_DIR),
            backup_root: base.join(BACKUP_DIR),
            config_dir: base,
        }
    }
}

/// Drives automatic sync: it decides when a project runs and starts the job.
#[derive(Clone)]
pub struct SyncService {
    app: AppHandle,
    inner: Arc<Inner>,
}

struct Inner {
    dirs: SyncDirs,
    secrets: Result<SecretStore, FileError>,
    workspace_files: Arc<std::sync::Mutex<()>>,
    scheduler: Mutex<Scheduler>,
    jobs: Arc<JobRegistry>,
    /// The status of each project, by root.
    statuses: Arc<Mutex<HashMap<String, ProjectSyncStatus>>>,
    /// The job of each project and source that is running.
    running: Mutex<HashMap<ScheduleKey, String>>,
    /// Wakes the schedule loop when a trigger moves a due time.
    wake: tokio::sync::mpsc::UnboundedSender<()>,
    wake_rx: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<()>>>,
}

impl SyncService {
    pub fn new(
        app: AppHandle,
        workspace_files: Arc<std::sync::Mutex<()>>,
    ) -> Result<Self, FileError> {
        let (wake, wake_rx) = tokio::sync::mpsc::unbounded_channel();
        let dirs = SyncDirs::of(&app)?;
        Ok(Self {
            app,
            inner: Arc::new(Inner {
                dirs,
                secrets: SecretStore::platform(),
                workspace_files,
                scheduler: Mutex::new(Scheduler::new()),
                jobs: Arc::new(JobRegistry::new()),
                statuses: Arc::new(Mutex::new(HashMap::new())),
                running: Mutex::new(HashMap::new()),
                wake,
                wake_rx: Mutex::new(Some(wake_rx)),
            }),
        })
    }

    fn scheduler(&self) -> std::sync::MutexGuard<'_, Scheduler> {
        self.inner
            .scheduler
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn statuses(&self) -> std::sync::MutexGuard<'_, HashMap<String, ProjectSyncStatus>> {
        self.inner
            .statuses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn running(&self) -> std::sync::MutexGuard<'_, HashMap<ScheduleKey, String>> {
        self.inner
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The configuration file, with the bindings the service needs.
    pub fn config(&self) -> Result<SyncConfig, FileError> {
        config::load(&self.inner.dirs.config_dir)
    }

    pub fn dirs(&self) -> &SyncDirs {
        &self.inner.dirs
    }

    pub fn secrets(&self) -> Result<&SecretStore, FileError> {
        self.inner
            .secrets
            .as_ref()
            .map_err(|error| FileError::new(error.code, error.message.clone(), false))
    }

    /// A local file changed. Returns at once; the run starts after the
    /// debounce, and only for a project that syncs automatically.
    pub fn note_local_change(&self, path: &Path) {
        let Ok(config) = self.config() else {
            return;
        };
        let Some(binding) = binding_of(&config, path) else {
            return;
        };
        let Some(source_id) = config.default_source_id.clone() else {
            return;
        };
        let key = ScheduleKey {
            root: binding.root.clone(),
            source_id,
        };
        self.scheduler().note_local_change(&key, Instant::now());
        self.wake();
    }

    /// The window regained focus.
    pub fn on_focus(&self) {
        let Ok(config) = self.config() else {
            return;
        };
        let Some(source_id) = config.default_source_id else {
            return;
        };
        let now = Instant::now();
        let mut scheduler = self.scheduler();
        for binding in config.projects.iter().filter(|binding| binding.enabled) {
            scheduler.request_after_gap(
                &ScheduleKey {
                    root: binding.root.clone(),
                    source_id: source_id.clone(),
                },
                now,
            );
        }
        drop(scheduler);
        self.wake();
    }

    /// The project was opened in a window.
    pub fn on_project_opened(&self, root: &str) {
        let Ok(config) = self.config() else {
            return;
        };
        let Ok(binding) = enabled_project(&config, root) else {
            return;
        };
        let Some(source_id) = config.default_source_id.clone() else {
            return;
        };
        self.scheduler().request_after_gap(
            &ScheduleKey {
                root: binding.root.clone(),
                source_id,
            },
            Instant::now(),
        );
        self.wake();
    }

    /// A run the user asked for. Returns the id of the job, or an error.
    pub fn run_now(
        &self,
        root: &str,
        source_id: Option<&str>,
        mode: SyncMode,
    ) -> Result<String, FileError> {
        let config = self.config()?;
        let source_id = source_id
            .map(str::to_owned)
            .or(config.default_source_id.clone())
            .ok_or_else(no_default_source)?;
        let normalized = normalize_root(root)?;
        enabled_project(&config, &normalized)?;
        self.spawn(
            &mut self.scheduler(),
            normalized,
            source_id,
            mode,
            Manual::Yes,
        )
    }

    pub fn cancel(&self, job_id: &str) -> bool {
        self.inner.jobs.cancel(job_id)
    }

    pub fn cancel_project(&self, root: &str) {
        self.cancel_matching(|key| key.root == root);
    }

    pub fn cancel_source(&self, source_id: &str) {
        self.cancel_matching(|key| key.source_id == source_id);
    }

    fn cancel_matching(&self, matches: impl Fn(&ScheduleKey) -> bool) {
        let mut scheduler = self.scheduler();
        scheduler.remove_matching(&matches);
        for (key, id) in self.running().iter() {
            if matches(key) {
                self.cancel(id);
            }
        }
        drop(scheduler);
        self.wake();
    }

    pub fn confirm(&self, job_id: &str, accept: bool) -> bool {
        self.inner.jobs.confirm(job_id, accept)
    }

    pub fn pending_confirms(&self) -> Vec<SyncConfirmRequest> {
        self.inner.jobs.pending_confirms()
    }

    pub fn status(&self, root: &str) -> ProjectSyncStatus {
        let root = normalize_root(root).unwrap_or_else(|_| root.to_owned());
        self.statuses()
            .get(&root)
            .cloned()
            .unwrap_or_else(|| idle_status(&root))
    }

    /// Whether a local change has not been uploaded yet: one is waiting for
    /// its debounce, or a run that carries one is still going.
    pub fn pending_uploads(&self) -> bool {
        let scheduler = self.scheduler();
        let has_debounce = scheduler
            .pending()
            .any(|entry| matches!(entry.wait, Wait::Debounce(_)));
        has_debounce || scheduler.has_due_or_rerun() || !self.running().is_empty()
    }

    /// Lets the debounce of a pending change end and the run it asks for
    /// finish, for at most the timeout.
    pub async fn flush(&self, timeout: Duration) {
        // The debounce is cut short: the application is closing.
        let keys: Vec<ScheduleKey> = self
            .scheduler()
            .pending()
            .filter(|entry| matches!(entry.wait, Wait::Debounce(_)))
            .map(|entry| entry.key)
            .collect();
        for key in keys {
            self.scheduler().request(&key);
        }
        self.wake();
        let deadline = Instant::now() + timeout;
        loop {
            if !self.pending_uploads() {
                return;
            }
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return;
            };
            tokio::time::sleep(left.min(Duration::from_millis(100))).await;
        }
    }

    /// The configuration changed: projects read their settings again.
    pub fn reload_config(&self) {
        let Ok(config) = self.config() else {
            return;
        };
        let mut scheduler = self.scheduler();
        let live: Vec<ScheduleKey> = config
            .projects
            .iter()
            .filter(|binding| binding.enabled)
            .filter_map(|binding| {
                config
                    .default_source_id
                    .clone()
                    .map(|source_id| ScheduleKey {
                        root: binding.root.clone(),
                        source_id,
                    })
            })
            .collect();
        let now = Instant::now();
        for binding in config.projects.iter() {
            let Some(source_id) = config.default_source_id.clone() else {
                break;
            };
            let key = ScheduleKey {
                root: binding.root.clone(),
                source_id,
            };
            if !binding.enabled {
                scheduler.remove(&key);
                continue;
            }
            scheduler.set_interval(
                &key,
                Duration::from_secs(binding.auto_interval_sec as u64),
                now,
            );
        }
        // A source that stopped being the default leaves its schedule behind.
        // A project that runs now is left alone: its job reports when it ends.
        let stale = scheduler.stale(&live);
        for key in stale {
            scheduler.remove(&key);
        }
        drop(scheduler);
        self.wake();
    }

    /// Arms every enabled project and runs each once, a little after the
    /// application started.
    pub fn start(&self) {
        self.reload_config();
        let wake_rx = self
            .inner
            .wake_rx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let Some(wake_rx) = wake_rx else {
            return;
        };
        let ticker = self.clone();
        tauri::async_runtime::spawn(async move {
            ticker.tick_loop(wake_rx).await;
        });
        let starter = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(STARTUP_DELAY).await;
            starter.startup_runs();
        });
    }

    fn startup_runs(&self) {
        let Ok(config) = self.config() else {
            return;
        };
        let Some(source_id) = config.default_source_id else {
            return;
        };
        let mut scheduler = self.scheduler();
        for binding in config.projects.iter().filter(|binding| binding.enabled) {
            scheduler.request(&ScheduleKey {
                root: binding.root.clone(),
                source_id: source_id.clone(),
            });
        }
        drop(scheduler);
        self.wake();
    }

    /// Starts the job unless one runs for the project and source. A request
    /// that finds one is remembered and runs after it.
    fn spawn(
        &self,
        scheduler: &mut Scheduler,
        root: String,
        source_id: String,
        mode: SyncMode,
        manual: Manual,
    ) -> Result<String, FileError> {
        let key = ScheduleKey {
            root: root.clone(),
            source_id: source_id.clone(),
        };
        let Some((job_id, cancel)) = self.inner.jobs.begin(&root, &source_id) else {
            if manual == Manual::Yes {
                scheduler.request(&key);
                scheduler.modes.insert(key.clone(), mode);
                self.wake();
            }
            return Err(FileError::new(
                FileErrorCode::PathExists,
                "a sync of this project is already running",
                true,
            ));
        };
        scheduler.running(&key);
        scheduler.modes.remove(&key);
        self.running().insert(key, job_id.clone());
        let service = self.clone();
        let driven = job_id.clone();
        tauri::async_runtime::spawn(async move {
            service.drive(driven, root, source_id, mode, cancel).await;
        });
        Ok(job_id)
    }

    async fn drive(
        &self,
        job_id: String,
        root: String,
        source_id: String,
        mode: SyncMode,
        cancel: Arc<AtomicBool>,
    ) {
        let outcome = self
            .run(&job_id, &root, &source_id, mode, cancel.clone())
            .await;
        let key = ScheduleKey {
            root: root.clone(),
            source_id: source_id.clone(),
        };

        let outcome_kind = match &outcome {
            Ok(outcome) if outcome.cancelled => Outcome::Cancelled,
            Ok(outcome) if outcome.retry_next_run || outcome.downloaded_ignore_file => {
                Outcome::Rerun
            }
            Ok(_) => Outcome::Done,
            Err(error) if error.code == FileErrorCode::AuthFailed => Outcome::AuthFailed,
            Err(_) => Outcome::Failed,
        };
        let finished_at_ms = unix_millis(SystemTime::now());
        let mut statuses = self.statuses();
        let status = statuses
            .entry(root.clone())
            .or_insert_with(|| idle_status(&root));
        status.job_id = None;
        status.source_id = source_id.clone();
        status.progress = SyncProgress::default();
        match &outcome {
            Ok(run) => {
                status.state = if run.errors.is_empty() {
                    SyncState::Idle
                } else {
                    SyncState::Error
                };
                status.last_error = run.errors.first().map(|error| error.message.clone());
                status.last_run = Some(SyncRunSummary::new(run, finished_at_ms));
            }
            Err(error) => {
                status.state = if error.code == FileErrorCode::AuthFailed {
                    SyncState::AuthRequired
                } else {
                    SyncState::Error
                };
                status.last_error = Some(error.message.clone());
            }
        }
        drop(statuses);
        let scheduled = self.config().is_ok_and(|config| {
            config.default_source_id.as_deref() == Some(&source_id)
                && config
                    .projects
                    .iter()
                    .any(|binding| binding.root == root && binding.enabled)
        });
        let mut scheduler = self.scheduler();
        self.running().remove(&key);
        self.inner.jobs.finish(&job_id);
        if scheduler.modes.contains_key(&key) && outcome_kind != Outcome::Cancelled {
            scheduler.phases.insert(key.clone(), Phase::Due);
        } else if scheduled
            && (!cancel.load(std::sync::atomic::Ordering::Relaxed)
                || scheduler.phases.contains_key(&key))
        {
            if outcome_kind == Outcome::Cancelled {
                scheduler.modes.remove(&key);
            }
            scheduler.finished(&key, outcome_kind, Instant::now());
        } else {
            scheduler.remove(&key);
        }
        drop(scheduler);
        self.publish(&root);
        self.wake();
    }

    /// One job, from the registry to the status event.
    async fn run(
        &self,
        job_id: &str,
        root: &str,
        source_id: &str,
        mode: SyncMode,
        cancel: Arc<AtomicBool>,
    ) -> Result<RunOutcome, FileError> {
        let config_guard = super::commands::CONFIG_LOCK
            .lock()
            .expect("sync config poisoned");
        let config = self.config()?;
        let Some(source) = config.sources.iter().find(|source| source.id == source_id) else {
            return Err(FileError::new(
                FileErrorCode::NotFound,
                "the source of this sync no longer exists",
                false,
            ));
        };
        let remote_name = enabled_project(&config, root)?.remote_name.clone();
        config.check_remote_name(root, &remote_name)?;
        if Path::new(root).exists() {
            config::check_bound_root(root)?;
        }
        let secret = self.secrets()?.get(source_id)?.ok_or_else(|| {
            FileError::new(
                FileErrorCode::AuthFailed,
                "the secret of this source is missing",
                true,
            )
        })?;
        let device_id = config::device_id(&self.inner.dirs.config_dir)?;
        let spec = RunSpec {
            paths: SyncPaths {
                root: PathBuf::from(root),
                state_dir: self.inner.dirs.state_dir.clone(),
                backup_root: self.inner.dirs.backup_root.clone(),
                device_id,
            },
            source: source.clone(),
            remote_name,
            secret,
            mode,
            max_file_bytes: config.limits.max_file_bytes,
            concurrency: config.limits.concurrency,
            workspace_files: self.inner.workspace_files.clone(),
            cancel,
            before_commit_hook: None,
        };
        drop(config_guard);
        let events = AppEvents {
            job_id: job_id.to_owned(),
            app: self.app.clone(),
            root: root.to_owned(),
            source_id: source_id.to_owned(),
            statuses: self.inner.statuses.clone(),
            registry: self.inner.jobs.clone(),
        };
        events.update(|status| status.state = SyncState::Scanning);
        run_sync_once(job_id, spec, &events).await
    }

    /// Sends the status of a project as it stands, with the last run.
    fn publish(&self, root: &str) {
        let Some(status) = self.statuses().get(root).cloned() else {
            return;
        };
        let _ = self.app.emit(
            STATUS_EVENT,
            StatusEvent {
                job_id: status.job_id.as_deref(),
                root: &status.root,
                source_id: &status.source_id,
                state: status.state,
                progress: status.progress,
                last_error: status.last_error.as_deref(),
                last_run: status.last_run.as_ref(),
            },
        );
    }

    /// Wakes the schedule loop, which then starts every project that is due.
    fn wake(&self) {
        let _ = self.inner.wake.send(());
    }

    async fn tick_loop(&self, mut wake_rx: tokio::sync::mpsc::UnboundedReceiver<()>) {
        loop {
            self.tick();
            let next = self.scheduler().next_due(Instant::now());
            let wait = match next {
                Some(due) => due.saturating_duration_since(Instant::now()),
                // Nothing is scheduled; only a trigger can bring one.
                None => {
                    wake_rx.recv().await;
                    Duration::ZERO
                }
            };
            if wait.is_zero() {
                tokio::task::yield_now().await;
            } else {
                let _ = tokio::time::timeout(wait, wake_rx.recv()).await;
            }
        }
    }

    /// Starts every project whose wait is over.
    fn tick(&self) {
        let mut scheduler = self.scheduler();
        let now = Instant::now();
        while let Some(key) = scheduler.take_due(now) {
            let mode = scheduler
                .modes
                .get(&key)
                .copied()
                .unwrap_or(SyncMode::TwoWay);
            if self
                .spawn(
                    &mut scheduler,
                    key.root.clone(),
                    key.source_id.clone(),
                    mode,
                    Manual::No,
                )
                .is_err()
            {
                scheduler.abandon(&key, self.running().contains_key(&key), now);
            }
        }
    }
}

/// How long after the application started the first runs begin.
pub const STARTUP_DELAY: Duration = Duration::from_secs(5);

/// Whether a run comes from the user, who is told when it cannot start.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Manual {
    Yes,
    No,
}

/// What the status event carries: the whole status of one project.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusEvent<'a> {
    job_id: Option<&'a str>,
    root: &'a str,
    source_id: &'a str,
    state: SyncState,
    progress: SyncProgress,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run: Option<&'a SyncRunSummary>,
}

/// Reports a run to the windows, and routes its confirmation request.
struct AppEvents {
    job_id: String,
    app: AppHandle,
    root: String,
    source_id: String,
    statuses: Arc<Mutex<HashMap<String, ProjectSyncStatus>>>,
    registry: Arc<JobRegistry>,
}

impl AppEvents {
    /// Changes the project's status and sends the whole of it.
    fn update(&self, change: impl FnOnce(&mut ProjectSyncStatus)) {
        let mut statuses = self
            .statuses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let status = statuses
            .entry(self.root.clone())
            .or_insert_with(|| idle_status(&self.root));
        status.job_id = Some(self.job_id.clone());
        status.source_id = self.source_id.clone();
        change(status);
        let _ = self.app.emit(
            STATUS_EVENT,
            StatusEvent {
                job_id: status.job_id.as_deref(),
                root: &status.root,
                source_id: &status.source_id,
                state: status.state,
                progress: status.progress,
                last_error: status.last_error.as_deref(),
                last_run: status.last_run.as_ref(),
            },
        );
    }
}

impl RunEvents for AppEvents {
    fn state(&self, state: SyncState) {
        self.update(|status| status.state = state);
    }

    fn progress(&self, progress: SyncProgress) {
        self.update(|status| {
            status.state = SyncState::Transferring;
            status.progress = progress;
        });
    }

    async fn confirm(&self, request: SyncConfirmRequest) -> bool {
        // The channel comes first: an answer that reaches the registry
        // before the job waits for it would otherwise be dropped.
        let answer = self.registry.arm_confirm(&request.job_id);
        self.update(|status| status.state = SyncState::AwaitingConfirm);
        let Ok(answer) = answer else {
            return false;
        };
        self.registry.set_pending_confirm(request.clone());
        if self.app.emit(CONFIRM_EVENT, &request).is_err() {
            return false;
        }
        // The job was cancelled, or the registry forgot it.
        let accepted = tokio::time::timeout(Duration::from_secs(300), answer)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(false);
        self.registry.clear_pending_confirm(&request.job_id);
        accepted
    }
}

fn binding_of<'a>(config: &'a SyncConfig, path: &Path) -> Option<&'a ProjectBinding> {
    config
        .projects
        .iter()
        .filter(|binding| binding.enabled)
        .find(|binding| path.starts_with(&binding.root))
}

fn enabled_project<'a>(
    config: &'a SyncConfig,
    root: &str,
) -> Result<&'a ProjectBinding, FileError> {
    config
        .projects
        .iter()
        .find(|binding| binding.enabled && binding.root == root)
        .ok_or_else(|| FileError::not_authorized(root))
}

fn normalize_root(root: &str) -> Result<String, FileError> {
    config::normalize_project_root(root)
}

fn no_default_source() -> FileError {
    FileError::new(
        FileErrorCode::InvalidPath,
        "no sync source is set as the default",
        false,
    )
}

fn unix_millis(now: SystemTime) -> i64 {
    match now.duration_since(std::time::UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

fn idle_status(root: &str) -> ProjectSyncStatus {
    ProjectSyncStatus {
        job_id: None,
        root: root.to_owned(),
        source_id: String::new(),
        state: SyncState::Idle,
        progress: SyncProgress::default(),
        last_error: None,
        last_run: None,
        rerun: false,
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    fn key() -> ScheduleKey {
        ScheduleKey {
            root: "/notes".into(),
            source_id: "src_a".into(),
        }
    }

    #[test]
    fn cancellation_removes_only_matching_schedules() {
        let mut scheduler = Scheduler::new();
        let other = ScheduleKey {
            root: "/other".into(),
            ..key()
        };
        scheduler.request(&key());
        scheduler.request(&other);
        scheduler.remove_matching(|k| k.root == key().root);
        assert_eq!(scheduler.take_due(clock()), Some(other.clone()));
        scheduler.request(&other);
        scheduler.remove_matching(|k| k.source_id == key().source_id);
        assert!(scheduler.phases.is_empty());
    }

    /// A fixed clock: tests compare instants instead of racing one.
    fn clock() -> Instant {
        static START: std::sync::LazyLock<Instant> = std::sync::LazyLock::new(Instant::now);
        *START
    }

    fn later(seconds: u64) -> Instant {
        clock() + Duration::from_secs(seconds)
    }

    #[test]
    fn the_backoff_doubles_from_thirty_seconds_and_stops_at_thirty_minutes() {
        let delays = (1..=9)
            .map(|failures| retry_delay(failures).as_secs())
            .collect::<Vec<_>>();
        assert_eq!(delays, [30, 60, 120, 240, 480, 960, 1800, 1800, 1800]);
    }

    #[test]
    fn a_change_is_due_after_the_debounce_and_a_later_change_restarts_it() {
        let mut scheduler = Scheduler::new();
        scheduler.note_local_change(&key(), later(0));
        scheduler.note_local_change(&key(), later(5));

        assert_eq!(scheduler.take_due(later(5)), None);
        assert_eq!(scheduler.take_due(later(19)), None);
        assert_eq!(scheduler.take_due(later(20)), Some(key()));
    }

    #[test]
    fn a_change_during_a_run_is_one_rerun_after_it() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));

        scheduler.note_local_change(&key(), later(1));
        scheduler.note_local_change(&key(), later(2));
        assert_eq!(scheduler.next_due(later(3)), None);

        scheduler.finished(&key(), Outcome::Done, later(3));
        assert_eq!(scheduler.take_due(later(3)), Some(key()));
        scheduler.finished(&key(), Outcome::Done, later(4));
        // The rerun is spent, not repeated.
        assert_eq!(scheduler.next_due(later(5)), None);
    }

    #[test]
    fn two_requests_during_a_run_are_one_rerun() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));

        scheduler.request(&key());
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(1)), None);

        scheduler.finished(&key(), Outcome::Done, later(1));
        assert_eq!(scheduler.take_due(later(1)), Some(key()));
    }

    #[test]
    fn a_failed_run_waits_for_a_doubling_backoff_and_a_success_resets_it() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));

        scheduler.finished(&key(), Outcome::Failed, later(0));
        assert_eq!(scheduler.take_due(later(29)), None);
        assert_eq!(scheduler.take_due(later(30)), Some(key()));

        scheduler.finished(&key(), Outcome::Failed, later(30));
        assert_eq!(scheduler.take_due(later(89)), None);
        assert_eq!(scheduler.take_due(later(90)), Some(key()));

        scheduler.finished(&key(), Outcome::Failed, later(90));
        assert_eq!(scheduler.take_due(later(209)), None);
        assert_eq!(scheduler.take_due(later(210)), Some(key()));

        scheduler.finished(&key(), Outcome::Done, later(210));
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(300)), Some(key()));
        scheduler.finished(&key(), Outcome::Failed, later(300));
        // Back to the first step of the ladder.
        assert_eq!(scheduler.take_due(later(329)), None);
        assert_eq!(scheduler.take_due(later(330)), Some(key()));
    }

    #[test]
    fn an_auth_failure_stops_automatic_runs_until_the_user_asks() {
        let mut scheduler = Scheduler::new();
        scheduler.set_interval(&key(), 5 * MINUTE, later(0));
        assert_eq!(scheduler.take_due(later(300)), Some(key()));

        scheduler.finished(&key(), Outcome::AuthFailed, later(300));
        assert_eq!(scheduler.next_due(later(400)), None);
        scheduler.note_local_change(&key(), later(400));
        scheduler.request_after_gap(&key(), later(400));
        assert_eq!(scheduler.next_due(later(1000)), None);

        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(1000)), Some(key()));
    }

    #[test]
    fn a_focus_runs_only_after_the_minimum_gap() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));
        scheduler.finished(&key(), Outcome::Done, later(0));

        scheduler.request_after_gap(&key(), later(30));
        assert_eq!(scheduler.take_due(later(59)), None);
        assert_eq!(scheduler.take_due(later(60)), Some(key()));

        scheduler.finished(&key(), Outcome::Done, later(60));
        scheduler.request_after_gap(&key(), later(130));
        assert_eq!(scheduler.take_due(later(130)), Some(key()));
    }

    #[test]
    fn a_run_that_left_items_behind_is_followed_by_one_more_at_once() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));

        scheduler.finished(&key(), Outcome::Rerun, later(0));
        assert_eq!(scheduler.take_due(later(0)), Some(key()));
    }

    #[test]
    fn a_manual_run_remains_running_when_another_trigger_arrives() {
        let mut scheduler = Scheduler::new();
        scheduler.running(&key());
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), None);
        assert!(scheduler.has_due_or_rerun());
        scheduler.finished(&key(), Outcome::Done, later(0));
        assert_eq!(scheduler.take_due(later(0)), Some(key()));
    }

    #[test]
    fn due_upload_is_not_postponed_by_an_automatic_trigger() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        scheduler.note_local_change(&key(), later(0));
        assert!(scheduler.has_due_or_rerun());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));
    }

    #[test]
    fn a_colliding_run_does_not_spin_as_due() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));
        scheduler.abandon(&key(), false, later(0));
        assert_eq!(scheduler.take_due(later(0)), None);
        assert_eq!(scheduler.take_due(later(30)), Some(key()));
    }

    #[test]
    fn a_project_without_an_interval_only_syncs_when_asked() {
        let mut scheduler = Scheduler::new();
        scheduler.request(&key());
        assert_eq!(scheduler.take_due(later(0)), Some(key()));

        scheduler.finished(&key(), Outcome::Done, later(0));
        assert_eq!(scheduler.next_due(later(1000)), None);
    }

    #[test]
    fn the_timed_run_is_armed_from_the_end_of_the_previous_one() {
        let mut scheduler = Scheduler::new();
        scheduler.set_interval(&key(), 5 * MINUTE, later(0));
        assert_eq!(scheduler.take_due(later(299)), None);
        assert_eq!(scheduler.take_due(later(300)), Some(key()));

        scheduler.finished(&key(), Outcome::Done, later(310));
        assert_eq!(scheduler.take_due(later(609)), None);
        assert_eq!(scheduler.take_due(later(610)), Some(key()));
    }

    #[test]
    fn a_change_while_a_timed_run_is_awaited_is_not_lost() {
        let mut scheduler = Scheduler::new();
        scheduler.set_interval(&key(), 5 * MINUTE, later(0));

        scheduler.note_local_change(&key(), later(100));
        assert_eq!(scheduler.take_due(later(114)), None);
        assert_eq!(scheduler.take_due(later(115)), Some(key()));
    }

    #[test]
    fn a_cancelled_run_takes_up_the_interval_again() {
        let mut scheduler = Scheduler::new();
        scheduler.set_interval(&key(), 5 * MINUTE, later(0));
        assert_eq!(scheduler.take_due(later(300)), Some(key()));

        scheduler.note_local_change(&key(), later(301));
        scheduler.finished(&key(), Outcome::Cancelled, later(302));
        assert_eq!(scheduler.take_due(later(601)), None);
        assert_eq!(scheduler.take_due(later(602)), Some(key()));
    }

    #[test]
    fn removing_a_project_drops_its_schedule() {
        let mut scheduler = Scheduler::new();
        scheduler.note_local_change(&key(), later(0));

        scheduler.remove(&key());

        assert_eq!(scheduler.next_due(later(1000)), None);
    }

    /// The key of the same project under a source that stopped being the
    /// default.
    fn old_key() -> ScheduleKey {
        ScheduleKey {
            root: "/notes".into(),
            source_id: "src_old".into(),
        }
    }

    #[test]
    fn a_source_that_stopped_being_the_default_is_stale_in_every_waiting_phase() {
        for wait in [
            Wait::Debounce(later(0)),
            Wait::Backoff(later(0)),
            Wait::Interval(later(0)),
            Wait::Gap(later(0)),
        ] {
            let mut scheduler = Scheduler::new();
            scheduler.phases.insert(old_key(), Phase::Waiting(wait));

            assert_eq!(scheduler.stale(&[key()]), vec![old_key()]);
            assert!(scheduler.stale(&[key(), old_key()]).is_empty());
        }
    }

    #[test]
    fn a_source_that_stopped_being_the_default_is_stale_when_due_or_resting_or_refused() {
        for phase in [Phase::Due, Phase::Resting, Phase::AuthRequired] {
            let mut scheduler = Scheduler::new();
            scheduler.phases.insert(old_key(), phase);

            assert_eq!(scheduler.stale(&[key()]), vec![old_key()]);
        }
    }

    #[test]
    fn a_project_whose_job_is_going_is_not_stale() {
        for phase in [Phase::Running, Phase::RunningWithRerun] {
            let mut scheduler = Scheduler::new();
            scheduler.phases.insert(old_key(), phase);

            assert!(scheduler.stale(&[key()]).is_empty());
        }
    }

    #[test]
    fn only_explicitly_enabled_roots_can_start_a_sync() {
        let mut config = SyncConfig::default();
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().join("work").to_string_lossy().into_owned();
        let other = folder
            .path()
            .join("work-private")
            .to_string_lossy()
            .into_owned();
        assert!(enabled_project(&config, &root).is_err());
        config.projects.push(ProjectBinding {
            root: root.clone(),
            remote_name: "work".into(),
            enabled: true,
            auto_interval_sec: 300,
        });
        assert_eq!(enabled_project(&config, &root).unwrap().remote_name, "work");
        assert!(enabled_project(&config, &other).is_err());
        assert!(binding_of(&config, &Path::new(&other).join("a.md")).is_none());
        let child = Path::new(&root).join("sub");
        assert!(enabled_project(&config, &child.to_string_lossy()).is_err());
        assert!(binding_of(&config, &child.join("a.md")).is_some());
        config.projects[0].enabled = false;
        assert_eq!(
            enabled_project(&config, &root).unwrap_err().code,
            FileErrorCode::NotAuthorized
        );
        assert!(binding_of(&config, &child.join("a.md")).is_none());
    }
}
