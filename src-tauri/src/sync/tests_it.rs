use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use opendal::{ErrorKind, Operator, services::S3, services::Webdav};

use crate::error::{FileError, FileErrorCode};

use super::config::{ProbedCapabilities, S3Preset, S3Settings, SourceConfig, SourceKind};
use super::exec::{RunOutcome, SkipReasonRun};
use super::ignore::IgnoreRules;
use super::job::{
    RunEvents, RunSpec, SyncConfirmRequest, SyncPaths, SyncProgress, SyncState, run_sync_once,
};
use super::plan::{Side, SyncMode};
use super::relpath::RelPath;
use super::remote::{
    Capabilities, RemoteMeta, WriteCondition, WriteMeta, build_operator, delete, init_opendal,
    list, read_to_file, stat_meta, wrap_operator, write_from_file,
};
use super::scan::SkipReason;

const CONCURRENCY: usize = 4;
const META_KEY: &str = "mivark-sha256";

type Step = (&'static str, Result<String, String>);

struct Report {
    steps: Vec<Step>,
}

impl Report {
    fn push(&mut self, name: &'static str, outcome: Result<String, String>) {
        self.steps.push((name, outcome));
    }

    fn push_step(&mut self, step: Step) {
        self.steps.push(step);
    }

    fn print(&self, title: &str) {
        println!("\n== {title} ==");
        for (name, outcome) in &self.steps {
            match outcome {
                Ok(detail) => println!("{name}: OK ({detail})"),
                Err(err) => println!("{name}: FAIL ({err})"),
            }
        }
    }

    fn failures(&self) -> Vec<&'static str> {
        self.steps
            .iter()
            .filter(|(_, outcome)| outcome.is_err())
            .map(|(name, _)| *name)
            .collect()
    }
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run scripts/sync-it.sh"))
}

fn describe(error: opendal::Error) -> String {
    format!("{:?}: {}", error.kind(), error.message())
}

fn unique_root(label: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("mivark-it-probe/{label}-{nanos}")
}

fn s3_operator() -> Operator {
    init_opendal().unwrap();
    let builder = S3::default()
        .endpoint(&env("MIVARK_IT_S3_ENDPOINT"))
        .region("us-east-1")
        .bucket(&env("MIVARK_IT_S3_BUCKET"))
        .access_key_id(&env("MIVARK_IT_S3_KEY"))
        .secret_access_key(&env("MIVARK_IT_S3_SECRET"))
        .disable_config_load()
        .disable_ec2_metadata();
    wrap_operator(Operator::new(builder).unwrap(), CONCURRENCY)
}

fn webdav_operator() -> Operator {
    init_opendal().unwrap();
    let builder = Webdav::default()
        .endpoint(&env("MIVARK_IT_DAV_ENDPOINT"))
        .username(&env("MIVARK_IT_DAV_USER"))
        .password(&env("MIVARK_IT_DAV_PASS"));
    wrap_operator(Operator::new(builder).unwrap(), CONCURRENCY)
}

async fn list_recursive(op: &Operator, root: &str) -> Result<String, String> {
    let entries = op.list_with(root).recursive(true).await.map_err(describe)?;
    let mut paths: Vec<String> = entries.iter().map(|e| e.path().to_string()).collect();
    paths.sort();
    Ok(paths.join(", "))
}

async fn write_and_read_metadata(op: &Operator, file: &str) -> Result<String, String> {
    op.write_with(file, "first")
        .user_metadata([(META_KEY.to_string(), "abc123".to_string())])
        .await
        .map_err(describe)?;
    let meta = op.stat(file).await.map_err(describe)?;
    let value = meta.user_metadata().and_then(|values| values.get(META_KEY));
    match value {
        Some("abc123") => Ok("mivark-sha256 read back via stat".into()),
        Some(other) => Err(format!("unexpected value {other:?}")),
        None => Err("user metadata missing after stat".into()),
    }
}

async fn expect_write_outcome<F, Fut>(name: &'static str, expect_success: bool, attempt: F) -> Step
where
    F: FnOnce() -> Fut,
    Fut: IntoFuture<Output = opendal::Result<opendal::Metadata>>,
{
    let outcome = attempt().into_future().await;
    match (expect_success, outcome) {
        (false, Err(error)) if error.kind() == ErrorKind::ConditionNotMatch => {
            (name, Ok("ConditionNotMatch".into()))
        }
        (true, Ok(_)) => (name, Ok("accepted".into())),
        (false, Ok(_)) => (
            name,
            Err("write succeeded although the condition should fail".into()),
        ),
        (true, Err(error)) => (name, Err(describe(error))),
        (false, Err(error)) => (
            name,
            Err(format!(
                "expected ConditionNotMatch, got {:?}: {}",
                error.kind(),
                error.message()
            )),
        ),
    }
}

async fn stat_tags(op: &Operator, file: &str) -> Result<(String, String), String> {
    let meta = op.stat(file).await.map_err(describe)?;
    let etag = meta.etag().ok_or_else(|| "etag missing".to_string())?;
    let modified = meta
        .last_modified()
        .ok_or_else(|| "last_modified missing".to_string())?;
    Ok((etag.to_string(), format!("{modified:?}")))
}

async fn delete_and_verify(op: &Operator, paths: &[&str]) -> Result<String, String> {
    for path in paths {
        op.delete(path).await.map_err(describe)?;
    }
    for path in paths {
        match op.stat(path).await {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(describe(error)),
            Ok(_) => return Err(format!("{path} still exists after delete")),
        }
    }
    Ok(format!("{} object(s) removed and absent", paths.len()))
}

async fn run_probe(op: &Operator, root: &str) -> Report {
    let file = format!("{root}/probe.txt");
    let nested = format!("{root}/nested/deep.txt");
    let mut report = Report { steps: Vec::new() };

    op.write(&nested, "nested").await.unwrap();
    report.push("1 list recursive", list_recursive(op, root).await);
    report.push(
        "2 write + stat user metadata",
        write_and_read_metadata(op, &file).await,
    );
    report.push_step(
        expect_write_outcome("3 write if_not_exists on existing", false, || {
            op.write_with(&file, "third").if_not_exists(true)
        })
        .await,
    );

    let tags = stat_tags(op, &file).await;
    report.push(
        "5 stat etag + last_modified",
        tags.clone()
            .map(|(etag, modified)| format!("etag={etag}, last_modified={modified}")),
    );

    let current = tags.as_ref().map(|(etag, _)| etag.clone());
    let etag = current.clone().unwrap_or_default();
    report.push_step(
        expect_write_outcome("4a write if_match(current etag)", true, || {
            op.write_with(&file, "second").if_match(&etag)
        })
        .await,
    );

    let stale = current.unwrap_or_else(|_| "\"stale-etag\"".to_string());
    report.push_step(
        expect_write_outcome("4 write if_match(stale etag)", false, || {
            op.write_with(&file, "second").if_match(&stale)
        })
        .await,
    );
    report.push("6 delete", delete_and_verify(op, &[&file, &nested]).await);
    report
}

/// Capabilities a backend must provide for the sync engine to work at all.
const REQUIRED: [&str; 4] = [
    "1 list recursive",
    "5 stat etag + last_modified",
    "4a write if_match(current etag)",
    "6 delete",
];

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn probe_s3() {
    let op = s3_operator();
    let root = unique_root("s3");
    let report = run_probe(&op, &root).await;
    report.print("S3 (RustFS) capability probe");
    assert!(report.failures().is_empty(), "S3 probe has failures");
}

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn probe_webdav() {
    let op = webdav_operator();
    let root = unique_root("dav");
    let report = run_probe(&op, &root).await;
    report.print("WebDAV (rclone) capability probe");
    let missing: Vec<_> = report
        .failures()
        .into_iter()
        .filter(|name| REQUIRED.contains(name))
        .collect();
    assert!(
        missing.is_empty(),
        "WebDAV probe is missing required capabilities: {missing:?}"
    );
}

fn dav_source() -> SourceConfig {
    SourceConfig {
        id: SCENARIO_SOURCE.into(),
        name: "dav".into(),
        kind: SourceKind::Webdav,
        root: "mivark-it-scenario".into(),
        s3: None,
        gdrive: None,
        capabilities: None,
        webdav: Some(super::config::WebdavSettings {
            endpoint: env("MIVARK_IT_DAV_ENDPOINT"),
            username: env("MIVARK_IT_DAV_USER"),
            allow_insecure_http: true,
            ..super::config::WebdavPreset::Generic.settings()
        }),
    }
}

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn webdav_connection_test() {
    let mut source = dav_source();
    source.root.clear();
    for disabled in [false, true] {
        source.webdav.as_mut().unwrap().disable_depth_infinity = disabled;
        let report = super::commands::test_source(&source, &env("MIVARK_IT_DAV_PASS")).await;
        assert!(report.ok, "{:?}", report.steps);
        assert!(!report.capabilities.user_metadata);
        assert!(!report.capabilities.conditional_write);
        assert_eq!(report.capabilities.recursive_list, !disabled);
        assert!(!webdav_operator().exists(".mivark-probe/").await.unwrap());
    }
}

const IT_DEVICE: &str = "0123456789abcdef0123456789abcdef";

struct Layer {
    op: Operator,
    rules: IgnoreRules,
    capabilities: Capabilities,
}

impl Layer {
    fn write_meta(sha256: String) -> WriteMeta {
        WriteMeta {
            sha256,
            mtime_ms: 1_700_000_000_000,
            device: IT_DEVICE.into(),
        }
    }

    async fn put(
        &self,
        key: &str,
        body: &[u8],
        cond: WriteCondition,
    ) -> Result<RemoteMeta, FileError> {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("body");
        std::fs::write(&local, body).unwrap();
        let path = RelPath::from_remote(key).unwrap();
        write_from_file(
            &self.op,
            &path,
            &local,
            body.len() as u64,
            &Self::write_meta(crate::files::sha256_hex(body)),
            cond,
            self.capabilities,
        )
        .await?
        .ok_or_else(|| FileError::new(FileErrorCode::Unknown, "write returned no metadata", false))
    }

    async fn keys(&self, recursive: bool) -> Vec<String> {
        let listed = list(&self.op, &self.rules, recursive)
            .await
            .unwrap()
            .unwrap();
        let mut keys = listed
            .entries
            .iter()
            .map(|entry| entry.path.as_str().to_owned())
            .collect::<Vec<_>>();
        keys.sort();
        keys
    }
}

fn s3_layer(label: &str) -> (Layer, String, tempfile::TempDir) {
    init_opendal().unwrap();
    let project = tempfile::tempdir().unwrap();
    std::fs::write(project.path().join(".mivarkignore"), "ignored/\n").unwrap();
    let source = SourceConfig {
        id: "src_000000000000".into(),
        name: "it".into(),
        kind: SourceKind::S3,
        root: format!("mivark-it-probe/{label}-{}", unique_nanos()),
        s3: Some(S3Settings {
            preset: S3Preset::Custom,
            endpoint: env("MIVARK_IT_S3_ENDPOINT"),
            region: "us-east-1".into(),
            bucket: env("MIVARK_IT_S3_BUCKET"),
            access_key_id: env("MIVARK_IT_S3_KEY"),
            path_style: true,
        }),
        webdav: None,
        gdrive: None,
        capabilities: None,
    };
    let secret = env("MIVARK_IT_S3_SECRET");
    let op = build_operator(&source, "notes", &secret, CONCURRENCY).unwrap();
    let capabilities = Capabilities {
        user_metadata: true,
        conditional_write: true,
        recursive_list: true,
    };
    let root = source.root.clone();
    let layer = Layer {
        op,
        rules: IgnoreRules::load(project.path()),
        capabilities,
    };
    (layer, root, project)
}

fn unique_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

fn large_body() -> Vec<u8> {
    (0..17 * 1024 * 1024usize)
        .map(|index| (index % 251) as u8)
        .collect()
}

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn s3_remote_layer_roundtrip() {
    let (layer, root, _project) = s3_layer("layer");
    let prefix = format!("{root}/notes/");
    let small_body = b"small body".to_vec();
    let large_body = large_body();
    let small = RelPath::from_remote("small.md").unwrap();
    let large = RelPath::from_remote("notes/large.bin").unwrap();

    assert!(
        layer.keys(true).await.is_empty(),
        "prefix {prefix} must start empty"
    );

    let small_written = layer
        .put("small.md", &small_body, WriteCondition::CreateOnly)
        .await
        .unwrap();
    let large_meta = layer
        .put("notes/large.bin", &large_body, WriteCondition::CreateOnly)
        .await
        .unwrap();
    layer
        .put("ignored/secret.md", b"hidden", WriteCondition::CreateOnly)
        .await
        .unwrap();

    let keys = layer.keys(true).await;
    assert_eq!(
        keys,
        ["notes/large.bin", "small.md"],
        "ignored paths stay unlisted"
    );
    assert_eq!(
        layer.keys(false).await,
        keys,
        "level by level equals recursive"
    );

    let meta = stat_meta(&layer.op, &large).await.unwrap().unwrap();
    assert_eq!(meta.size as usize, large_body.len());
    assert_eq!(
        meta.sha256.as_deref(),
        large_meta.sha256.as_deref(),
        "stat returns the hash written with the object"
    );
    assert!(meta.tag.is_some(), "S3 reports an etag");
    assert!(meta.modified_ms.is_some(), "S3 reports last modified");
    assert_eq!(meta.mtime_ms, Some(1_700_000_000_000));
    assert_eq!(meta.device.as_deref(), Some(IT_DEVICE));

    let dir = tempfile::tempdir().unwrap();
    let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");
    let sha256 = read_to_file(&layer.op, &large, &tmp)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sha256, crate::files::sha256_hex(&large_body));
    assert_eq!(
        std::fs::metadata(&tmp).unwrap().len() as usize,
        large_body.len()
    );

    let taken = layer
        .put("small.md", b"second", WriteCondition::CreateOnly)
        .await
        .unwrap_err();
    assert_eq!(taken.code, FileErrorCode::ConditionFailed);

    let stale = layer
        .put(
            "small.md",
            b"third",
            WriteCondition::Replace {
                if_match: "\"stale-etag\"".into(),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(stale.code, FileErrorCode::ConditionFailed);
    let unchanged = stat_meta(&layer.op, &small).await.unwrap().unwrap();
    assert_eq!(
        unchanged.tag, small_written.tag,
        "a refused write leaves the object alone"
    );
    assert_eq!(unchanged.size, small_body.len() as u64);

    let current = stat_meta(&layer.op, &small).await.unwrap().unwrap();
    let replaced = layer
        .put(
            "small.md",
            b"replaced body",
            WriteCondition::Replace {
                if_match: current.tag.clone().unwrap(),
            },
        )
        .await
        .unwrap();
    assert_ne!(replaced.tag, current.tag);

    let stale_delete = delete(
        &layer.op,
        &small,
        Some("\"stale-etag\""),
        layer.capabilities,
    )
    .await
    .unwrap_err();
    assert_eq!(stale_delete.code, FileErrorCode::ConditionFailed);
    assert!(stat_meta(&layer.op, &small).await.unwrap().is_some());

    delete(&layer.op, &small, None, layer.capabilities)
        .await
        .unwrap()
        .unwrap();
    delete(&layer.op, &large, None, layer.capabilities)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stat_meta(&layer.op, &small).await.unwrap(), None);
    // S3 answers a repeated DeleteObject with success, so the idempotent
    // delete reports the state it wanted rather than a missing file.
    delete(&layer.op, &small, None, layer.capabilities)
        .await
        .unwrap()
        .unwrap();
    assert!(
        layer.keys(true).await.is_empty(),
        "every listed object is deleted"
    );
    // Ignoring only hides a path from the listing; it never removes remote data.
    assert!(layer.op.stat("ignored/secret.md").await.is_ok());
}

// ---- The scenarios of plan section 9.2 ------------------------------------
//
// Two directories stand in for two devices. Each keeps its own snapshot and
// backup directory and reaches the same remote prefix, which no other run
// shares.

const SCENARIO_DEVICE_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SCENARIO_DEVICE_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// The id a device reports in the metadata of the objects it writes.
fn device_id(name: &str) -> &'static str {
    match name {
        "b" => SCENARIO_DEVICE_B,
        _ => SCENARIO_DEVICE_A,
    }
}
const SCENARIO_SOURCE: &str = "src_0123456789ab";

/// A device: a project directory and the state a device keeps for it.
struct Device {
    _base: tempfile::TempDir,
    root: PathBuf,
    state_dir: PathBuf,
    backup_root: PathBuf,
    device_id: String,
    /// What the last run was told, in the order it was told.
    log: Arc<Mutex<Vec<Logged>>>,
}

enum Logged {
    State(SyncState),
    Confirm(SyncConfirmRequest),
}

struct Scenario {
    source: SourceConfig,
    secret: String,
    remote_name: String,
    op: Operator,
    devices: Vec<Device>,
}

impl Scenario {
    /// A prefix of its own, so runs do not see each other's objects.
    fn new(label: &str, kind: SourceKind) -> Self {
        init_opendal().unwrap();
        let remote_name = format!("scenario-{label}-{}", unique_nanos());
        let (source, secret) = match kind {
            SourceKind::S3 => (scenario_source(), env("MIVARK_IT_S3_SECRET")),
            SourceKind::Webdav => {
                let mut source = dav_source();
                source.capabilities = Some(ProbedCapabilities {
                    user_metadata: false,
                    conditional_write: false,
                    recursive_list: true,
                });
                (source, env("MIVARK_IT_DAV_PASS"))
            }
            SourceKind::Gdrive => unreachable!(),
        };
        let op = build_operator(&source, &remote_name, &secret, CONCURRENCY).unwrap();
        Self {
            source,
            secret,
            remote_name,
            op,
            devices: Vec::new(),
        }
    }

    /// Adds a device with an empty project of its own. The project root is
    /// a directory with many siblings on a case-insensitive disk, so the
    /// name of the device alone keeps the two apart.
    fn device(&mut self, name: &str) -> usize {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().to_owned();
        self.devices.push(Device {
            _base: temp,
            root: base.join("project"),
            state_dir: base.join("state"),
            backup_root: base.join("backups"),
            device_id: device_id(name).to_owned(),
            log: Arc::new(Mutex::new(Vec::new())),
        });
        let index = self.devices.len() - 1;
        let root = &self.devices[index].root;
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(root.join(".mivarkignore"), ".git/\nnode_modules/\n").unwrap();
        index
    }
}

fn scenario_source() -> SourceConfig {
    SourceConfig {
        id: SCENARIO_SOURCE.to_owned(),
        name: "scenario".to_owned(),
        kind: SourceKind::S3,
        root: "mivark-it-scenario".to_owned(),
        s3: Some(S3Settings {
            preset: S3Preset::Custom,
            endpoint: env("MIVARK_IT_S3_ENDPOINT"),
            region: "us-east-1".to_owned(),
            bucket: env("MIVARK_IT_S3_BUCKET"),
            access_key_id: env("MIVARK_IT_S3_KEY"),
            path_style: true,
        }),
        webdav: None,
        gdrive: None,
        capabilities: Some(ProbedCapabilities {
            user_metadata: true,
            conditional_write: true,
            recursive_list: true,
        }),
    }
}

impl Scenario {
    /// Runs one sync on a device, answering every confirmation with `accept`.
    async fn sync(&self, device: usize) -> RunOutcome {
        self.sync_with(device, SyncMode::TwoWay, true, None).await
    }

    async fn sync_with(
        &self,
        device: usize,
        mode: SyncMode,
        accept: bool,
        hook: Option<super::exec::BeforeCommit>,
    ) -> RunOutcome {
        self.run(
            device,
            RunOptions {
                mode: Some(mode),
                accept,
                hook,
                cancel: Arc::new(AtomicBool::new(false)),
                ..RunOptions::default()
            },
        )
        .await
        .unwrap()
    }

    /// The outcome, or the error the pipeline returned.
    async fn run(&self, device: usize, options: RunOptions) -> Result<RunOutcome, FileError> {
        let RunOptions {
            mode,
            accept,
            hook,
            cancel,
            cancel_after,
            after_listing,
        } = options;
        let device = &self.devices[device];
        let events = Recorder {
            log: &device.log,
            accepts: accept,
            cancel_after,
            cancel: cancel.clone(),
            after_listing: Mutex::new(after_listing),
        };
        let mode = mode.unwrap_or(SyncMode::TwoWay);
        let spec = RunSpec {
            paths: SyncPaths {
                root: device.root.clone(),
                state_dir: device.state_dir.clone(),
                backup_root: device.backup_root.clone(),
                device_id: device.device_id.clone(),
            },
            source: self.source.clone(),
            remote_name: self.remote_name.clone(),
            secret: self.secret.clone(),
            mode,
            max_file_bytes: u64::MAX,
            concurrency: 2,
            workspace_files: Arc::new(std::sync::Mutex::new(())),
            cancel,
            before_commit_hook: hook,
        };
        run_sync_once(
            &format!("job-{label}", label = device.device_id),
            spec,
            &events,
        )
        .await
    }

    /// The object keys of the scenario prefix, sorted.
    async fn remote_keys(&self) -> Vec<String> {
        let mut listed = list(&self.op, &IgnoreRules::with_default_template(), true)
            .await
            .unwrap()
            .unwrap();
        listed.entries.sort_by(|a, b| a.path.cmp(&b.path));
        listed
            .entries
            .into_iter()
            .map(|entry| entry.path.as_str().to_owned())
            .collect()
    }

    /// The names in a directory of a device, sorted.
    fn local(&self, device: usize, dir: &str) -> Vec<String> {
        names_in(&self.devices[device].root.join(dir))
    }

    /// Reads a file of a device.
    fn read(&self, device: usize, rel: &str) -> String {
        std::fs::read_to_string(self.devices[device].root.join(rel)).unwrap()
    }

    async fn cleanup(&self) {
        let parent = build_operator(&self.source, "", &self.secret, CONCURRENCY).unwrap();
        let prefix = format!("{}/", self.remote_name);
        if self.source.kind == SourceKind::Webdav {
            parent.delete_with(&prefix).recursive(true).await.unwrap();
        } else {
            for entry in parent.list_with(&prefix).recursive(true).await.unwrap() {
                parent.delete(entry.path()).await.unwrap();
            }
        }
        assert!(parent.list(&prefix).await.unwrap().is_empty());
    }
}

/// How a scenario drives one run, beyond what it syncs.
#[derive(Default)]
struct RunOptions {
    mode: Option<SyncMode>,
    /// Answers a deletion confirmation.
    accept: bool,
    hook: Option<super::exec::BeforeCommit>,
    cancel: Arc<AtomicBool>,
    /// Sets the cancel flag once this many items are done.
    cancel_after: Option<usize>,
    /// Runs on a thread of its own once the remote is listed.
    after_listing: Option<Box<dyn FnOnce() + Send>>,
}

/// Answers the pipeline and remembers what it was asked.
struct Recorder<'a> {
    log: &'a Arc<Mutex<Vec<Logged>>>,
    accepts: bool,
    /// Set once the run reported this many finished items, as a user
    /// pressing cancel would be.
    cancel_after: Option<usize>,
    cancel: Arc<AtomicBool>,
    /// Runs once, on a thread of its own, when the run has listed the
    /// remote and is about to plan. It lets a test change the remote at that
    /// moment, as another device would, without a mock.
    after_listing: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl RunEvents for Recorder<'_> {
    fn state(&self, state: SyncState) {
        self.log.lock().unwrap().push(Logged::State(state));
        // Taken only for the state it belongs to: an earlier state must not
        // consume it.
        if state != SyncState::Transferring {
            return;
        }
        let action = self.after_listing.lock().unwrap().take();
        if let Some(action) = action {
            std::thread::scope(|scope| scope.spawn(action).join().unwrap());
        }
    }

    fn progress(&self, progress: SyncProgress) {
        if progress.done == self.cancel_after.unwrap_or(usize::MAX) {
            self.cancel.store(true, Ordering::Relaxed);
        }
    }

    fn confirm(&self, request: SyncConfirmRequest) -> impl Future<Output = bool> + Send {
        self.log.lock().unwrap().push(Logged::Confirm(request));
        std::future::ready(self.accepts)
    }
}

fn names_in(dir: &Path) -> Vec<String> {
    let mut names = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    names.sort();
    names
}

fn put(root: &Path, rel: &str, body: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
}

/// Sets the modification time of a file, so the rule that compares times
/// has a reproducible difference to work with.
fn set_mtime(root: &Path, rel: &str, unix_ms: i64) {
    let time = UNIX_EPOCH + std::time::Duration::from_millis(unix_ms as u64);
    std::fs::File::options()
        .write(true)
        .open(root.join(rel))
        .unwrap()
        .set_modified(time)
        .unwrap();
}

fn assert_no_change(outcome: &RunOutcome) {
    assert_eq!(outcome.uploaded, 0, "uploaded: {outcome:?}");
    assert_eq!(outcome.downloaded, 0, "downloaded: {outcome:?}");
    assert_eq!(outcome.deleted_local, 0, "deleted local: {outcome:?}");
    assert_eq!(outcome.deleted_remote, 0, "deleted remote: {outcome:?}");
    assert!(outcome.errors.is_empty(), "errors: {:?}", outcome.errors);
}

macro_rules! scenarios {
    ($($name:ident),+) => {
        $(
            mod $name {
                use super::*;
                #[tokio::test(flavor="multi_thread",worker_threads=2)]
                #[ignore = "needs scripts/sync-it.sh"]
                async fn s3() { super::$name(SourceKind::S3).await; }
                #[tokio::test(flavor="multi_thread",worker_threads=2)]
                #[ignore = "needs scripts/sync-it.sh"]
                async fn webdav() { super::$name(SourceKind::Webdav).await; }
            }
        )+
    };
}
scenarios!(
    s1_a_first_sync_takes_the_union_and_deletes_nothing,
    identical_new_files_enter_snapshot,
    s2_a_change_on_one_side_reaches_the_other,
    s3_a_deletion_on_one_side_reaches_the_other,
    s4_a_new_file_in_a_new_directory_reaches_the_other_side,
    s5_the_newer_local_version_wins_and_the_older_remote_one_is_backed_up,
    s6_the_newer_remote_version_wins_and_the_older_local_one_is_backed_up,
    s7_the_same_change_on_both_sides_moves_nothing,
    s8_a_change_outlives_a_deletion_on_the_other_side,
    s9_an_ignored_directory_is_left_alone_until_its_rule_goes,
    s10_many_deletions_wait_for_a_confirmation_that_can_be_refused,
    s11_a_file_saved_while_it_was_downloaded_waits_for_the_next_run,
    s12_an_object_replaced_after_the_listing_makes_the_upload_wait,
    s13_a_cancelled_run_keeps_what_finished_and_the_next_one_does_the_rest,
    s14_remote_paths_that_differ_only_by_case_are_all_skipped
);

async fn identical_new_files_enter_snapshot(kind: SourceKind) {
    let mut s = Scenario::new("identical", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "same.md", "same content\n");
    put(&s.devices[b].root, "same.md", "same content\n");
    s.sync(a).await;
    s.sync(b).await;
    assert!(tracked(&s, b).contains(&"same.md".to_owned()));
    std::fs::remove_file(s.devices[b].root.join("same.md")).unwrap();
    s.sync(b).await;
    s.sync(a).await;
    assert!(!s.devices[a].root.join("same.md").exists());
    s.cleanup().await;
}

async fn s1_a_first_sync_takes_the_union_and_deletes_nothing(kind: SourceKind) {
    let mut s = Scenario::new("s1", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "from a\n");
    put(&s.devices[b].root, "b.md", "from b\n");
    s.sync(a).await;
    s.sync(b).await;
    // A has not looked since B uploaded, so it fetches on its next run.
    let on_a = s.sync(a).await;
    assert_eq!(on_a.downloaded, 1, "{on_a:?}");
    assert_eq!(s.local(a, ""), [".mivarkignore", "a.md", "b.md"]);
    assert_eq!(s.local(b, ""), [".mivarkignore", "a.md", "b.md"]);
    assert_eq!(s.read(a, "b.md"), "from b\n");
    assert_eq!(s.read(b, "a.md"), "from a\n");
    assert_eq!(s.remote_keys().await, [".mivarkignore", "a.md", "b.md"]);
    assert_no_change(&s.sync(a).await);
    assert_no_change(&s.sync(b).await);
    s.cleanup().await;
}

async fn s2_a_change_on_one_side_reaches_the_other(kind: SourceKind) {
    let mut s = Scenario::new("s2", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "one\n");
    s.sync(a).await;
    s.sync(b).await;
    put(&s.devices[a].root, "a.md", "two\n");
    s.sync(a).await;
    let on_b = s.sync(b).await;
    assert_eq!(on_b.downloaded, 1, "{on_b:?}");
    assert_eq!(s.read(b, "a.md"), "two\n");
    assert_no_change(&s.sync(a).await);
    s.cleanup().await;
}

async fn s3_a_deletion_on_one_side_reaches_the_other(kind: SourceKind) {
    let mut s = Scenario::new("s3", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "gone\n");
    put(&s.devices[a].root, "keep.md", "kept\n");
    s.sync(a).await;
    s.sync(b).await;
    std::fs::remove_file(s.devices[a].root.join("a.md")).unwrap();
    let on_a = s.sync(a).await;
    assert_eq!(on_a.deleted_remote, 1, "{on_a:?}");
    assert!(!s.remote_keys().await.contains(&"a.md".to_owned()));
    let on_b = s.sync(b).await;
    assert_eq!(on_b.deleted_local, 1, "{on_b:?}");
    assert!(!s.devices[b].root.join("a.md").exists());
    assert_eq!(s.read(b, "keep.md"), "kept\n");
    s.cleanup().await;
}

async fn s4_a_new_file_in_a_new_directory_reaches_the_other_side(kind: SourceKind) {
    let mut s = Scenario::new("s4", kind);
    let a = s.device("a");
    let b = s.device("b");
    s.sync(a).await;
    s.sync(b).await;
    put(&s.devices[a].root, "dir/c.md", "in a new directory\n");
    s.sync(a).await;
    let on_b = s.sync(b).await;
    assert_eq!(on_b.downloaded, 1, "{on_b:?}");
    assert_eq!(s.local(b, "dir"), ["c.md"]);
    assert_eq!(s.read(b, "dir/c.md"), "in a new directory\n");
    s.cleanup().await;
}

fn backup_files(s: &Scenario, device: usize, suffix: &str) -> Vec<String> {
    let root = &s.devices[device].backup_root;
    let mut found = Vec::new();
    let mut stack = vec![root.clone()];
    // No run of this device decided anything, so there is no directory yet.
    if !root.is_dir() {
        return Vec::new();
    }
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                found.push(path);
            }
        }
    }
    found
        .iter()
        .filter(|path| path.to_string_lossy().ends_with(suffix))
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

async fn s5_the_newer_local_version_wins_and_the_older_remote_one_is_backed_up(kind: SourceKind) {
    let mut s = Scenario::new("s5", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "the start\n");
    s.sync(a).await;
    s.sync(b).await;
    put(&s.devices[b].root, "a.md", "changed on b, earlier\n");
    s.sync(b).await;
    let remote_time = stat_meta(&s.op, &RelPath::from_remote("a.md").unwrap())
        .await
        .unwrap()
        .unwrap()
        .modified_ms
        .unwrap();
    put(&s.devices[a].root, "a.md", "changed on a, later\n");
    set_mtime(&s.devices[a].root, "a.md", remote_time + 10_000);
    let on_a = s.sync(a).await;
    assert_eq!(on_a.uploaded, 1, "{on_a:?}");
    assert_eq!(on_a.overwritten[0].winner, Side::Local);
    let backups = backup_files(&s, a, ".remote");
    assert_eq!(backups.len(), 1);
    assert_eq!(
        std::fs::read_to_string(&backups[0]).unwrap(),
        "changed on b, earlier\n"
    );
    s.sync(b).await;
    assert_eq!(s.read(b, "a.md"), "changed on a, later\n");
    assert_no_change(&s.sync(a).await);
    assert_no_change(&s.sync(b).await);
    s.cleanup().await;
}

async fn s6_the_newer_remote_version_wins_and_the_older_local_one_is_backed_up(kind: SourceKind) {
    let mut s = Scenario::new("s6", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "the start\n");
    s.sync(a).await;
    s.sync(b).await;
    // B changes first and uploads; A's change is older and comes later.
    put(&s.devices[b].root, "a.md", "changed on b, later\n");

    s.sync(b).await;
    put(&s.devices[a].root, "a.md", "changed on a, earlier\n");
    let remote_time = stat_meta(&s.op, &RelPath::from_remote("a.md").unwrap())
        .await
        .unwrap()
        .unwrap()
        .modified_ms
        .unwrap();
    set_mtime(&s.devices[a].root, "a.md", remote_time - 10_000);
    let on_a = s.sync(a).await;
    assert_eq!(s.read(a, "a.md"), "changed on b, later\n");
    let entry = on_a
        .overwritten
        .iter()
        .find(|entry| entry.path == "a.md")
        .expect("a.md was decided");
    assert_eq!(entry.winner, Side::Remote);
    let backups = backup_files(&s, a, ".local");
    assert_eq!(backups.len(), 1, "{backups:?}");
    assert_eq!(
        std::fs::read_to_string(&backups[0]).unwrap(),
        "changed on a, earlier\n"
    );
    s.cleanup().await;
}

async fn s7_the_same_change_on_both_sides_moves_nothing(kind: SourceKind) {
    let mut s = Scenario::new("s7", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "the start\n");
    s.sync(a).await;
    s.sync(b).await;
    put(&s.devices[a].root, "a.md", "the same on both\n");
    put(&s.devices[b].root, "a.md", "the same on both\n");
    set_mtime(&s.devices[a].root, "a.md", 1_700_000_010_000);
    set_mtime(&s.devices[b].root, "a.md", 1_700_000_000_000);
    s.sync(a).await;
    let on_b = s.sync(b).await;
    assert_no_change(&on_b);
    assert!(on_b.overwritten.is_empty(), "{on_b:?}");
    assert!(backup_files(&s, b, ".local").is_empty());
    assert!(backup_files(&s, b, ".remote").is_empty());
    assert_eq!(s.read(b, "a.md"), "the same on both\n");
    s.cleanup().await;
}

async fn s8_a_change_outlives_a_deletion_on_the_other_side(kind: SourceKind) {
    let mut s = Scenario::new("s8", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "the start\n");
    s.sync(a).await;
    s.sync(b).await;
    std::fs::remove_file(s.devices[a].root.join("a.md")).unwrap();
    put(&s.devices[b].root, "a.md", "changed on b\n");
    // A syncs first: its deletion reaches the remote before B's change does.
    let on_a = s.sync(a).await;
    assert_eq!(on_a.deleted_remote, 1, "{on_a:?}");
    let on_b = s.sync(b).await;
    assert_eq!(on_b.uploaded, 1, "{on_b:?}");
    assert_eq!(s.read(b, "a.md"), "changed on b\n");
    // A fetches the change back on its next run: the content was never lost.
    let on_a = s.sync(a).await;
    assert_eq!(on_a.downloaded, 1, "{on_a:?}");
    assert_eq!(s.read(a, "a.md"), "changed on b\n");
    assert_eq!(s.remote_keys().await, [".mivarkignore", "a.md"]);
    s.cleanup().await;
}

async fn s9_an_ignored_directory_is_left_alone_until_its_rule_goes(kind: SourceKind) {
    let mut s = Scenario::new("s9", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "secret/x.md", "not for the remote\n");
    put(&s.devices[a].root, "keep.md", "synced\n");
    std::fs::write(
        s.devices[a].root.join(".mivarkignore"),
        ".git/\nnode_modules/\nsecret/\n",
    )
    .unwrap();
    let on_a = s.sync(a).await;
    assert_eq!(on_a.uploaded, 2, "{on_a:?}");
    assert_eq!(s.remote_keys().await, [".mivarkignore", "keep.md"]);
    s.sync(b).await;
    assert!(!s.devices[b].root.join("secret").exists());

    // The rule goes away, so the files are new to the sync.
    std::fs::write(
        s.devices[a].root.join(".mivarkignore"),
        ".git/\nnode_modules/\n",
    )
    .unwrap();
    // The rule file changed, and the file below the cancelled rule is new.
    let on_a = s.sync(a).await;
    assert_eq!(on_a.uploaded, 2, "{on_a:?}");
    let mut remote = s.remote_keys().await;
    remote.retain(|key| key.starts_with("secret/") || key == ".mivarkignore");
    assert_eq!(remote, [".mivarkignore", "secret/x.md"]);
    // The listing was filtered by the rules B had when the run started, so
    // this run gets the new rule file only, and says so: the scheduler runs
    // again at once for what the new rules let through.
    let on_b = s.sync(b).await;
    assert_eq!(on_b.downloaded, 1, "{on_b:?}");
    assert!(on_b.downloaded_ignore_file, "{on_b:?}");
    assert!(!s.devices[b].root.join("secret").exists());
    let on_b = s.sync(b).await;
    assert_eq!(on_b.downloaded, 1, "{on_b:?}");
    assert!(!on_b.downloaded_ignore_file, "{on_b:?}");
    assert_eq!(s.read(b, "secret/x.md"), "not for the remote\n");
    assert_eq!(
        std::fs::read_to_string(s.devices[b].root.join(".mivarkignore")).unwrap(),
        ".git/\nnode_modules/\n"
    );
    s.cleanup().await;
}

/// Refuses the one confirmation the run asks for, and returns what it asked.
async fn refuse(s: &Scenario, device: usize) -> (RunOutcome, SyncConfirmRequest) {
    let outcome = s.sync_with(device, SyncMode::TwoWay, false, None).await;
    let log = s.devices[device].log.lock().unwrap();
    let Some(Logged::Confirm(request)) = log.iter().find(|item| matches!(item, Logged::Confirm(_)))
    else {
        panic!("no confirmation was requested: {log:?}");
    };
    (outcome, request.clone())
}

impl Clone for Logged {
    fn clone(&self) -> Self {
        match self {
            Logged::State(state) => Logged::State(*state),
            Logged::Confirm(request) => Logged::Confirm(request.clone()),
        }
    }
}

impl std::fmt::Debug for Logged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Logged::State(state) => write!(f, "State({state:?})"),
            Logged::Confirm(request) => write!(f, "Confirm({request:?})"),
        }
    }
}

async fn s10_many_deletions_wait_for_a_confirmation_that_can_be_refused(kind: SourceKind) {
    let mut s = Scenario::new("s10", kind);
    let a = s.device("a");
    let b = s.device("b");
    for index in 0..25 {
        put(
            &s.devices[a].root,
            &format!("file-{index:02}.md"),
            "to be deleted\n",
        );
    }
    s.sync(a).await;
    s.sync(b).await;
    let remote_before = s.remote_keys().await;
    for index in 0..25 {
        std::fs::remove_file(s.devices[a].root.join(format!("file-{index:02}.md"))).unwrap();
    }
    let state_dir = s.devices[a].state_dir.clone();
    let snapshot_path = std::fs::read_dir(&state_dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let snapshot_before = std::fs::read(&snapshot_path).unwrap();

    let (outcome, request) = refuse(&s, a).await;
    assert!(outcome.cancelled, "{outcome:?}");
    assert!(request.delete_remote.len() == 25, "{request:?}");
    assert!(request.delete_local.is_empty(), "{request:?}");
    let awaited = s.devices[a]
        .log
        .lock()
        .unwrap()
        .iter()
        .any(|item| matches!(item, Logged::State(SyncState::AwaitingConfirm)));
    assert!(awaited, "the run never reported awaitingConfirm");

    // Nothing moved on either side, and the snapshot is the same bytes.
    assert_eq!(s.remote_keys().await, remote_before);
    assert_eq!(std::fs::read(&snapshot_path).unwrap(), snapshot_before);
    let again = s.sync(a).await;
    assert_eq!(again.deleted_remote, 25, "{again:?}");
    assert_eq!(s.remote_keys().await, [".mivarkignore"]);
    s.cleanup().await;
}

async fn s11_a_file_saved_while_it_was_downloaded_waits_for_the_next_run(kind: SourceKind) {
    let mut s = Scenario::new("s11", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "the start\n");
    s.sync(a).await;
    s.sync(b).await;

    // B's newer version is on the remote; A changes its file during the run.
    put(&s.devices[b].root, "a.md", "changed on b\n");
    set_mtime(&s.devices[b].root, "a.md", 1_700_000_010_000);
    s.sync(b).await;
    put(
        &s.devices[a].root,
        "a.md",
        "changed on a, while downloading\n",
    );
    set_mtime(&s.devices[a].root, "a.md", 1_700_000_000_000);
    let target = s.devices[a].root.join("a.md");
    let hook: super::exec::BeforeCommit = Arc::new(move |path: &Path| {
        assert_eq!(path, &target);
        std::fs::write(path, "saved by the user meanwhile\n").unwrap();
        // The save made the file "now"; put its time back to the older one
        // the scenario is about, so the next run decides on a known order.
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_millis(1_700_000_000_000))
            .unwrap();
    });
    let first = s.sync_with(a, SyncMode::TwoWay, true, Some(hook)).await;
    assert_eq!(first.downloaded, 0, "{first:?}");
    assert_eq!(
        first
            .skipped
            .iter()
            .map(|item| (item.path.as_str(), item.reason))
            .collect::<Vec<_>>(),
        [("a.md", SkipReasonRun::LocalChanged)]
    );
    assert_eq!(s.read(a, "a.md"), "saved by the user meanwhile\n");
    // No temporary file is left next to the file that was kept.
    assert_eq!(s.local(a, ""), [".mivarkignore", "a.md"]);
    // The next run sees two changes and decides by the modification times.
    let second = s.sync(a).await;
    assert_eq!(s.read(a, "a.md"), "changed on b\n");
    let entry = second
        .overwritten
        .iter()
        .find(|entry| entry.path == "a.md")
        .expect("a.md was decided");
    assert_eq!(entry.winner, Side::Remote);
    let backup = s.devices[a]
        .backup_root
        .join(entry.backup_rel_path.as_ref().unwrap());
    assert_eq!(
        std::fs::read_to_string(backup).unwrap(),
        "saved by the user meanwhile\n"
    );
    s.sync(b).await;
    assert_eq!(s.read(b, "a.md"), "changed on b\n");
    s.cleanup().await;
}

/// Writes an object from outside the sync, the way another device would.
async fn replace_object(op: &Operator, key: &str, body: &str) {
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("body");
    std::fs::write(&local, body).unwrap();
    let path = RelPath::from_remote(key).unwrap();
    write_from_file(
        op,
        &path,
        &local,
        body.len() as u64,
        &WriteMeta {
            sha256: crate::files::sha256_hex(body.as_bytes()),
            mtime_ms: 1_700_000_000_000,
            device: SCENARIO_DEVICE_A.to_owned(),
        },
        WriteCondition::Unconditional,
        Capabilities {
            user_metadata: op.info().capability().write_with_user_metadata(),
            conditional_write: true,
            recursive_list: true,
        },
    )
    .await
    .unwrap()
    .unwrap();
}

async fn s12_an_object_replaced_after_the_listing_makes_the_upload_wait(kind: SourceKind) {
    let mut s = Scenario::new("s12", kind);
    let a = s.device("a");
    let b = s.device("b");
    put(&s.devices[a].root, "a.md", "the start\n");
    s.sync(a).await;
    s.sync(b).await;
    put(&s.devices[b].root, "a.md", "changed on b\n");
    set_mtime(&s.devices[b].root, "a.md", 1_700_000_010_000);

    // Another device replaces the object once B has listed the remote and
    // before B uploads. The listing showed the object B remembers, so the
    // plan asks for an upload conditional on the tag of that object.
    let op = s.op.clone();
    let after_listing: Box<dyn FnOnce() + Send> = Box::new(move || {
        tauri::async_runtime::block_on(replace_object(
            &op,
            "a.md",
            "written by someone else meanwhile\n",
        ));
    });
    let cancel = Arc::new(AtomicBool::new(false));
    let on_b = s
        .run(
            b,
            RunOptions {
                mode: Some(SyncMode::TwoWay),
                accept: true,
                cancel,
                after_listing: Some(after_listing),
                ..RunOptions::default()
            },
        )
        .await
        .unwrap();
    if !s.source.capabilities.unwrap().conditional_write {
        assert!(on_b.errors.is_empty(), "{on_b:?}");
        assert_eq!(on_b.uploaded, 1, "{on_b:?}");
        assert_eq!(s.op.read("a.md").await.unwrap().to_vec(), b"changed on b\n");
        assert_no_change(&s.sync(b).await);
        s.cleanup().await;
        return;
    }
    assert_eq!(on_b.uploaded, 0, "{on_b:?}");
    assert!(on_b.retry_next_run, "{on_b:?}");
    assert!(on_b.errors.is_empty(), "{on_b:?}");
    assert_eq!(
        on_b.skipped
            .iter()
            .map(|item| (item.path.as_str(), item.reason))
            .collect::<Vec<_>>(),
        [("a.md", SkipReasonRun::RemoteChanged)]
    );
    assert_eq!(s.read(b, "a.md"), "changed on b\n");

    // The next run sees a conflict, and the newer modification time wins.
    let next = s.sync(b).await;
    assert!(!next.retry_next_run, "{next:?}");
    assert_eq!(s.read(b, "a.md"), "changed on b\n");
    assert_eq!(next.overwritten.len(), 1, "{next:?}");
    assert_eq!(next.overwritten[0].winner, Side::Local);
    let backups = backup_files(&s, b, ".remote");
    assert_eq!(
        std::fs::read_to_string(&backups[0]).unwrap(),
        "written by someone else meanwhile\n"
    );
    assert_no_change(&s.sync(b).await);
    s.sync(a).await;
    assert_eq!(s.read(a, "a.md"), "changed on b\n");
    s.cleanup().await;
}

/// The files a snapshot tracks.
fn tracked(s: &Scenario, device: usize) -> Vec<String> {
    let dir = &s.devices[device].state_dir;
    let path = std::fs::read_dir(dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let snapshot: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let mut files = snapshot["files"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    files.sort();
    files
}

async fn s13_a_cancelled_run_keeps_what_finished_and_the_next_one_does_the_rest(kind: SourceKind) {
    let mut s = Scenario::new("s13", kind);
    let a = s.device("a");
    for index in 0..60 {
        put(
            &s.devices[a].root,
            &format!("file-{index:02}.md"),
            &format!("content {index}\n"),
        );
    }
    // Four transfers run at a time here, so the first report already has
    // items in flight; the run stops feeding after it.
    let first = s
        .run(
            a,
            RunOptions {
                mode: Some(SyncMode::TwoWay),
                accept: true,
                cancel_after: Some(1),
                ..RunOptions::default()
            },
        )
        .await
        .unwrap();
    assert!(first.cancelled, "{first:?}");
    let kept = tracked(&s, a);
    assert!(!kept.is_empty(), "nothing finished before the cancel");
    assert!(kept.len() < 61, "the run was not cancelled: {first:?}");
    let uploaded = first.uploaded;
    let remote = s.remote_keys().await;
    assert_eq!(remote.len(), kept.len(), "{remote:?} vs {kept:?}");
    // Everything reached is in the snapshot, and what is reported as left
    // together with it adds up to the plan.
    assert_eq!(first.errors, []);
    assert_eq!(first.skipped.len() as u64 + first.uploaded, 61, "{first:?}");

    // The next run uploads only what the first one did not reach.
    let second = s.sync(a).await;
    assert!(!second.cancelled, "{second:?}");
    assert_eq!(second.uploaded, 61 - uploaded, "{second:?}");
    assert_eq!(s.remote_keys().await.len(), 61);
    assert_eq!(tracked(&s, a).len(), 61);
    assert_no_change(&s.sync(a).await);
    s.cleanup().await;
}

/// Puts an object as a device of another sync would, metadata included.
async fn put_object(op: &Operator, key: &str, body: &str) {
    replace_object(op, key, body).await
}

async fn s14_remote_paths_that_differ_only_by_case_are_all_skipped(kind: SourceKind) {
    let mut s = Scenario::new("s14", kind);
    let a = s.device("a");
    // The project is known to the sync, so that nothing is refused as a
    // first sync against a missing remote.
    put(&s.devices[a].root, "notes.txt", "kept\n");
    s.sync(a).await;
    // Another client, on a case sensitive system, wrote both spellings.
    put_object(&s.op, "Readme.md", "lower case\n").await;
    put_object(&s.op, "README.md", "upper case\n").await;

    let run = s.sync(a).await;
    assert_eq!(
        run.plan_skipped
            .iter()
            .map(|item| (item.path.as_str(), item.reason))
            .collect::<Vec<_>>(),
        [
            ("README.md", SkipReason::CaseConflict),
            ("Readme.md", SkipReason::CaseConflict)
        ]
    );
    assert_eq!(run.downloaded, 0, "{run:?}");
    assert!(!s.devices[a].root.join("Readme.md").exists());
    assert!(!s.devices[a].root.join("README.md").exists());
    assert!(s.devices[a].root.join("notes.txt").is_file());
    assert_no_change(&s.sync(a).await);
    s.cleanup().await;
}

/// `create_dirs` decides whether a write creates the folders of its path,
/// which is how a first sync brings the remote prefix into being.
fn webdav_operator_at(root: &str, create_dirs: bool) -> Operator {
    init_opendal().unwrap();
    let builder = Webdav::default()
        .endpoint(&env("MIVARK_IT_DAV_ENDPOINT"))
        .username(&env("MIVARK_IT_DAV_USER"))
        .password(&env("MIVARK_IT_DAV_PASS"))
        .root(root)
        .disable_create_dir(!create_dirs)
        .disable_depth_infinity(true);
    wrap_operator(Operator::new(builder).unwrap(), CONCURRENCY)
}

/// A WebDAV service answers `PROPFIND Depth: 1` with the directory it was
/// asked for, and a project that was never synced has no remote prefix yet.
/// The listing has to survive both, which the object storage of the
/// scenarios never does.
#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn webdav_listing_survives_a_folder_that_lists_itself_and_a_missing_one() {
    let project = format!("listing-{}", unique_nanos());
    let rules = super::ignore::IgnoreRules::with_default_template();

    // The remote prefix of the project does not exist yet.
    let op = webdav_operator_at(&project, false);
    let listed = list(&op, &rules, false).await.unwrap().unwrap();
    assert!(listed.absent, "{listed:?}");
    assert!(listed.entries.is_empty(), "{listed:?}");

    // Once a file is there, every WebDAV service answers with the folder
    // itself, at every level.
    let op = webdav_operator_at(&project, true);
    let path = RelPath::from_remote("notes/keep.md").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let body = dir.path().join("body");
    std::fs::write(&body, "kept\n").unwrap();
    write_from_file(
        &op,
        &path,
        &body,
        5,
        &WriteMeta {
            sha256: crate::files::sha256_hex(b"kept\n"),
            mtime_ms: 1_700_000_000_000,
            device: SCENARIO_DEVICE_A.to_owned(),
        },
        WriteCondition::Unconditional,
        Capabilities {
            user_metadata: false,
            conditional_write: false,
            recursive_list: true,
        },
    )
    .await
    .unwrap()
    .unwrap();
    let listed = list(&op, &rules, false).await.unwrap().unwrap();
    assert!(!listed.absent, "{listed:?}");
    assert_eq!(
        listed
            .entries
            .iter()
            .map(|entry| entry.path.as_str())
            .collect::<Vec<_>>(),
        ["notes/keep.md"],
        "{listed:?}"
    );
    assert!(listed.skipped.is_empty(), "{listed:?}");
    let _ = op.delete("notes/keep.md").await;
}

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn s3_empty_virtual_prefix_is_a_valid_listing() {
    let (layer, _, _project) = s3_layer("empty-prefix");
    let listed = list(&layer.op, &layer.rules, false).await.unwrap().unwrap();
    assert!(!listed.absent, "{listed:?}");
    assert!(listed.entries.is_empty(), "{listed:?}");
}

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn webdav_uploads_more_than_eight_mib() {
    let project = format!("large-{}", unique_nanos());
    let op = webdav_operator_at(&project, true);
    let path = RelPath::from_remote("large.bin").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let body = dir.path().join("large.bin");
    let bytes = large_body();
    std::fs::write(&body, &bytes).unwrap();
    let sha256 = crate::files::sha256_hex(&bytes);
    write_from_file(
        &op,
        &path,
        &body,
        bytes.len() as u64,
        &WriteMeta {
            sha256: sha256.clone(),
            mtime_ms: 1_700_000_000_000,
            device: SCENARIO_DEVICE_A.to_owned(),
        },
        WriteCondition::Unconditional,
        Capabilities::default(),
    )
    .await
    .unwrap()
    .unwrap();
    let stale = delete(&op, &path, Some("\"stale\""), Capabilities::default())
        .await
        .unwrap_err();
    assert_eq!(stale.code, FileErrorCode::ConditionFailed);
    let downloaded = dir.path().join("downloaded.bin");
    assert_eq!(
        read_to_file(&op, &path, &downloaded).await.unwrap(),
        Some(sha256)
    );
    let _ = op.delete(path.as_str()).await;
}
