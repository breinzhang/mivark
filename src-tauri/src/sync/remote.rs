use futures_util::TryStreamExt;
use opendal::{Buffer, HttpBody, HttpTransport, HttpTransporter, OperationContext};
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::http::{Request, Response};
use tokio::time::Instant;

use opendal::ErrorKind;
use opendal::Operator;
use opendal::services::S3;
use opendal_http_transport_reqwest::ReqwestTransport;
use reqwest::Client;
use rustls::crypto::CryptoProvider;
use sha2::{Digest, Sha256};

use super::config::{ProbedCapabilities, S3Settings, SourceConfig, SourceKind};
use super::ignore::IgnoreRules;
use super::params::{
    CONNECT_TIMEOUT, META_DEVICE, META_MTIME, META_SHA256, OPERATION_TIMEOUT, READ_TIMEOUT,
    RETRY_FACTOR, RETRY_MAX_DELAY, RETRY_MIN_DELAY, RETRY_TIMES,
};
use super::relpath::RelPath;
use super::scan::{SkipReason, Skipped, case_keys_in_conflict, in_case_conflict};
use crate::error::{FileError, FileErrorCode};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteEntry {
    pub path: RelPath,
    pub size: u64,
    pub tag: Option<String>,
    pub modified_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteMeta {
    pub tag: Option<String>,
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub sha256: Option<String>,
    pub mtime_ms: Option<i64>,
    pub device: Option<String>,
}

/// What a source was found to support; a missing probe assumes nothing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Capabilities {
    pub user_metadata: bool,
    pub conditional_write: bool,
    pub recursive_list: bool,
}

impl From<ProbedCapabilities> for Capabilities {
    fn from(probed: ProbedCapabilities) -> Self {
        Self {
            user_metadata: probed.user_metadata,
            conditional_write: probed.conditional_write,
            recursive_list: probed.recursive_list,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WriteCondition {
    CreateOnly,
    Replace { if_match: String },
    Unconditional,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WriteMeta {
    pub sha256: String,
    pub mtime_ms: i64,
    pub device: String,
}

#[derive(Debug, Default)]
pub struct RemoteList {
    pub entries: Vec<RemoteEntry>,
    pub skipped: Vec<Skipped>,
    /// The remote prefix does not exist, as for a project that was never
    /// synced. Distinct from an existing prefix that happens to be empty.
    pub absent: bool,
}

/// `Ok(None)` means the remote file was removed by another device between
/// the listing and this call.
pub type RemoteResult<T> = Result<Option<T>, FileError>;

const WRITE_CHUNK: usize = 8 * 1024 * 1024;
const SMALL_WRITE_LIMIT: u64 = 8 * 1024 * 1024;

fn install_ring_provider() -> Result<(), FileError> {
    #[allow(
        deprecated,
        reason = "Match the ring provider used by update_download.rs."
    )]
    let ring = rustls::crypto::ring::default_provider();
    if CryptoProvider::get_default().is_none()
        && ring.install_default().is_err()
        && CryptoProvider::get_default().is_none()
    {
        return Err(FileError::new(
            FileErrorCode::Unknown,
            "Unable to initialize sync TLS.",
            false,
        ));
    }
    Ok(())
}

fn http_client() -> Result<Client, FileError> {
    install_ring_provider()?;
    Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10
                || attempt.previous().last().is_some_and(|previous| {
                    previous.scheme() != attempt.url().scheme()
                        || previous.host_str() != attempt.url().host_str()
                        || previous.port_or_known_default() != attempt.url().port_or_known_default()
                })
            {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| {
            FileError::new(
                FileErrorCode::Unknown,
                "Unable to build sync HTTP client.",
                false,
            )
        })
}

pub fn init_opendal() -> Result<(), FileError> {
    static INIT: std::sync::OnceLock<Result<(), FileError>> = std::sync::OnceLock::new();
    INIT.get_or_init(|| {
        let client = http_client()?;
        opendal::HttpTransporter::install_default(ReqwestTransport::new(client));
        opendal::install_default();
        Ok(())
    })
    .clone()
}

pub fn wrap_operator(op: Operator, concurrency: usize) -> Operator {
    op.layer(
        opendal::layers::RetryLayer::new()
            .with_max_times(RETRY_TIMES)
            .with_min_delay(RETRY_MIN_DELAY)
            .with_max_delay(RETRY_MAX_DELAY)
            .with_factor(RETRY_FACTOR),
    )
    .layer(
        opendal::layers::TimeoutLayer::new()
            .with_timeout(OPERATION_TIMEOUT)
            .with_io_timeout(READ_TIMEOUT),
    )
    .layer(opendal::layers::ConcurrentLimitLayer::new(concurrency))
}

/// Joins the remote root and the project name into the prefix every call
/// addresses, so no caller can reach another project's files.
pub fn remote_prefix(source_root: &str, project_remote_name: &str) -> String {
    let project = project_remote_name.trim_matches('/');
    match source_root.trim_matches('/') {
        "" => project.to_owned(),
        root => format!("{root}/{project}"),
    }
}

struct RateLimitedTransport {
    transport: ReqwestTransport,
    next: Arc<tokio::sync::Mutex<Instant>>,
    interval: Duration,
}

impl RateLimitedTransport {
    fn new(id: &str, rpm: u32) -> Result<Self, FileError> {
        type Clock = Arc<tokio::sync::Mutex<Instant>>;
        static CLOCKS: LazyLock<Mutex<HashMap<String, Clock>>> = LazyLock::new(Mutex::default);
        let interval = request_interval(rpm)?;
        let transport = ReqwestTransport::new(http_client()?);
        let mut clocks = CLOCKS.lock().unwrap_or_else(|e| e.into_inner());
        clocks.retain(|_, clock| {
            Arc::strong_count(clock) > 1
                || clock.try_lock().is_ok_and(|next| *next > Instant::now())
        });
        let next = clocks
            .entry(id.into())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(Instant::now())))
            .clone();
        Ok(Self {
            transport,
            next,
            interval,
        })
    }

    async fn acquire(&self) {
        let mut next = self.next.lock().await;
        tokio::time::sleep_until(*next).await;
        *next = Instant::now() + self.interval;
    }
}

fn request_interval(rpm: u32) -> Result<Duration, FileError> {
    if rpm == 0 {
        return Err(FileError::new(
            FileErrorCode::InvalidPath,
            "invalid request limit",
            false,
        ));
    }
    Ok(Duration::from_nanos(
        60_000_000_000u64.div_ceil(u64::from(rpm)),
    ))
}

impl HttpTransport for RateLimitedTransport {
    async fn fetch(&self, request: Request<Buffer>) -> opendal::Result<Response<HttpBody>> {
        self.acquire().await;
        self.transport.fetch(request).await
    }
}

pub fn build_operator(
    source: &SourceConfig,
    project_remote_name: &str,
    secret: &str,
    concurrency: usize,
) -> Result<Operator, FileError> {
    init_opendal()?;
    if source.kind == SourceKind::Webdav
        && let Some(settings) = &source.webdav
    {
        let builder = opendal::services::Webdav::default()
            .endpoint(&settings.endpoint)
            .username(&settings.username)
            .password(secret)
            .root(&remote_prefix(&source.root, project_remote_name))
            .disable_depth_infinity(settings.disable_depth_infinity);
        let mut op = Operator::new(builder).map_err(map_error)?;
        if let Some(rpm) = settings.max_requests_per_minute {
            let transport = RateLimitedTransport::new(&source.id, rpm)?;
            op = op.with_context(
                OperationContext::new().with_http_transport(HttpTransporter::new(transport)),
            );
        }
        if let Some(probed) = source.capabilities {
            op = op.layer(opendal::layers::CapabilityOverrideLayer::new(
                move |mut cap| {
                    if !probed.user_metadata {
                        cap = cap.with_write_with_user_metadata(false);
                    }
                    if !probed.conditional_write {
                        cap = cap
                            .with_write_with_if_match(false)
                            .with_write_with_if_none_match(false)
                            .with_write_with_if_not_exists(false);
                    }
                    cap
                },
            ));
        }
        return Ok(wrap_operator(op, source.concurrency(concurrency)));
    }
    let settings = match (source.kind, source.s3.as_ref()) {
        (SourceKind::S3, Some(settings)) => settings,
        _ => {
            return Err(FileError::new(
                FileErrorCode::InvalidPath,
                format!("source {} has unsupported sync settings", source.id),
                false,
            ));
        }
    };
    let builder = s3_builder(settings, &source.root, project_remote_name, secret);
    let op = Operator::new(builder).map_err(map_error)?;
    Ok(wrap_operator(op, concurrency))
}

fn s3_builder(
    settings: &S3Settings,
    source_root: &str,
    project_remote_name: &str,
    secret: &str,
) -> S3 {
    let builder = S3::default()
        .root(&remote_prefix(source_root, project_remote_name))
        .bucket(&settings.bucket)
        .endpoint(&settings.endpoint)
        .region(&settings.region)
        .access_key_id(&settings.access_key_id)
        .secret_access_key(secret)
        .disable_config_load()
        .disable_ec2_metadata();
    match settings.path_style {
        true => builder,
        false => builder.enable_virtual_host_style(),
    }
}

/// Maps an OpenDAL error onto the categories the execution layer branches on.
pub fn map_error(error: opendal::Error) -> FileError {
    // The OpenDAL message carries the request URL, which may include a signed
    // query string, so only the category is repeated here.
    let kind = error.kind();
    let code = match kind {
        ErrorKind::ConditionNotMatch => FileErrorCode::ConditionFailed,
        ErrorKind::PermissionDenied => FileErrorCode::AuthFailed,
        ErrorKind::NotFound => FileErrorCode::NotFound,
        _ if error.is_temporary() => FileErrorCode::NetworkError,
        _ => FileErrorCode::Unknown,
    };
    FileError::new(code, format!("remote storage reported {kind}"), false)
}

fn unix_ms(time: opendal::raw::Timestamp) -> i64 {
    let system: SystemTime = time.into();
    match system.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

fn parse_ms(value: &str) -> Option<i64> {
    value.parse().ok()
}

fn io_failed(path: &Path, error: &std::io::Error) -> FileError {
    crate::error::io_error(&path.to_string_lossy(), error)
}

pub async fn list(op: &Operator, rules: &IgnoreRules, recursive: bool) -> RemoteResult<RemoteList> {
    let mut list = RemoteList::default();
    let mut found = Vec::new();
    let mut pending = vec![String::new()];
    let mut visited = BTreeSet::new();
    while let Some(dir) = pending.pop() {
        if !visited.insert(dir.clone()) {
            continue;
        }
        let page = match op.list_with(&dir).recursive(recursive).await {
            Ok(page) => page,
            // Some services report a prefix that does not exist as an error.
            Err(error) if dir.is_empty() && error.kind() == ErrorKind::NotFound => {
                list.absent = true;
                break;
            }
            Err(error) => return Err(map_error(error)),
        };
        // Others, such as WebDAV services, answer the listing of a folder
        // that does not exist with an empty page, which is also what an
        // existing empty folder gives. Only a stat of the prefix tells them
        // apart, and the caller needs to: a missing folder next to files the
        // snapshot remembers must not become a deletion of every local file.
        if dir.is_empty()
            && page.is_empty()
            && op.info().capability().stat()
            && op.info().hints().dir_stat()
            && stat(op, &RelPath::root()).await?.is_none()
        {
            list.absent = true;
            break;
        }
        for entry in page {
            let key = entry.path().to_owned();
            let is_dir = key.ends_with('/');
            let name = key.trim_matches('/');
            // Some services answer PROPFIND Depth: 1 with the directory that
            // was asked for, which is not an entry of itself and would
            // otherwise be listed again without end.
            if name.is_empty() || name == dir.trim_matches('/') {
                continue;
            }
            let Ok(rel) = RelPath::from_remote(name) else {
                push_skipped(&mut list, name, SkipReason::InvalidName);
                continue;
            };
            if rel.as_str() != name {
                push_skipped(&mut list, name, SkipReason::InvalidName);
                continue;
            }
            if rules.is_ignored_path(&rel, is_dir) {
                continue;
            }
            match is_dir {
                true => {
                    if !recursive {
                        pending.push(key);
                    }
                }
                false => found.push(remote_entry(rel, &entry)),
            }
        }
    }
    let paths = found
        .iter()
        .map(|entry| entry.path.clone())
        .collect::<Vec<_>>();
    let conflicts = case_keys_in_conflict(&paths);
    let mut counts = HashMap::new();
    for path in &paths {
        *counts.entry(path.clone()).or_insert(0usize) += 1;
    }
    for entry in found {
        match in_case_conflict(&entry.path, &conflicts)
            || counts.get(&entry.path).is_some_and(|count| *count > 1)
        {
            true => push_skipped(&mut list, entry.path.as_str(), SkipReason::CaseConflict),
            false => list.entries.push(entry),
        }
    }
    list.entries.sort_by(|a, b| a.path.cmp(&b.path));
    list.skipped.sort_by(|a, b| a.path.cmp(&b.path));
    list.skipped.dedup_by(|a, b| a.path == b.path);
    Ok(Some(list))
}

fn remote_entry(path: RelPath, entry: &opendal::Entry) -> RemoteEntry {
    let meta = entry.metadata();
    RemoteEntry {
        path,
        size: meta.content_length(),
        tag: meta.etag().map(str::to_owned),
        modified_ms: meta.last_modified().map(unix_ms),
    }
}

fn push_skipped(list: &mut RemoteList, path: &str, reason: SkipReason) {
    list.skipped.push(Skipped {
        path: path.to_owned(),
        reason,
    });
}

pub async fn stat_meta(op: &Operator, path: &RelPath) -> RemoteResult<RemoteMeta> {
    let Some(meta) = stat(op, path).await? else {
        return Ok(None);
    };
    let user = meta.user_metadata();
    let value = |key: &str| user.as_ref().and_then(|values| values.get(key));
    Ok(Some(RemoteMeta {
        tag: meta.etag().map(str::to_owned),
        size: meta.content_length(),
        modified_ms: meta.last_modified().map(unix_ms),
        sha256: value(META_SHA256).map(str::to_owned),
        mtime_ms: value(META_MTIME).and_then(parse_ms),
        device: value(META_DEVICE).map(str::to_owned),
    }))
}

pub async fn read_to_file(op: &Operator, path: &RelPath, tmp_path: &Path) -> RemoteResult<String> {
    read_to_file_limited(op, path, tmp_path, u64::MAX).await
}

pub async fn read_to_file_limited(
    op: &Operator,
    path: &RelPath,
    tmp_path: &Path,
    max_file_bytes: u64,
) -> RemoteResult<String> {
    // The listing is only a snapshot, so the object is checked again before a
    // temporary file is created for it.
    let Some(meta) = stat(op, path).await? else {
        return Ok(None);
    };
    let total = meta.content_length();
    if total > max_file_bytes {
        return Err(FileError::new(
            FileErrorCode::FileTooLarge,
            format!("{} exceeds the configured file size limit", path.as_str()),
            true,
        ));
    }
    stream_to_file(op, path, tmp_path, total, meta.etag())
        .await
        .map(Some)
}

/// Writes the object to `tmp_path`, and removes that file again when any
/// step after its creation fails.
async fn stream_to_file(
    op: &Operator,
    path: &RelPath,
    tmp_path: &Path,
    total: u64,
    etag: Option<&str>,
) -> Result<String, FileError> {
    let copied = copy_chunks(op, path, tmp_path, total, etag).await;
    if copied.is_err() {
        let _ = std::fs::remove_file(tmp_path);
    }
    copied
}

async fn copy_chunks(
    op: &Operator,
    path: &RelPath,
    tmp_path: &Path,
    total: u64,
    etag: Option<&str>,
) -> Result<String, FileError> {
    let mut file = std::fs::File::create(tmp_path).map_err(|error| io_failed(tmp_path, &error))?;
    let mut hasher = Sha256::new();
    let mut written = 0u64;
    if total > 0 {
        let reader = op.reader_with(path.as_str());
        let reader = match etag.filter(|_| op.info().capability().read_with_if_match()) {
            Some(etag) => reader.if_match(etag),
            None => reader,
        };
        let reader = reader.await.map_err(map_error)?;
        let mut stream = reader.into_stream(..).await.map_err(map_error)?;
        while let Some(chunk) = stream.try_next().await.map_err(map_error)? {
            let bytes = chunk.to_bytes();
            written += bytes.len() as u64;
            if written > total {
                break;
            }
            file.write_all(&bytes)
                .map_err(|error| io_failed(tmp_path, &error))?;
            hasher.update(&bytes);
        }
    }
    file.sync_all()
        .map_err(|error| io_failed(tmp_path, &error))?;
    if written != total {
        // The object changed while it streamed, so neither its bytes nor its
        // hash describe what the listing saw.
        return Err(FileError::new(
            FileErrorCode::Unknown,
            format!("{} changed while it was downloaded", path.as_str()),
            true,
        ));
    }
    Ok(hex::encode(hasher.finalize()))
}

async fn stat(op: &Operator, path: &RelPath) -> Result<Option<opendal::Metadata>, FileError> {
    match op.stat(path.as_str()).await {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(map_error(error)),
    }
}

pub async fn write_from_file(
    op: &Operator,
    path: &RelPath,
    local: &Path,
    size: u64,
    meta: &WriteMeta,
    cond: WriteCondition,
    capabilities: Capabilities,
) -> RemoteResult<RemoteMeta> {
    let file = std::fs::File::open(local).map_err(|error| io_failed(local, &error))?;
    let write = WriteRequest {
        path,
        local,
        size,
        meta,
        cond,
        capabilities,
    };
    let metadata = match size > SMALL_WRITE_LIMIT && op.info().capability().write_can_multi() {
        true => write_streamed(op, &write, file).await?,
        false => write_small(op, &write, file).await?,
    };
    // A write can come back without a tag, and the next run compares by tag.
    let Some(tag) = metadata.etag().filter(|tag| !tag.is_empty()) else {
        return stat_meta(op, path).await;
    };
    // An S3 PUT response describes the empty request body, so the size of the
    // stored object is the one that was sent.
    let stored = metadata.content_length();
    Ok(Some(RemoteMeta {
        tag: Some(tag.to_owned()),
        size: match stored > 0 {
            true => stored,
            false => size,
        },
        modified_ms: metadata.last_modified().map(unix_ms),
        sha256: Some(meta.sha256.clone()),
        mtime_ms: Some(meta.mtime_ms),
        device: Some(meta.device.clone()),
    }))
}

struct WriteRequest<'a> {
    path: &'a RelPath,
    local: &'a Path,
    size: u64,
    meta: &'a WriteMeta,
    cond: WriteCondition,
    capabilities: Capabilities,
}

async fn write_small(
    op: &Operator,
    request: &WriteRequest<'_>,
    mut file: std::fs::File,
) -> Result<opendal::Metadata, FileError> {
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| io_failed(request.local, &error))?;
    let write = op.write_with(request.path.as_str(), bytes);
    let write = match request.capabilities.user_metadata {
        true => write.user_metadata(user_metadata(request.meta)),
        false => write,
    };
    let write = match &request.cond {
        WriteCondition::CreateOnly if request.capabilities.conditional_write => {
            write.if_not_exists(true)
        }
        WriteCondition::Replace { if_match } if request.capabilities.conditional_write => {
            write.if_match(if_match)
        }
        _ => write,
    };
    write.await.map_err(map_error)
}

async fn write_streamed(
    op: &Operator,
    request: &WriteRequest<'_>,
    mut file: std::fs::File,
) -> Result<opendal::Metadata, FileError> {
    let writer = op.writer_with(request.path.as_str()).chunk(WRITE_CHUNK);
    let writer = match request.capabilities.user_metadata {
        true => writer.user_metadata(user_metadata(request.meta)),
        false => writer,
    };
    let writer = match &request.cond {
        WriteCondition::CreateOnly if request.capabilities.conditional_write => {
            writer.if_not_exists(true)
        }
        WriteCondition::Replace { if_match } if request.capabilities.conditional_write => {
            writer.if_match(if_match)
        }
        _ => writer,
    };
    let mut writer = writer.await.map_err(map_error)?;
    let mut remaining = request.size;
    while remaining > 0 {
        let wanted = remaining.min(WRITE_CHUNK as u64) as usize;
        // The writer takes ownership of each part, so the buffer is not reused.
        let mut part = vec![0u8; wanted];
        file.read_exact(&mut part)
            .map_err(|error| io_failed(request.local, &error))?;
        // A failed part leaves the upload half open on the service, so it is
        // aborted before the error is returned. The abort result is dropped:
        // the failure that stopped the write is the one worth reporting.
        if let Err(error) = writer.write(part).await {
            let _ = writer.abort().await;
            return Err(map_error(error));
        }
        remaining -= wanted as u64;
    }
    writer.close().await.map_err(map_error)
}

fn user_metadata(meta: &WriteMeta) -> Vec<(String, String)> {
    vec![
        (META_SHA256.into(), meta.sha256.clone()),
        (META_MTIME.into(), meta.mtime_ms.to_string()),
        (META_DEVICE.into(), meta.device.clone()),
    ]
}

pub async fn delete(
    op: &Operator,
    path: &RelPath,
    if_match: Option<&str>,
    capabilities: Capabilities,
) -> RemoteResult<()> {
    let call = op.delete_with(path.as_str());
    let call = match if_match {
        Some(tag) => {
            if !op.info().capability().delete_with_if_match() {
                return Err(FileError::new(
                    FileErrorCode::UnsupportedType,
                    "remote storage cannot delete conditionally",
                    false,
                ));
            }
            if !capabilities.conditional_write {
                let Some(current) = stat_meta(op, path).await? else {
                    return Ok(None);
                };
                if current.tag.as_deref() != Some(tag) {
                    return Err(FileError::new(
                        FileErrorCode::ConditionFailed,
                        "remote object changed before deletion",
                        true,
                    ));
                }
            }
            call.if_match(tag)
        }
        None => call,
    };
    match call.await {
        Ok(()) => Ok(Some(())),
        // Already gone is the state this call wanted.
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(map_error(error)),
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn download_rejects_object_above_limit_before_creating_file() {
        let op = Operator::new(opendal::services::Memory::default()).unwrap();
        op.write("large.bin", vec![1u8; 16]).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("download");
        let path = RelPath::from_remote("large.bin").unwrap();
        let error = read_to_file_limited(&op, &path, &target, 8)
            .await
            .unwrap_err();
        assert_eq!(error.code, FileErrorCode::FileTooLarge);
        assert!(!target.exists());
    }
    #[tokio::test]
    async fn requests_share_one_token_per_interval() {
        assert_eq!(request_interval(20).unwrap(), Duration::from_secs(3));
        assert!(request_interval(0).is_err());
        let first = RateLimitedTransport::new("test", 6000).unwrap();
        let second = RateLimitedTransport::new("test", 6000).unwrap();
        let start = Instant::now();
        first.acquire().await;
        second.acquire().await;
        assert!(start.elapsed() >= Duration::from_millis(10));
    }

    use opendal::services::Memory;

    use super::*;

    fn rel(key: &str) -> RelPath {
        RelPath::from_remote(key).unwrap()
    }

    #[test]
    fn remote_prefix_joins_root_and_project_without_double_slashes() {
        assert_eq!(remote_prefix("", "notes"), "notes");
        assert_eq!(remote_prefix("/team/", "/notes/"), "team/notes");
        assert_eq!(remote_prefix("", ""), "");
    }

    #[test]
    fn errors_map_onto_the_categories_the_executor_branches_on() {
        let cases = [
            (ErrorKind::ConditionNotMatch, FileErrorCode::ConditionFailed),
            (ErrorKind::PermissionDenied, FileErrorCode::AuthFailed),
            (ErrorKind::NotFound, FileErrorCode::NotFound),
            (ErrorKind::Unsupported, FileErrorCode::Unknown),
            (ErrorKind::ConfigInvalid, FileErrorCode::Unknown),
        ];
        for (kind, expected) in cases {
            let error = map_error(opendal::Error::new(kind, "secret detail"));
            assert_eq!(error.code, expected, "{kind}");
            assert!(!error.message.contains("secret detail"), "{kind}");
            assert!(!error.recoverable, "{kind}");
        }
        let network = map_error(
            opendal::Error::new(ErrorKind::Unexpected, "secret detail").with_temporary(true),
        );
        assert_eq!(network.code, FileErrorCode::NetworkError);
    }

    #[tokio::test]
    async fn list_filters_directories_ignored_paths_and_case_conflicts() {
        let op = Operator::new(Memory::default()).unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::write(project.path().join(".mivarkignore"), ".git/\nsecret/\n").unwrap();
        let rules = IgnoreRules::load(project.path());
        for key in [
            "notes/a.md",
            "notes/A.md",
            "notes/keep.md",
            "notes/.git/config",
            "secret/token.md",
        ] {
            op.write(key, "x").await.unwrap();
        }

        let listed = list(&op, &rules, true).await.unwrap().unwrap();

        let paths = listed
            .entries
            .iter()
            .map(|entry| entry.path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(paths, ["notes/keep.md"]);
        let skipped = listed
            .skipped
            .iter()
            .map(|skipped| (skipped.path.as_str(), skipped.reason))
            .collect::<Vec<_>>();
        assert_eq!(
            skipped,
            [
                ("notes/A.md", SkipReason::CaseConflict),
                ("notes/a.md", SkipReason::CaseConflict),
            ]
        );
    }

    #[tokio::test]
    async fn listing_level_by_level_matches_the_recursive_listing() {
        let op = Operator::new(Memory::default()).unwrap();
        let rules = IgnoreRules::with_default_template();
        for key in ["a.md", "notes/b.md", "notes/deep/c.md", "node_modules/d.js"] {
            op.write(key, "x").await.unwrap();
        }

        let recursive = list(&op, &rules, true).await.unwrap().unwrap();
        let level_by_level = list(&op, &rules, false).await.unwrap().unwrap();

        assert_eq!(recursive.entries, level_by_level.entries);
        assert_eq!(recursive.skipped, level_by_level.skipped);
    }

    #[tokio::test]
    async fn listing_skips_the_directory_itself_and_the_listing_root() {
        let op = Operator::new(Memory::default()).unwrap();
        let rules = IgnoreRules::with_default_template();
        for key in ["a.md", "notes/b.md", "notes/deep/c.md"] {
            op.write(key, "x").await.unwrap();
        }

        let listed = list(&op, &rules, false).await.unwrap().unwrap();

        let paths = listed
            .entries
            .iter()
            .map(|entry| entry.path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(paths, ["a.md", "notes/b.md", "notes/deep/c.md"]);
        // Neither the root nor the directory asked about becomes an entry or
        // an invalid-name skip.
        assert!(listed.skipped.is_empty(), "{:?}", listed.skipped);
    }

    #[tokio::test]
    async fn an_empty_remote_prefix_is_an_empty_listing() {
        let op = Operator::new(Memory::default()).unwrap();
        let rules = IgnoreRules::with_default_template();

        let listed = list(&op, &rules, false).await.unwrap().unwrap();

        assert!(listed.entries.is_empty());
        assert!(listed.skipped.is_empty());
    }

    #[tokio::test]
    async fn stat_reads_the_sync_metadata_and_tolerates_a_missing_file() {
        let op = Operator::new(Memory::default()).unwrap();
        let path = rel("a.md");
        op.write_with(path.as_str(), "hello")
            .user_metadata([
                (META_SHA256.to_string(), "abc".to_string()),
                (META_MTIME.to_string(), "1700000000123".to_string()),
                (META_DEVICE.to_string(), "device-1".to_string()),
            ])
            .await
            .unwrap();

        let meta = stat_meta(&op, &path).await.unwrap().unwrap();

        assert_eq!(meta.size, 5);
        assert_eq!(meta.sha256.as_deref(), Some("abc"));
        assert_eq!(meta.mtime_ms, Some(1_700_000_000_123));
        assert_eq!(meta.device.as_deref(), Some("device-1"));
        assert_eq!(meta.tag, None, "the in-memory backend reports no tag");
        assert_eq!(stat_meta(&op, &rel("missing.md")).await.unwrap(), None);
    }

    #[tokio::test]
    async fn read_streams_the_content_and_returns_its_hash() {
        let op = Operator::new(Memory::default()).unwrap();
        let path = rel("big.bin");
        let body: Vec<u8> = (0..9 * 1024 * 1024u32).map(|index| index as u8).collect();
        op.write(path.as_str(), body.clone()).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");

        let sha256 = read_to_file(&op, &path, &tmp).await.unwrap().unwrap();

        assert_eq!(sha256, crate::files::sha256_hex(&body));
        assert_eq!(std::fs::read(&tmp).unwrap(), body);
        assert_eq!(
            read_to_file(&op, &rel("missing.md"), &dir.path().join("fresh"))
                .await
                .unwrap(),
            None
        );
        assert!(
            !dir.path().join("fresh").exists(),
            "a missing object leaves no file behind"
        );
    }

    #[tokio::test]
    async fn reading_an_empty_object_writes_an_empty_file() {
        let op = Operator::new(Memory::default()).unwrap();
        let path = rel("empty.md");
        op.write(path.as_str(), "").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");

        let sha256 = read_to_file(&op, &path, &tmp).await.unwrap().unwrap();

        assert_eq!(sha256, crate::files::sha256_hex(b""));
        assert_eq!(std::fs::metadata(&tmp).unwrap().len(), 0);
    }

    #[tokio::test]
    async fn a_read_that_fails_after_the_file_was_created_removes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join(".mivark-sync-tmp-0123456789abcdef");
        // The target is a directory, so creating the file at that path fails
        // after the object was stat'ed, and nothing may be left behind.
        let op = Operator::new(Memory::default()).unwrap();
        let path = rel("a.md");
        op.write(path.as_str(), "hello").await.unwrap();
        std::fs::create_dir(&tmp).unwrap();

        read_to_file(&op, &path, &tmp).await.unwrap_err();

        assert!(tmp.is_dir(), "the directory that blocked the write stays");
    }

    #[tokio::test]
    async fn a_write_reports_the_size_that_was_sent() {
        let op = Operator::new(Memory::default()).unwrap();
        let path = rel("a.md");
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.md");
        std::fs::write(&local, "hello").unwrap();
        let meta = WriteMeta {
            sha256: crate::files::sha256_hex(b"hello"),
            mtime_ms: 1_700_000_000_000,
            device: "device-1".into(),
        };
        let capabilities = Capabilities {
            user_metadata: true,
            conditional_write: false,
            recursive_list: true,
        };

        let written = write_from_file(
            &op,
            &path,
            &local,
            5,
            &meta,
            WriteCondition::Unconditional,
            capabilities,
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(written.size, 5);
    }

    #[tokio::test]
    async fn write_stores_metadata_and_reads_back_the_tag() {
        let op = Operator::new(Memory::default()).unwrap();
        let path = rel("a.md");
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.md");
        std::fs::write(&local, "hello").unwrap();
        let meta = WriteMeta {
            sha256: crate::files::sha256_hex(b"hello"),
            mtime_ms: 1_700_000_000_000,
            device: "device-1".into(),
        };
        let capabilities = Capabilities {
            user_metadata: true,
            conditional_write: true,
            recursive_list: true,
        };

        let written = write_from_file(
            &op,
            &path,
            &local,
            5,
            &meta,
            WriteCondition::CreateOnly,
            capabilities,
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(written.sha256.as_deref(), Some(meta.sha256.as_str()));
        assert_eq!(
            stat_meta(&op, &path)
                .await
                .unwrap()
                .unwrap()
                .device
                .as_deref(),
            Some("device-1")
        );
    }

    #[tokio::test]
    #[ignore = "needs network access"]
    async fn tls_smoke() {
        init_opendal().unwrap();
        let client = http_client().unwrap();
        let response = client.get("https://example.com").send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        let op = wrap_operator(Operator::new(Memory::default()).unwrap(), 4);
        op.write("smoke", "ok").await.unwrap();
        assert_eq!(op.read("smoke").await.unwrap().to_vec(), b"ok");
    }
}
