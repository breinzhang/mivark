use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use semver::Version;
use serde::Serialize;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::oneshot;

use crate::install_channel::{self, InstallChannel};
use crate::update_config::{self, CacheKey, UpdateConfig, UpdateSource};
use crate::update_download::{self, Candidate, UpdateTarget};

pub const UPDATE_STATE_EVENT: &str = "mivark://update-state";
const UPDATE_CONFIG_EVENT: &str = "mivark://update-config";
const PREPARATION_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_NOTES_CHARS: usize = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStatus {
    Idle,
    Checking,
    Downloading,
    Verifying,
    Ready,
    Preparing,
    Installing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckResult {
    Latest,
    Unconfirmed,
    Failed,
    NotConfigured,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStateSnapshot {
    revision: u64,
    status: UpdateStatus,
    channel: InstallChannel,
    source: Option<UpdateSource>,
    fallback: bool,
    result: Option<CheckResult>,
    installation_id: Option<u64>,
    candidate_id: Option<u64>,
    version: Option<String>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    percent: Option<u8>,
    notes: Option<String>,
    error: Option<String>,
}

impl UpdateStateSnapshot {
    fn idle(channel: InstallChannel) -> Self {
        Self {
            revision: 0,
            status: UpdateStatus::Idle,
            channel,
            source: None,
            fallback: false,
            result: None,
            installation_id: None,
            candidate_id: None,
            version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            notes: None,
            error: None,
        }
    }

    fn candidate(
        channel: InstallChannel,
        source: UpdateSource,
        fallback: bool,
        candidate: &Candidate,
    ) -> Self {
        Self {
            status: UpdateStatus::Downloading,
            version: Some(candidate.version.to_string()),
            notes: normalize_notes(candidate.notes.as_deref()),
            source: Some(source),
            fallback,
            ..Self::idle(channel)
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConfigSnapshot {
    revision: u64,
    #[serde(flatten)]
    config: UpdateConfig,
}

struct PendingUpdate {
    task_id: u64,
    update: Update,
    bytes: Vec<u8>,
}

struct UpdateCheck {
    manual: bool,
    task: JoinHandle<()>,
}

struct Preparation {
    id: u64,
    waiting: HashSet<String>,
    complete: Option<oneshot::Sender<Result<(), String>>>,
}

impl Preparation {
    fn acknowledge(&mut self, label: &str, id: u64, error: Option<String>) {
        if self.id != id || !self.waiting.remove(label) {
            return;
        }
        if (error.is_some() || self.waiting.is_empty())
            && let Some(complete) = self.complete.take()
        {
            let _ = complete.send(error.map_or(Ok(()), |error| Err(format!("{label}: {error}"))));
        }
    }
}

struct UpdaterInner {
    snapshot: UpdateStateSnapshot,
    config: Option<UpdateConfigSnapshot>,
    revision: u64,
    pending: Option<Arc<PendingUpdate>>,
    check: Option<UpdateCheck>,
    task_id: u64,
    next_install_id: u64,
    preparation: Option<Preparation>,
    creating_windows: usize,
    startup_check_started: bool,
}

pub struct UpdaterManager {
    inner: Mutex<UpdaterInner>,
}

impl UpdaterManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(UpdaterInner {
                snapshot: UpdateStateSnapshot::idle(InstallChannel::ReadOnlyApp),
                config: None,
                revision: 0,
                pending: None,
                check: None,
                task_id: 0,
                next_install_id: 0,
                preparation: None,
                creating_windows: 0,
                startup_check_started: false,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, UpdaterInner> {
        self.inner.lock().expect("updater state poisoned")
    }

    fn publish_task<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        task_id: u64,
        snapshot: UpdateStateSnapshot,
    ) {
        let mut inner = self.lock();
        if inner.task_id == task_id && inner.check.is_some() {
            inner.publish(app, snapshot);
        }
    }

    pub fn setup<R: Runtime>(&self, app: &AppHandle<R>) {
        self.lock().snapshot.channel = install_channel::current(app.config());
    }

    pub fn start_window(&self) -> Result<WindowCreation<'_>, tauri::Error> {
        let mut inner = self.lock();
        if inner.busy_installing() {
            return Err(std::io::Error::other("Update installation is in progress.").into());
        }
        inner.creating_windows += 1;
        Ok(WindowCreation(self))
    }

    pub fn installing(&self) -> bool {
        self.lock().snapshot.status == UpdateStatus::Installing
    }

    pub fn window_closing(&self, label: &str) -> bool {
        let mut inner = self.lock();
        if let Some(prep) = &mut inner.preparation {
            if let Some(complete) = prep.complete.take() {
                let _ = complete.send(Err(format!(
                    "Window {label} closed while preparing the update."
                )));
            }
            return true;
        }
        inner.snapshot.status == UpdateStatus::Installing
    }

    pub fn window_destroyed(&self, label: &str) {
        let mut inner = self.lock();
        if let Some(prep) = &mut inner.preparation
            && prep.waiting.contains(label)
            && let Some(complete) = prep.complete.take()
        {
            let _ = complete.send(Err(format!(
                "Window {label} closed before saving its session."
            )));
        }
    }
}

pub struct WindowCreation<'a>(&'a UpdaterManager);

impl Drop for WindowCreation<'_> {
    fn drop(&mut self) {
        self.0.lock().creating_windows -= 1;
    }
}

impl UpdaterInner {
    fn publish<R: Runtime>(&mut self, app: &AppHandle<R>, mut snapshot: UpdateStateSnapshot) {
        self.revision += 1;
        snapshot.revision = self.revision;
        self.snapshot = snapshot;
        let _ = app.emit(UPDATE_STATE_EVENT, &self.snapshot);
    }

    fn idle<R: Runtime>(&mut self, app: &AppHandle<R>) {
        self.publish(app, UpdateStateSnapshot::idle(self.snapshot.channel));
    }

    fn publish_config<R: Runtime>(
        &mut self,
        app: &AppHandle<R>,
        config: UpdateConfig,
    ) -> UpdateConfigSnapshot {
        self.revision += 1;
        let snapshot = UpdateConfigSnapshot {
            revision: self.revision,
            config,
        };
        self.config = Some(snapshot.clone());
        let _ = app.emit(UPDATE_CONFIG_EVENT, &snapshot);
        snapshot
    }

    fn busy_installing(&self) -> bool {
        matches!(
            self.snapshot.status,
            UpdateStatus::Preparing | UpdateStatus::Installing
        )
    }

    fn invalidate_check(&mut self) {
        self.task_id += 1;
        if let Some(check) = self.check.take() {
            check.task.abort();
        }
    }
}

fn extract_updater_pubkey(config: &tauri::Config) -> Option<&str> {
    config
        .plugins
        .0
        .get("updater")?
        .get("pubkey")?
        .as_str()
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

fn normalize_notes(notes: Option<&str>) -> Option<String> {
    let trimmed = notes?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut chars = trimmed.chars();
    let mut prefix: String = chars.by_ref().take(MAX_NOTES_CHARS).collect();
    if chars.next().is_some() {
        prefix.push('…');
    }
    Some(prefix)
}

fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&total| total > 0)?;
    Some(((u128::from(downloaded.min(total)) * 100) / u128::from(total)) as u8)
}

#[tauri::command]
pub fn initialize_update_config(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, UpdaterManager>,
    legacy_auto_check: bool,
) -> Result<UpdateConfigSnapshot, String> {
    let mut inner = state.lock();
    if let Some(config) = &inner.config {
        return Ok(config.clone());
    }
    if window.label() != "main" {
        return Err("The main window has not initialized update settings.".into());
    }
    let config = update_config::load(&update_config::local_data(&app)?, Some(legacy_auto_check))?;
    Ok(inner.publish_config(&app, config))
}

#[tauri::command]
pub fn get_update_config(state: State<'_, UpdaterManager>) -> Option<UpdateConfigSnapshot> {
    state.lock().config.clone()
}

#[tauri::command]
pub fn set_update_config(
    app: AppHandle,
    state: State<'_, UpdaterManager>,
    config: UpdateConfig,
    expected_revision: u64,
) -> Result<UpdateConfigSnapshot, String> {
    let mut inner = state.lock();
    if inner.busy_installing() {
        return Err("Settings are locked while preparing or installing an update.".into());
    }
    let current = inner
        .config
        .as_ref()
        .ok_or("Update settings are still initializing.")?;
    if expected_revision != current.revision {
        return Err("Update settings were changed in another window. Try again.".into());
    }
    let config = config.validated()?;
    if current.config == config {
        return Ok(current.clone());
    }
    let previous = current.config.clone();
    let directory = update_config::local_data(&app)?;
    update_config::save(&directory, &config)?;
    let changed_source = previous.source_changed(&config);
    let restart_manual = !changed_source && inner.check.as_ref().is_some_and(|check| check.manual);
    if changed_source {
        inner.pending = None;
        update_config::clear_cache(&directory);
    }
    if changed_source || inner.check.is_some() {
        inner.invalidate_check();
        inner.idle(&app);
    }
    if changed_source || !config.auto_check {
        inner.startup_check_started = false;
    }
    let snapshot = inner.publish_config(&app, config);
    if restart_manual
        || (snapshot.config.auto_check
            && (changed_source || !previous.auto_check)
            && inner.pending.is_none())
    {
        start_check(&app, &mut inner, restart_manual);
    }
    Ok(snapshot)
}

#[tauri::command]
pub fn get_update_state(state: State<'_, UpdaterManager>) -> UpdateStateSnapshot {
    state.lock().snapshot.clone()
}

#[tauri::command]
pub fn check_for_update(
    app: AppHandle,
    state: State<'_, UpdaterManager>,
    manual: Option<bool>,
) -> Result<UpdateStateSnapshot, String> {
    let mut inner = state.lock();
    if inner.config.is_none() {
        return Err("Update settings are still initializing.".into());
    }
    start_check(&app, &mut inner, manual.unwrap_or(false));
    Ok(inner.snapshot.clone())
}

fn start_check(app: &AppHandle, inner: &mut UpdaterInner, manual: bool) {
    let Some(config) = inner
        .config
        .as_ref()
        .map(|snapshot| snapshot.config.clone())
    else {
        return;
    };
    if inner.snapshot.channel != InstallChannel::Installed || inner.busy_installing() {
        return;
    }
    if !manual {
        if inner.startup_check_started || !config.auto_check || inner.pending.is_some() {
            return;
        }
        inner.startup_check_started = true;
    }
    let endpoint = update_config::github_endpoint(app.config());
    if extract_updater_pubkey(app.config()).is_none() || endpoint.is_none() {
        if manual {
            let mut snapshot = UpdateStateSnapshot::idle(inner.snapshot.channel);
            snapshot.result = Some(CheckResult::NotConfigured);
            inner.publish(app, snapshot);
        }
        return;
    }
    if inner
        .check
        .as_ref()
        .is_some_and(|check| check.manual || !manual)
    {
        return;
    }
    // Promote an automatic check by replacing it with the manual comparison,
    // using a new generation so its pending network work cannot publish.
    inner.invalidate_check();
    let previous_ready = inner
        .pending
        .take()
        .map(|pending| (inner.snapshot.clone(), pending));
    let mut snapshot = UpdateStateSnapshot::idle(inner.snapshot.channel);
    snapshot.status = UpdateStatus::Checking;
    inner.publish(app, snapshot);
    let task_id = inner.task_id;
    let app = app.clone();
    let endpoint = endpoint.expect("endpoint was checked");
    let task = tauri::async_runtime::spawn(async move {
        let outcome = run_check(&app, task_id, config, &endpoint, manual).await;
        let manager = app.state::<UpdaterManager>();
        let mut inner = manager.lock();
        if inner.task_id != task_id || inner.check.take().is_none() {
            return;
        }
        let snapshot = match outcome {
            Ok(Some((snapshot, pending))) => {
                inner.pending = Some(Arc::new(pending));
                snapshot
            }
            Ok(None) => result_snapshot(inner.snapshot.channel, CheckResult::Latest, None),
            Err((result, error)) => {
                eprintln!("Updater check: {error}");
                if let Some((mut snapshot, mut pending)) = previous_ready {
                    if let Some(pending) = Arc::get_mut(&mut pending) {
                        pending.task_id = task_id;
                    }
                    inner.pending = Some(pending);
                    snapshot.result = Some(result);
                    snapshot.error = Some(error);
                    snapshot
                } else {
                    result_snapshot(inner.snapshot.channel, result, Some(error))
                }
            }
        };
        inner.publish(&app, snapshot);
    });
    inner.check = Some(UpdateCheck { manual, task });
}

fn result_snapshot(
    channel: InstallChannel,
    result: CheckResult,
    error: Option<String>,
) -> UpdateStateSnapshot {
    UpdateStateSnapshot {
        result: Some(result),
        error,
        ..UpdateStateSnapshot::idle(channel)
    }
}

type CheckFailure = (CheckResult, String);
type CheckOutcome = Result<Option<(UpdateStateSnapshot, PendingUpdate)>, CheckFailure>;

fn failed(error: String) -> CheckFailure {
    (CheckResult::Failed, error)
}

fn no_usable_update(
    npm_old: bool,
    rejected: Vec<String>,
    github_error: Option<String>,
) -> CheckOutcome {
    if !rejected.is_empty() {
        let mut reasons = rejected;
        if let Some(error) = github_error {
            reasons.push(format!("GitHub: {error}"));
        }
        return Err(failed(reasons.join("\n")));
    }
    match github_error {
        Some(error) if npm_old => Err((CheckResult::Unconfirmed, error)),
        Some(error) => Err(failed(error)),
        None => Ok(None),
    }
}

async fn run_check(
    app: &AppHandle,
    task_id: u64,
    config: UpdateConfig,
    endpoint: &str,
    manual: bool,
) -> CheckOutcome {
    let target = UpdateTarget::current().map_err(failed)?;
    let installed = &app.package_info().version;
    let download = |candidate, source, fallback| {
        download_candidate(app, task_id, target, candidate, source, fallback)
    };
    let Some(registry) = config.registry() else {
        return match update_download::github(endpoint, target, installed, false)
            .await
            .map_err(failed)?
            .1
        {
            Some(candidate) => download(candidate, UpdateSource::Github, false)
                .await
                .map(Some)
                .map_err(failed),
            None => Ok(None),
        };
    };

    let installed_version = installed.to_string();
    let directory = update_config::local_data(app).map_err(failed)?;
    let cache = CacheKey {
        source: config.source,
        registry,
        endpoint,
        target: target.key(),
        version: &installed_version,
    };

    let mut candidates = Vec::new();
    let mut rejected = Vec::new();
    let mut npm_lookup_error = None;
    let mut npm_old = false;
    match update_download::npm(registry, target, installed).await {
        Ok(candidate) if &candidate.version > installed => {
            if manual {
                candidates.push((candidate, config.source));
            } else {
                match download(candidate, config.source, false).await {
                    Ok(ready) => return Ok(Some(ready)),
                    Err(error) => rejected.push(format!("npm: {error}")),
                }
            }
        }
        Ok(_) => {
            npm_old = true;
            if !manual && cache.fresh(&directory, SystemTime::now()) {
                return Ok(None);
            }
        }
        Err(error) if error.announced_newer => rejected.push(format!("npm: {}", error.reason)),
        Err(error) => npm_lookup_error = Some(error.reason),
    }
    let github = update_download::github(endpoint, target, installed, !manual && npm_old).await;

    if npm_old && let Ok((_, None)) = &github {
        let manager = app.state::<UpdaterManager>();
        let inner = manager.lock();
        if inner.task_id == task_id
            && let Err(error) = cache.save(&directory, SystemTime::now())
        {
            eprintln!("Could not save updater fallback confirmation: {error}");
        }
    }

    let github_error = match github {
        Ok((_, Some(candidate))) => {
            candidates.push((candidate, UpdateSource::Github));
            None
        }
        Ok((_, None)) => None,
        Err(error) => Some(error),
    };
    // Stable sort retains npm precedence for equal versions during a manual check.
    candidates.sort_by(|a, b| b.0.version.cmp(&a.0.version));
    for (candidate, source) in candidates {
        match download(candidate, source, source == UpdateSource::Github).await {
            Ok(ready) => return Ok(Some(ready)),
            Err(error) => {
                let name = if source == UpdateSource::Github {
                    "GitHub"
                } else {
                    "npm"
                };
                rejected.push(format!("{name}: {error}"));
            }
        }
    }
    if let Some(error) = npm_lookup_error
        && (github_error.is_some() || !rejected.is_empty())
    {
        rejected.push(format!("npm lookup: {error}"));
    }
    no_usable_update(npm_old, rejected, github_error)
}

async fn download_candidate(
    app: &AppHandle,
    task_id: u64,
    target: UpdateTarget,
    candidate: Candidate,
    source: UpdateSource,
    fallback: bool,
) -> Result<(UpdateStateSnapshot, PendingUpdate), String> {
    let builder = app.updater_builder().target(target.key());
    let update = builder
        .build()
        .map_err(|err| err.to_string())?
        .restore_update(candidate.manifest.clone())
        .map_err(|err| err.to_string())?
        .ok_or("Update is no longer newer than the installed version.")?;
    let manager = app.state::<UpdaterManager>();
    let mut snapshot =
        UpdateStateSnapshot::candidate(InstallChannel::Installed, source, fallback, &candidate);
    manager.publish_task(app, task_id, snapshot.clone());
    let mut last_emit = Instant::now();
    let temporary = update_download::download(&candidate, |received, total| {
        let percent = compute_percent(received, total);
        let changed = snapshot.percent != percent || snapshot.total_bytes != total;
        snapshot.downloaded_bytes = received;
        snapshot.total_bytes = total;
        snapshot.percent = percent;
        if changed || last_emit.elapsed() >= Duration::from_millis(80) {
            manager.publish_task(app, task_id, snapshot.clone());
            last_emit = Instant::now();
        }
    })
    .await?;
    snapshot.status = UpdateStatus::Verifying;
    manager.publish_task(app, task_id, snapshot.clone());
    let pending = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let bytes = update_download::read_payload(temporary.path(), &candidate)?;
        update.verify(&bytes).map_err(|err| err.to_string())?;
        update_download::check_signed_comment(&candidate)?;
        Ok(PendingUpdate {
            task_id,
            update,
            bytes,
        })
    })
    .await
    .map_err(|err| err.to_string())??;
    snapshot.status = UpdateStatus::Ready;
    snapshot.candidate_id = Some(task_id);
    snapshot.percent = Some(100);
    Ok((snapshot, pending))
}

#[tauri::command]
pub fn confirm_update_window(
    window: WebviewWindow,
    state: State<'_, UpdaterManager>,
    installation_id: u64,
    error: Option<String>,
) {
    let mut inner = state.lock();
    if let Some(prep) = &mut inner.preparation {
        prep.acknowledge(window.label(), installation_id, error);
    }
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, UpdaterManager>,
    candidate_id: u64,
    version: String,
) -> Result<(), String> {
    let (pending, installation_id, receiver) = {
        let mut inner = state.lock();
        if inner.busy_installing() || inner.creating_windows > 0 {
            return Err("An installation or a new window is already in progress.".into());
        }
        if inner.snapshot.channel != InstallChannel::Installed {
            return Err("Install Mivark before using in-app updates.".into());
        }
        let pending = inner
            .pending
            .clone()
            .ok_or("No verified update is ready to install.")?;
        if !matches_install_request(&inner.snapshot, candidate_id, &version)
            || pending.task_id != inner.task_id
            || pending.update.version != version
        {
            return Err(
                "The displayed update has expired. Review the current update and try again.".into(),
            );
        }
        let waiting: HashSet<_> = app.webview_windows().into_keys().collect();
        inner.next_install_id += 1;
        let id = inner.next_install_id;
        let (complete, receiver) = oneshot::channel();
        let complete = if waiting.is_empty() {
            let _ = complete.send(Ok(()));
            None
        } else {
            Some(complete)
        };
        inner.preparation = Some(Preparation {
            id,
            waiting,
            complete,
        });
        let snapshot = UpdateStateSnapshot {
            status: UpdateStatus::Preparing,
            installation_id: Some(id),
            error: None,
            result: None,
            ..inner.snapshot.clone()
        };
        inner.publish(&app, snapshot);
        (pending, id, receiver)
    };

    let result = tokio::time::timeout(PREPARATION_TIMEOUT, receiver)
        .await
        .map_err(|_| "Timed out while saving window sessions.".to_string())
        .and_then(|result| result.map_err(|_| "Update preparation was interrupted.".to_string()))
        .and_then(|result| result);

    {
        let mut inner = state.lock();
        let valid_preparation = inner
            .preparation
            .take()
            .is_some_and(|prep| prep.id == installation_id);
        let valid_candidate = inner.task_id == pending.task_id
            && inner
                .pending
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &pending))
            && Version::parse(&pending.update.version)
                .is_ok_and(|version| version > app.package_info().version);
        let result = result.and(if valid_preparation && valid_candidate {
            Ok(())
        } else {
            Err("The verified update has expired.".into())
        });
        if let Err(error) = result {
            retryable_install_error(&app, &mut inner, error.clone());
            return Err(error);
        }
        let snapshot = UpdateStateSnapshot {
            status: UpdateStatus::Installing,
            ..inner.snapshot.clone()
        };
        inner.publish(&app, snapshot);
    }

    let result =
        tauri::async_runtime::spawn_blocking(move || pending.update.install(&pending.bytes))
            .await
            .map_err(|err| err.to_string())
            .and_then(|result| result.map_err(|err| err.to_string()));
    if let Err(error) = result {
        retryable_install_error(&app, &mut state.lock(), error.clone());
        return Err(error);
    }
    #[cfg(not(windows))]
    app.request_restart();
    Ok(())
}

fn matches_install_request(
    snapshot: &UpdateStateSnapshot,
    candidate_id: u64,
    version: &str,
) -> bool {
    snapshot.status == UpdateStatus::Ready
        && snapshot.candidate_id == Some(candidate_id)
        && snapshot.version.as_deref() == Some(version)
}

fn retryable_install_error(app: &AppHandle, inner: &mut UpdaterInner, error: String) {
    let snapshot = UpdateStateSnapshot {
        status: UpdateStatus::Ready,
        installation_id: None,
        error: Some(error),
        ..inner.snapshot.clone()
    };
    inner.publish(app, snapshot);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advertised_candidate_failure_is_never_a_latest_confirmation() {
        assert!(matches!(
            no_usable_update(false, vec!["npm: invalid signature".into()], None),
            Err((CheckResult::Failed, error)) if error == "npm: invalid signature"
        ));
        assert!(matches!(
            no_usable_update(false, vec!["npm: invalid signature".into()], Some("offline".into())),
            Err((CheckResult::Failed, error)) if error.contains("invalid signature") && error.contains("offline")
        ));
        assert!(matches!(
            no_usable_update(true, vec![], Some("offline".into())),
            Err((CheckResult::Unconfirmed, error)) if error == "offline"
        ));
        assert!(matches!(no_usable_update(true, vec![], None), Ok(None)));
    }

    #[test]
    fn install_request_matches_only_the_displayed_ready_candidate() {
        let mut ready = UpdateStateSnapshot {
            status: UpdateStatus::Ready,
            version: Some("0.2.0".into()),
            candidate_id: Some(16),
            ..UpdateStateSnapshot::idle(InstallChannel::Installed)
        };
        assert!(matches_install_request(&ready, 16, "0.2.0"));
        assert!(!matches_install_request(&ready, 15, "0.2.0"));
        assert!(!matches_install_request(&ready, 16, "0.1.11"));
        ready.status = UpdateStatus::Preparing;
        assert!(!matches_install_request(&ready, 16, "0.2.0"));
    }

    #[test]
    fn preparation_waits_for_the_secondary_window_and_ignores_stale_acks() {
        let (complete, mut result) = oneshot::channel();
        let mut prep = Preparation {
            id: 42,
            waiting: HashSet::from(["main".into(), "main-2".into()]),
            complete: Some(complete),
        };
        prep.acknowledge("main-2", 41, None);
        prep.acknowledge("unknown", 42, Some("not a participant".into()));
        prep.acknowledge("main", 42, None);
        prep.acknowledge("main", 42, Some("duplicate".into()));
        assert_eq!(result.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        prep.acknowledge("main-2", 42, None);
        assert_eq!(result.try_recv(), Ok(Ok(())));
    }

    #[test]
    fn percent_is_safe_for_large_and_unknown_sizes() {
        assert_eq!(compute_percent(100, None), None);
        assert_eq!(compute_percent(100, Some(0)), None);
        assert_eq!(compute_percent(50, Some(200)), Some(25));
        assert_eq!(compute_percent(u64::MAX, Some(u64::MAX)), Some(100));
    }

    #[test]
    fn signature_configuration_and_notes_are_normalized() {
        let mut config = tauri::Config::default();
        assert_eq!(extract_updater_pubkey(&config), None);
        config
            .plugins
            .0
            .insert("updater".into(), serde_json::json!({ "pubkey": " key " }));
        assert_eq!(extract_updater_pubkey(&config), Some("key"));
        assert_eq!(normalize_notes(Some("   ")), None);
        let notes = normalize_notes(Some(&"中".repeat(MAX_NOTES_CHARS + 1))).unwrap();
        assert_eq!(notes.chars().count(), MAX_NOTES_CHARS + 1);
        assert!(notes.ends_with('…'));
    }

    #[test]
    fn invalidating_generation_aborts_in_flight_check() {
        tauri::async_runtime::block_on(async {
            let manager = UpdaterManager::new();
            let (started, start) = oneshot::channel();
            let (running, stopped) = oneshot::channel::<()>();
            let task = tauri::async_runtime::spawn(async move {
                let _running = running;
                started.send(()).unwrap();
                std::future::pending::<()>().await;
            });
            manager.lock().check = Some(UpdateCheck {
                manual: false,
                task,
            });
            start.await.unwrap();
            let generation = manager.lock().task_id;
            manager.lock().invalidate_check();
            assert!(manager.lock().task_id > generation);
            assert!(manager.lock().check.is_none());
            assert!(
                tokio::time::timeout(Duration::from_secs(2), stopped)
                    .await
                    .unwrap()
                    .is_err()
            );
        });
    }
}
