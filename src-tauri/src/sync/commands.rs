use std::path::{Path, PathBuf};

use opendal::Operator;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use super::config::{ProbedCapabilities, ProjectBinding, SourceConfig, SyncConfig};
use super::ignore::IgnoreRules;
use super::job::ProjectSyncStatus;
use super::plan::SyncMode;
use super::relpath::RelPath;
use super::remote::{self, Capabilities, RemoteMeta, WriteCondition, WriteMeta};
use super::service::SyncService;
use crate::commands::AppState;
use crate::error::{FileError, FileErrorCode, io_error};

pub(super) static CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A source as the windows see it. It says whether a secret is stored, and
/// never what the secret is.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    #[serde(flatten)]
    pub source: SourceConfig,
    pub has_secret: bool,
}

/// Sent to every window after a change to the sources or the bindings.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfigView {
    pub schema: u8,
    pub default_source_id: Option<String>,
    pub sources: Vec<SourceView>,
    pub projects: Vec<ProjectBinding>,
    pub limits: super::config::SyncLimits,
}

/// A source as the interface sends it. The id is empty for a new one.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInput {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub kind: super::config::SourceKind,
    pub root: String,
    pub s3: Option<super::config::S3Settings>,
    pub webdav: Option<super::config::WebdavSettings>,
    pub gdrive: Option<super::config::GdriveSettings>,
    /// What a connection test found about these settings, when one was run.
    #[serde(default)]
    pub capabilities: Option<ProbedCapabilities>,
}

/// One step of a connection test.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestStep {
    pub name: String,
    pub ok: bool,
    pub message: String,
}

/// What a connection test found. `ok` says the source can be synced with:
/// every step a sync needs succeeded. The other steps report capabilities,
/// so a source can be `ok` and lack some of them.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestReport {
    pub ok: bool,
    pub steps: Vec<TestStep>,
    pub capabilities: ProbedCapabilities,
}

/// What a project would sync.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResult {
    pub file_count: usize,
    pub total_bytes: u64,
    /// At most 200, the ones the rules leave out.
    pub ignored_paths: Vec<String>,
}

/// The configuration as the windows see it.
pub fn config_view(config: &SyncConfig, secrets: &super::secret::SecretStore) -> SyncConfigView {
    let sources = config
        .sources
        .iter()
        .map(|source| SourceView {
            // A secret that cannot be read is shown as absent, until the
            // user enters it again.
            has_secret: secrets.get(&source.id).is_ok_and(|secret| secret.is_some()),
            source: source.clone(),
        })
        .collect();
    SyncConfigView {
        schema: config.schema,
        default_source_id: config.default_source_id.clone(),
        sources,
        projects: config.projects.clone(),
        limits: config.limits,
    }
}

/// Reads the configuration, or the default one when none was saved.
fn load_config(service: &SyncService) -> Result<SyncConfig, FileError> {
    service.config()
}

/// Sends the configuration to every window.
fn broadcast_config(app: &AppHandle, service: &SyncService) {
    let (Ok(config), Ok(secrets)) = (load_config(service), service.secrets()) else {
        return;
    };
    let _ = app.emit(super::service::CONFIG_EVENT, config_view(&config, secrets));
}

/// The sync service, or the error that says the application has none.
fn service(app: &AppHandle) -> Result<std::sync::Arc<SyncService>, FileError> {
    app.state::<AppState>()
        .sync()
        .ok_or_else(|| unavailable("the sync service is not running"))
}

/// An error that names a condition of this application, not of a file.
fn unavailable(message: &str) -> FileError {
    FileError::new(FileErrorCode::Unknown, message.to_owned(), false)
}

/// The error of a source that is missing after the configuration was
/// validated, which cannot happen unless the list was emptied.
fn empty_source() -> FileError {
    unavailable("the configuration holds no sync source")
}

/// A project root the caller may sync with: bound in the configuration, or
/// authorized in this session. Returns the normalized form.
fn authorized_root(
    state: &AppState,
    service: &SyncService,
    root: &str,
    access_files: bool,
) -> Result<String, FileError> {
    let normalized = super::config::normalize_project_root(root)?;
    let bound = service.config().ok().is_some_and(|config| {
        config
            .projects
            .iter()
            .any(|binding| binding.root == normalized)
    });
    if bound {
        if access_files {
            super::config::check_bound_root(&normalized)?;
        }
        return Ok(normalized);
    }
    let canonical = state.paths.ensure_authorized(Path::new(root))?;
    if !canonical.is_dir() {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            "project root must be a directory",
            false,
        ));
    }
    let canonical = canonical.to_string_lossy().into_owned();
    super::config::normalize_project_root(&canonical)
}

#[tauri::command]
pub fn sync_get_config(app: AppHandle) -> Result<SyncConfigView, FileError> {
    let service = service(&app)?;
    let config = load_config(&service)?;
    let secrets = service.secrets()?;
    Ok(config_view(&config, secrets))
}

#[tauri::command]
pub fn sync_save_source(
    app: AppHandle,
    source: SourceInput,
    secret: Option<String>,
) -> Result<SourceView, FileError> {
    let service = service(&app)?;
    let guard = CONFIG_LOCK.lock().expect("sync config poisoned");
    let secrets = service.secrets()?;
    let mut config = load_config(&service)?;
    let stored = if source.id.is_empty() {
        None
    } else {
        Some(
            config
                .sources
                .iter()
                .position(|stored| stored.id == source.id)
                .ok_or_else(|| unknown_source(&source.id))?,
        )
    };
    let secret = secret.filter(|value| !value.is_empty());
    if secret.is_none() {
        verify_secret_target(&config, &source)?;
    }
    let (id, capabilities) = merge_capabilities(&config, stored, &source);
    let source = SourceConfig {
        id,
        name: source.name,
        kind: source.kind,
        root: source.root,
        s3: source.s3,
        webdav: source.webdav,
        gdrive: source.gdrive,
        capabilities,
    };
    // The old source leaves first, so an edit cannot collide with itself.
    if let Some(index) = stored {
        config.sources.remove(index);
    }
    config.sources.push(source);
    let config = config.validated()?;
    let saved = config.sources.last().cloned().ok_or_else(empty_source)?;
    let previous = secrets.get(&saved.id)?;
    if let Some(secret) = &secret {
        secrets.set(&saved.id, secret)?;
    } else if previous.is_none() {
        return Err(missing_secret());
    }
    if let Err(error) = super::config::save(&service.dirs().config_dir, &config) {
        if secret.is_some() {
            match previous {
                Some(value) => secrets.set(&saved.id, &value)?,
                None => secrets.delete(&saved.id)?,
            }
        }
        return Err(error);
    }
    drop(guard);
    service.reload_config();
    broadcast_config(&app, &service);
    Ok(SourceView {
        has_secret: secrets.get(&saved.id)?.is_some(),
        source: saved,
    })
}

#[tauri::command]
pub fn sync_delete_source(app: AppHandle, id: String) -> Result<(), FileError> {
    let service = service(&app)?;
    let guard = CONFIG_LOCK.lock().expect("sync config poisoned");
    let mut config = load_config(&service)?;
    let index = config
        .sources
        .iter()
        .position(|source| source.id == id)
        .ok_or_else(|| unknown_source(&id))?;
    config.sources.remove(index);
    if config.default_source_id.as_deref() == Some(id.as_str()) {
        config.default_source_id = None;
    }
    let config = config.validated()?;
    service.cancel_source(&id);
    service.secrets()?.delete(&id)?;
    super::state::delete_all_for_source(&service.dirs().state_dir, &id)?;
    super::config::save(&service.dirs().config_dir, &config)?;
    drop(guard);
    service.reload_config();
    broadcast_config(&app, &service);
    Ok(())
}

#[tauri::command]
pub fn sync_set_default_source(app: AppHandle, id: Option<String>) -> Result<(), FileError> {
    let service = service(&app)?;
    let guard = CONFIG_LOCK.lock().expect("sync config poisoned");
    let mut config = load_config(&service)?;
    if let Some(id) = &id
        && !config.sources.iter().any(|source| &source.id == id)
    {
        return Err(unknown_source(id));
    }
    config.default_source_id = id;
    let config = config.validated()?;
    super::config::save(&service.dirs().config_dir, &config)?;
    drop(guard);
    service.reload_config();
    broadcast_config(&app, &service);
    Ok(())
}

#[tauri::command]
pub async fn sync_test_source(
    app: AppHandle,
    source: SourceInput,
    secret: Option<String>,
) -> Result<TestReport, FileError> {
    let service = service(&app)?;
    // An existing source keeps its secret unless a new one is sent.
    let secret = match secret.filter(|secret| !secret.is_empty()) {
        Some(secret) => secret,
        None if source.id.is_empty() => return Err(missing_secret()),
        None => {
            let _guard = CONFIG_LOCK.lock().expect("sync config poisoned");
            verify_secret_target(&service.config()?, &source)?;
            service
                .secrets()?
                .get(&source.id)?
                .ok_or_else(missing_secret)?
        }
    };
    let source = SourceConfig {
        id: match source.id.is_empty() {
            true => super::config::new_source_id(),
            false => source.id.clone(),
        },
        name: source.name,
        kind: source.kind,
        root: source.root,
        s3: source.s3,
        webdav: source.webdav,
        gdrive: source.gdrive,
        capabilities: None,
    };
    // The same rules as a saved source: the probe must not reach an address
    // a sync could not.
    let source = SyncConfig {
        sources: vec![source],
        ..SyncConfig::default()
    }
    .validated()?
    .sources
    .pop()
    .ok_or_else(empty_source)?;
    remote::init_opendal()?;
    Ok(test_source(&source, &secret).await)
}

/// Turns a sync on or off for a project, and stores how it is named remotely
/// and how often it syncs. Turning it on starts a run when a default source exists.
#[tauri::command]
pub fn sync_set_project(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    enabled: bool,
    remote_name: String,
    auto_interval_sec: u32,
) -> Result<ProjectBinding, FileError> {
    let service = service(&app)?;
    let guard = CONFIG_LOCK.lock().expect("sync config poisoned");
    let normalized = authorized_root(&state, &service, &root, enabled)?;
    let binding = ProjectBinding {
        root: normalized.clone(),
        remote_name,
        enabled,
        auto_interval_sec,
    };
    let mut config = load_config(&service)?;
    let was_enabled = config
        .projects
        .iter()
        .position(|stored| stored.root == normalized)
        .map(|index| {
            let was_enabled = config.projects[index].enabled;
            config.projects[index] = binding.clone();
            was_enabled
        })
        .unwrap_or(false);
    if !config
        .projects
        .iter()
        .any(|stored| stored.root == normalized)
    {
        config.projects.push(binding.clone());
    }
    let config = config.validated()?;
    let binding = config
        .projects
        .iter()
        .find(|b| b.root == normalized)
        .cloned()
        .ok_or_else(|| unavailable("missing project binding"))?;
    if enabled {
        super::ignore::ensure_template(Path::new(&normalized))?;
    }
    super::config::save(&service.dirs().config_dir, &config)?;
    drop(guard);
    service.reload_config();
    broadcast_config(&app, &service);
    if !enabled {
        service.cancel_project(&normalized);
    }
    if enabled && !was_enabled && config.default_source_id.is_some() {
        // A run already going takes the request as its rerun, which is
        // the outcome wanted; it is no failure of turning the sync on.
        match service.run_now(&normalized, None, SyncMode::TwoWay) {
            Err(error) if error.code == FileErrorCode::PathExists => {}
            Ok(_) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(binding)
}

#[tauri::command]
pub fn sync_project_opened(app: AppHandle, root: String) {
    let Ok(service) = service(&app) else {
        return;
    };
    if let Ok(root) = super::config::normalize_project_root(&root) {
        service.on_project_opened(&root);
    }
}

/// Starts a run and returns its id.
#[tauri::command]
pub fn sync_run(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    source_id: Option<String>,
    mode: SyncMode,
) -> Result<String, FileError> {
    let service = service(&app)?;
    let root = authorized_root(&state, &service, &root, true)?;
    service.run_now(&root, source_id.as_deref(), mode)
}

#[tauri::command]
pub fn sync_cancel(app: AppHandle, job_id: String) -> Result<(), FileError> {
    let service = service(&app)?;
    match service.cancel(&job_id) {
        true => Ok(()),
        false => Err(unknown_job(&job_id)),
    }
}

#[tauri::command]
pub fn sync_pending_confirms(
    app: AppHandle,
) -> Result<Vec<super::job::SyncConfirmRequest>, FileError> {
    Ok(service(&app)?.pending_confirms())
}

#[tauri::command]
pub fn sync_confirm(app: AppHandle, job_id: String, accept: bool) -> Result<(), FileError> {
    let service = service(&app)?;
    match service.confirm(&job_id, accept) {
        true => Ok(()),
        false => Err(unknown_job(&job_id)),
    }
}

#[tauri::command]
pub fn sync_status(app: AppHandle, root: String) -> Result<ProjectSyncStatus, FileError> {
    let service = service(&app)?;
    let root = super::config::normalize_project_root(&root)?;
    Ok(service.status(&root))
}

#[tauri::command]
pub async fn sync_read_rules(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
) -> Result<super::ignore::RuleSettings, FileError> {
    let service = service(&app)?;
    let root = authorized_root(&state, &service, &root, true)?;
    tauri::async_runtime::spawn_blocking(move || super::ignore::read_settings(Path::new(&root)))
        .await
        .map_err(|error| unavailable(&error.to_string()))?
}

#[tauri::command]
pub async fn sync_save_rules(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    expected: Option<String>,
    text: String,
) -> Result<super::ignore::RuleSettings, FileError> {
    let service = service(&app)?;
    let root = authorized_root(&state, &service, &root, true)?;
    tauri::async_runtime::spawn_blocking(move || {
        super::ignore::save_settings(Path::new(&root), expected, text)
    })
    .await
    .map_err(|error| unavailable(&error.to_string()))?
}

/// How many ignored paths a preview lists.
const PREVIEW_IGNORED: usize = 200;

#[tauri::command]
pub async fn sync_preview(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
) -> Result<PreviewResult, FileError> {
    let service = service(&app)?;
    let root = authorized_root(&state, &service, &root, true)?;
    let (file_count, total_bytes, ignored_paths) =
        tauri::async_runtime::spawn_blocking(move || {
            preview(Path::new(&root), service.config()?.limits.max_file_bytes)
        })
        .await
        .map_err(|error| unavailable(&error.to_string()))??;
    Ok(PreviewResult {
        file_count,
        total_bytes,
        ignored_paths,
    })
}

/// Counts what a sync of the project would upload and lists what the rules
/// leave out. A project without a rule file is judged by the default rules,
/// which are what it receives when a sync is turned on.
fn preview(root: &Path, max_file_bytes: u64) -> Result<(usize, u64, Vec<String>), FileError> {
    let rules = IgnoreRules::load(root);
    let mut file_count = 0usize;
    let mut total_bytes = 0u64;
    let mut ignored_paths = Vec::new();
    let mut entries = walkdir::WalkDir::new(root)
        .follow_root_links(false)
        .into_iter();
    while let Some(entry) = entries.next() {
        let entry = entry.map_err(|error| preview_failed(root, &error.to_string()))?;
        if entry.depth() == 0 {
            continue;
        }
        let Some(rel) = super::relpath::RelPath::from_local(root, entry.path()).ok() else {
            continue;
        };
        let is_dir = entry.file_type().is_dir();
        if rules.is_ignored_path(&rel, is_dir) {
            if is_dir {
                entries.skip_current_dir();
            }
            if ignored_paths.len() < PREVIEW_IGNORED {
                ignored_paths.push(rel.as_str().to_owned());
            }
            continue;
        }
        let is_file = entry.file_type().is_file();
        if is_file
            && let Ok(meta) = entry.metadata()
            && meta.len() <= max_file_bytes
        {
            file_count += 1;
            total_bytes += meta.len();
        }
    }
    Ok((file_count, total_bytes, ignored_paths))
}

fn preview_failed(root: &Path, detail: &str) -> FileError {
    FileError::new(
        FileErrorCode::Unknown,
        format!("cannot walk {}: {detail}", root.display()),
        true,
    )
}

fn unknown_job(job_id: &str) -> FileError {
    FileError::new(
        FileErrorCode::NotFound,
        format!("no sync job {job_id}"),
        false,
    )
}

/// Opens the file manager on the backups of a project, or on one backup of
/// it. A backup is addressed by its path below the application's backup
/// directory, which starts with the project's own folder; anything that
/// leaves that folder is refused.
#[tauri::command]
pub fn sync_reveal_backups(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    backup_rel_path: Option<String>,
) -> Result<(), FileError> {
    let service = service(&app)?;
    let root = authorized_root(&state, &service, &root, false)?;
    let backup_root = &service.dirs().backup_root;
    // The folder of a project starts with its hash, which is the first 16
    // characters of the name every backup of it lies below.
    let prefix = super::state::snapshot_key(&root, "");
    if backup_rel_path.is_none() {
        std::fs::create_dir_all(backup_root)
            .map_err(|error| io_error(&backup_root.to_string_lossy(), &error))?;
    }
    let base = existing(backup_root)?;
    let target = match backup_rel_path {
        None => project_backup_dir(backup_root, &prefix),
        Some(rel) => backup_target(backup_root, &prefix, &base, &rel)?,
    };
    let target = existing(&target)?;
    if !target.starts_with(&base) {
        return Err(outside_backup());
    }
    tauri_plugin_opener::reveal_item_in_dir(target)
        .map_err(|error| FileError::new(FileErrorCode::Unknown, error.to_string(), true))
}

/// The path a `backupRelPath` names, below the canonical backup directory.
/// The first segment must be the project's own folder, so a path of another
/// project, or a symlink that leaves it, is refused.
fn backup_target(
    backup_root: &Path,
    prefix: &str,
    base: &Path,
    rel: &str,
) -> Result<PathBuf, FileError> {
    if rel.contains('\\') || !first_segment(rel).starts_with(prefix) {
        return Err(outside_backup());
    }
    let target = existing(&inside(backup_root, rel)?)?;
    let rest = target.strip_prefix(base).map_err(|_| outside_backup())?;
    match rest.components().next() {
        Some(std::path::Component::Normal(part)) if part.to_string_lossy().starts_with(prefix) => {
            Ok(target)
        }
        _ => Err(outside_backup()),
    }
}

/// The first segment of a path as the interface sends it.
fn first_segment(rel: &str) -> &str {
    rel.split('/').next().unwrap_or("")
}

/// The one folder of a project below the backup directory. A project synced
/// with more than one source has one per source, in which case the backup
/// directory itself is opened.
fn project_backup_dir(backup_root: &Path, prefix: &str) -> PathBuf {
    let Ok(entries) = std::fs::read_dir(backup_root) else {
        return backup_root.to_path_buf();
    };
    let mut own: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(prefix))
        })
        .collect();
    own.sort();
    match own.len() {
        1 => own.remove(0),
        _ => backup_root.to_path_buf(),
    }
}

/// Joins a path the interface sent below a base, refusing anything that is
/// not a plain relative one.
fn inside(base: &Path, rel: &str) -> Result<PathBuf, FileError> {
    let rel = Path::new(rel);
    if rel.is_absolute() {
        return Err(outside_backup());
    }
    let mut target = base.to_path_buf();
    for component in rel.components() {
        match component {
            std::path::Component::Normal(part) => target.push(part),
            std::path::Component::CurDir => {}
            _ => return Err(outside_backup()),
        }
    }
    Ok(target)
}

/// The path as the file system spells it, when it exists.
fn existing(path: &Path) -> Result<PathBuf, FileError> {
    std::fs::canonicalize(path)
        .map_err(|error| crate::error::io_error(&path.to_string_lossy(), &error))
}

fn outside_backup() -> FileError {
    FileError::new(
        FileErrorCode::AssetOutsideRoot,
        "the path is not inside the backup directory of this project",
        false,
    )
}

/// The remote folder a connection test writes its object into, and the
/// object. Both are removed again when the test ends.
const PROBE_FOLDER: &str = ".mivark-probe";

const PROBE_BODY: &[u8] = b"mivark sync connection test\n";
const PROBE_DEVICE: &str = "00000000000000000000000000000000";
/// Any value the test can recognize when it reads the object back.
const PROBE_MTIME_MS: i64 = 1_700_000_000_000;
const EVERY_CAPABILITY: Capabilities = Capabilities {
    user_metadata: true,
    conditional_write: true,
    recursive_list: true,
};
const NO_CONDITION: Capabilities = Capabilities {
    conditional_write: false,
    ..EVERY_CAPABILITY
};

/// A connection test in progress. Every step is recorded as it is run.
#[derive(Default)]
struct Test {
    steps: Vec<TestStep>,
    recursive_list: bool,
    user_metadata: bool,
    conditional_write: bool,
}

impl Test {
    /// Runs a step a sync needs and records it. A failed step returns its
    /// error, which ends the test.
    fn step<T>(
        &mut self,
        name: &'static str,
        outcome: Result<T, FileError>,
    ) -> Result<T, FileError> {
        let (ok, message) = match &outcome {
            Ok(_) => (true, String::new()),
            Err(error) => (false, error.message.clone()),
        };
        self.steps.push(TestStep {
            name: name.to_owned(),
            ok,
            message,
        });
        outcome
    }

    /// Records what the test found about a capability. A missing one is no
    /// failure of the test, so the step only says so.
    fn capability(&mut self, name: &'static str, found: bool, missing: &'static str) {
        self.steps.push(TestStep {
            name: name.to_owned(),
            ok: found,
            message: if found {
                String::new()
            } else {
                missing.to_owned()
            },
        });
    }
}

/// Goes through the steps a connection test is made of, in order, and stops
/// at the first that fails. `ok` says every step a sync needs succeeded.
pub(super) async fn test_source(source: &SourceConfig, secret: &str) -> TestReport {
    let mut test = Test::default();
    let run = async {
        let op = test.step("connect", remote::build_operator(source, "", secret, 1))?;
        let rules = IgnoreRules::with_default_template();
        let disabled = source
            .webdav
            .as_ref()
            .is_some_and(|w| w.disable_depth_infinity);
        let listed = if disabled {
            remote::list(&op, &rules, false).await
        } else {
            match remote::list(&op, &rules, true).await {
                Ok(page) => {
                    test.recursive_list = true;
                    Ok(page)
                }
                Err(_) => remote::list(&op, &rules, false).await,
            }
        };
        test.step("list", listed.map(|_| ()))?;
        let dir = tempfile::tempdir().map_err(|e| io_error("sync probe", &e))?;
        let probe = RelPath::from_remote(&format!(
            "{PROBE_FOLDER}/{:032x}.bin",
            rand::random::<u128>()
        ))?;
        let probed = probe_object(&mut test, &op, &probe, dir.path()).await;
        let cleanup = remote::delete(&op, &probe, None, NO_CONDITION)
            .await
            .map(|_| ());
        if source.kind == super::config::SourceKind::Webdav {
            let folder = format!("{PROBE_FOLDER}/");
            if op.list(&folder).await.is_ok_and(|entries| {
                entries
                    .iter()
                    .all(|e| e.path().trim_matches('/') == PROBE_FOLDER)
            }) {
                let _ = op.delete(&folder).await;
            }
        }
        test.step("delete probe object", cleanup)?;
        probed
    }
    .await;
    TestReport {
        ok: run.is_ok(),
        steps: test.steps,
        capabilities: ProbedCapabilities {
            user_metadata: test.user_metadata,
            conditional_write: test.conditional_write,
            recursive_list: test.recursive_list,
        },
    }
}

/// Writes an object with the sync metadata, reads its metadata and content
/// back, and asks for a write the storage must refuse.
async fn probe_object(
    test: &mut Test,
    op: &Operator,
    probe: &RelPath,
    dir: &Path,
) -> Result<(), FileError> {
    let upload = dir.join("upload");
    std::fs::write(&upload, PROBE_BODY)
        .map_err(|error| io_error(&upload.to_string_lossy(), &error))?;
    let size = PROBE_BODY.len() as u64;
    let sha256 = crate::files::sha256_hex(PROBE_BODY);
    let meta = WriteMeta {
        sha256: sha256.clone(),
        mtime_ms: PROBE_MTIME_MS,
        device: PROBE_DEVICE.to_owned(),
    };
    let mut write = remote::write_from_file(
        op,
        probe,
        &upload,
        size,
        &meta,
        WriteCondition::Unconditional,
        NO_CONDITION,
    )
    .await;
    let retried = write.is_err();
    if retried {
        write = remote::write_from_file(
            op,
            probe,
            &upload,
            size,
            &meta,
            WriteCondition::Unconditional,
            Capabilities::default(),
        )
        .await;
    }
    test.step("write probe object", write)?;
    let stored = test.step("stat probe object", remote::stat_meta(op, probe).await)?;
    test.user_metadata = !retried
        && stored.is_some_and(|stored: RemoteMeta| {
            stored.sha256.as_deref() == Some(sha256.as_str())
                && stored.mtime_ms == Some(PROBE_MTIME_MS)
        });
    let found = test.user_metadata;
    test.capability(
        "user metadata",
        found,
        "the source does not keep the modification time and hash with a file",
    );
    // The object exists, so a storage that honours the condition refuses.
    let again = remote::write_from_file(
        op,
        probe,
        &upload,
        size,
        &meta,
        WriteCondition::CreateOnly,
        Capabilities {
            user_metadata: false,
            ..EVERY_CAPABILITY
        },
    )
    .await;
    test.conditional_write = again.is_err_and(|error| error.code == FileErrorCode::ConditionFailed);
    let found = test.conditional_write;
    test.capability(
        "conditional write",
        found,
        "the source overwrites without checking the condition",
    );
    let download = dir.join("download");
    test.step(
        "read probe object",
        remote::read_to_file(op, probe, &download)
            .await
            .and_then(|hash| match hash {
                Some(hash) if hash == sha256 => Ok(()),
                Some(_) => Err(FileError::new(
                    FileErrorCode::Unknown,
                    "the probe object came back changed",
                    true,
                )),
                None => Err(FileError::new(
                    FileErrorCode::NotFound,
                    "the probe object is gone",
                    true,
                )),
            }),
    )
}

/// The id the saved source gets, and the capabilities it is saved with: a
/// probe the interface sent for the settings as entered, else the ones the
/// source had when its connection settings did not change.
fn merge_capabilities(
    config: &SyncConfig,
    stored: Option<usize>,
    input: &SourceInput,
) -> (String, Option<ProbedCapabilities>) {
    let stored_source = stored.map(|index| &config.sources[index]);
    let id = stored_source
        .map(|source| source.id.clone())
        .unwrap_or_else(super::config::new_source_id);
    let capabilities = input.capabilities.or_else(|| {
        stored_source
            .filter(|source| same_settings(source, input))
            .and_then(|source| source.capabilities)
    });
    (id, capabilities)
}

/// Whether two descriptions of a source reach the same storage the same way.
/// The name is left out: it is a label, and changing it does not invalidate
/// what a connection test found.
fn same_settings(stored: &SourceConfig, input: &SourceInput) -> bool {
    stored.kind == input.kind
        && stored.root == input.root
        && stored.s3 == input.s3
        && stored.webdav == input.webdav
        && stored.gdrive == input.gdrive
}

fn verify_secret_target(config: &SyncConfig, input: &SourceInput) -> Result<(), FileError> {
    let stored = config
        .sources
        .iter()
        .find(|source| source.id == input.id)
        .ok_or_else(missing_secret)?;
    if stored.kind != input.kind
        || stored.s3 != input.s3
        || stored.gdrive != input.gdrive
        || stored.webdav.as_ref().map(|w| (&w.endpoint, &w.username))
            != input.webdav.as_ref().map(|w| (&w.endpoint, &w.username))
    {
        return Err(FileError::new(
            FileErrorCode::AuthFailed,
            "enter the secret again after changing connection settings",
            true,
        ));
    }
    Ok(())
}

fn unknown_source(id: &str) -> FileError {
    FileError::new(
        FileErrorCode::NotFound,
        format!("no sync source {id}"),
        false,
    )
}

fn missing_secret() -> FileError {
    FileError::new(
        FileErrorCode::AuthFailed,
        "the secret of this source is missing",
        true,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "/notes/project";
    const OTHER_ROOT: &str = "/elsewhere";
    const ENDPOINT: &str = "https://s3.example.com";

    #[test]
    fn preview_follows_saved_rules_before_enabling_sync() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("node_modules")).unwrap();
        std::fs::write(root.join("notes.log"), "x").unwrap();
        assert_eq!(preview(root, 1024).unwrap().2, ["node_modules"]);
        super::super::ignore::save_settings(root, None, "*.log\n".into()).unwrap();
        assert_eq!(preview(root, 1024).unwrap().2, ["notes.log"]);
    }

    #[test]
    fn preview_respects_file_limit() {
        let dir = temp_dir();
        std::fs::write(dir.join("small.md"), "12").unwrap();
        std::fs::write(dir.join("large.md"), "123").unwrap();
        assert_eq!(preview(&dir, 2).unwrap(), (1, 2, vec![]));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn prefix() -> String {
        super::super::state::snapshot_key(ROOT, "")
    }

    fn temp_dir() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("mivark-reveal-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A backup directory holding one backup of `ROOT`, below the canonical
    /// base a reveal works from.
    fn with_backups(test: impl FnOnce(&Path, &Path)) {
        let dir = temp_dir();
        std::fs::create_dir_all(dir.join("backups").join(prefix()).join("20260101-000000"))
            .unwrap();
        std::fs::write(
            dir.join("backups")
                .join(prefix())
                .join("20260101-000000/notes.md.local"),
            b"x",
        )
        .unwrap();
        // The command works from the canonical backup directory.
        let base = std::fs::canonicalize(dir.join("backups")).unwrap();
        test(&base, &base.join(prefix()).join("20260101-000000"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn rel_of(prefix: &str) -> String {
        format!("{prefix}/20260101-000000/notes.md.local")
    }

    #[test]
    fn a_backup_of_the_project_is_accepted() {
        with_backups(|base, backup| {
            let target = backup_target(base, &prefix(), base, &rel_of(&prefix())).unwrap();
            assert_eq!(
                target,
                std::fs::canonicalize(backup.join("notes.md.local")).unwrap()
            );
        });
    }

    #[test]
    fn the_project_folder_itself_is_accepted() {
        with_backups(|base, _| {
            let target = backup_target(base, &prefix(), base, &prefix()).unwrap();
            assert_eq!(target, base.join(prefix()));
        });
    }

    #[test]
    fn a_path_that_climbs_out_of_the_backup_directory_is_refused() {
        with_backups(|base, _| {
            let rel = format!("{}/20260101-000000/../../outside.md", prefix());
            let error = backup_target(base, &prefix(), base, &rel).unwrap_err();
            assert_eq!(error.code, FileErrorCode::AssetOutsideRoot);
        });
    }

    #[test]
    fn the_folder_of_another_project_is_refused() {
        with_backups(|base, _| {
            let other = super::super::state::snapshot_key(OTHER_ROOT, "");
            let error = backup_target(base, &prefix(), base, &rel_of(&other)).unwrap_err();
            assert_eq!(error.code, FileErrorCode::AssetOutsideRoot);
        });
    }

    #[test]
    fn an_absolute_path_and_a_backslash_are_refused() {
        with_backups(|base, backup| {
            let _ = backup;
            let absolute = backup.to_string_lossy().into_owned();
            assert_eq!(
                backup_target(base, &prefix(), base, &absolute)
                    .unwrap_err()
                    .code,
                FileErrorCode::AssetOutsideRoot
            );
            let slashed = rel_of(&prefix()).replace('/', "\\");
            assert_eq!(
                backup_target(base, &prefix(), base, &slashed)
                    .unwrap_err()
                    .code,
                FileErrorCode::AssetOutsideRoot
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_that_leaves_the_project_folder_is_refused() {
        with_backups(|base, backup| {
            let elsewhere = temp_dir();
            std::fs::write(elsewhere.join("secret.md"), b"s").unwrap();
            std::fs::remove_file(backup.join("notes.md.local")).unwrap();
            std::os::unix::fs::symlink(&elsewhere, backup.join("notes.md.local")).unwrap();
            let error = backup_target(base, &prefix(), base, &rel_of(&prefix())).unwrap_err();
            assert_eq!(error.code, FileErrorCode::AssetOutsideRoot);
            std::fs::remove_dir_all(elsewhere).unwrap();
        });
    }

    #[test]
    fn without_a_backup_path_the_project_folder_is_chosen() {
        with_backups(|base, backup| {
            assert_eq!(
                project_backup_dir(base, &prefix()),
                backup.parent().unwrap()
            );
        });
    }

    #[test]
    fn without_a_backup_path_several_sources_open_the_backup_directory() {
        with_backups(|base, _| {
            // The folder of a second source of the same project.
            let second = format!("{}src_000000000001", prefix());
            std::fs::create_dir_all(base.join(&second)).unwrap();
            assert_eq!(project_backup_dir(base, &prefix()), base);
        });
    }

    fn source_input(id: &str, endpoint: &str) -> SourceInput {
        SourceInput {
            id: id.to_owned(),
            name: "Notes".to_owned(),
            kind: super::super::config::SourceKind::S3,
            root: "notes".to_owned(),
            s3: Some(super::super::config::S3Settings {
                preset: super::super::config::S3Preset::Custom,
                endpoint: endpoint.to_owned(),
                region: "us-east-1".to_owned(),
                bucket: "b".to_owned(),
                access_key_id: "key".to_owned(),
                path_style: true,
            }),
            webdav: None,
            gdrive: None,
            capabilities: None,
        }
    }

    fn probed(user_metadata: bool) -> ProbedCapabilities {
        ProbedCapabilities {
            user_metadata,
            conditional_write: true,
            recursive_list: true,
        }
    }

    fn config_with(capabilities: Option<ProbedCapabilities>) -> SyncConfig {
        let source = SourceConfig {
            id: "src_0123456789ab".to_owned(),
            name: "Notes".to_owned(),
            kind: super::super::config::SourceKind::S3,
            root: "notes".to_owned(),
            s3: source_input("", ENDPOINT).s3,
            webdav: None,
            gdrive: None,
            capabilities,
        };
        SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        }
    }

    #[test]
    fn secret_reuse_checks_provider_and_destination() {
        let config = config_with(None);
        let mut input = source_input("src_0123456789ab", ENDPOINT);
        assert!(verify_secret_target(&config, &input).is_ok());
        input.s3.as_mut().unwrap().endpoint = "https://other.example.com".into();
        assert!(verify_secret_target(&config, &input).is_err());
        input.s3 = config.sources[0].s3.clone();
        input.kind = super::super::config::SourceKind::Webdav;
        assert!(verify_secret_target(&config, &input).is_err());
    }

    #[test]
    fn a_probe_sent_with_the_source_is_saved() {
        let config = config_with(None);
        let mut input = source_input("src_0123456789ab", ENDPOINT);
        input.capabilities = Some(probed(true));
        let (id, capabilities) = merge_capabilities(&config, Some(0), &input);
        assert_eq!(id, "src_0123456789ab");
        assert_eq!(capabilities, Some(probed(true)));
    }

    #[test]
    fn an_edit_that_keeps_the_connection_settings_keeps_the_capabilities() {
        let config = config_with(Some(probed(true)));
        let mut input = source_input("src_0123456789ab", ENDPOINT);
        input.name = "Renamed".to_owned();
        let (_, capabilities) = merge_capabilities(&config, Some(0), &input);
        assert_eq!(capabilities, Some(probed(true)));
    }

    #[test]
    fn an_edit_that_changes_the_connection_settings_drops_the_capabilities() {
        let config = config_with(Some(probed(true)));
        let input = source_input("src_0123456789ab", "https://other.example.com");
        let (_, capabilities) = merge_capabilities(&config, Some(0), &input);
        assert_eq!(capabilities, None);
    }

    #[test]
    fn a_new_source_gets_an_id_and_no_capabilities_of_another() {
        let config = config_with(Some(probed(true)));
        let input = source_input("", ENDPOINT);
        let (id, capabilities) = merge_capabilities(&config, None, &input);
        assert!(super::super::config::is_source_id(&id));
        assert_eq!(capabilities, None);
    }
}
