use std::{
    collections::BTreeSet,
    fs, io,
    path::{Component, Path, PathBuf},
};

use rand::Rng;
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use super::params::{
    AUTO_INTERVAL_MIN, CONCURRENCY_DEFAULT, CONFIG_FILE, CONFIG_SCHEMA, DEVICE_ID_FILE,
    MAX_FILE_BYTES_DEFAULT,
};
use crate::{
    error::{FileError, FileErrorCode, io_error},
    files::{AtomicWrite, atomic_write},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    pub schema: u8,
    pub default_source_id: Option<String>,
    pub sources: Vec<SourceConfig>,
    pub projects: Vec<ProjectBinding>,
    pub limits: SyncLimits,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceConfig {
    pub id: String,
    pub name: String,
    pub kind: SourceKind,
    pub root: String,
    pub s3: Option<S3Settings>,
    pub webdav: Option<WebdavSettings>,
    pub gdrive: Option<GdriveSettings>,
    pub capabilities: Option<ProbedCapabilities>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    S3,
    Webdav,
    Gdrive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Settings {
    pub preset: S3Preset,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub path_style: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum S3Preset {
    Aws,
    CloudflareR2,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavSettings {
    pub preset: WebdavPreset,
    pub endpoint: String,
    pub username: String,
    pub allow_insecure_http: bool,
    pub disable_depth_infinity: bool,
    pub max_requests_per_minute: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WebdavPreset {
    Generic,
    Nutstore,
    Nextcloud,
}

impl WebdavPreset {
    pub fn settings(self) -> WebdavSettings {
        let endpoint = match self {
            Self::Nutstore => "https://dav.jianguoyun.com/dav/",
            Self::Nextcloud => "https://HOST/remote.php/dav/files/USERNAME/",
            Self::Generic => "",
        };
        WebdavSettings {
            preset: self,
            endpoint: endpoint.into(),
            username: String::new(),
            allow_insecure_http: false,
            disable_depth_infinity: self == Self::Nutstore,
            max_requests_per_minute: (self == Self::Nutstore).then_some(20),
        }
    }
}

impl SourceConfig {
    pub fn concurrency(&self, limit: usize) -> usize {
        if self.kind == SourceKind::Webdav
            && self
                .webdav
                .as_ref()
                .is_some_and(|w| w.preset == WebdavPreset::Nutstore)
        {
            limit.min(2)
        } else {
            limit
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GdriveSettings {
    pub account_email: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbedCapabilities {
    pub user_metadata: bool,
    pub conditional_write: bool,
    pub recursive_list: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBinding {
    pub root: String,
    pub remote_name: String,
    pub enabled: bool,
    pub auto_interval_sec: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLimits {
    pub max_file_bytes: u64,
    pub concurrency: u8,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            schema: CONFIG_SCHEMA,
            default_source_id: None,
            sources: Vec::new(),
            projects: Vec::new(),
            limits: SyncLimits {
                max_file_bytes: MAX_FILE_BYTES_DEFAULT,
                concurrency: CONCURRENCY_DEFAULT,
            },
        }
    }
}

#[derive(Clone, Copy)]
enum PlainHttp {
    Never,
    LoopbackOnly,
    Allowed,
}

impl SyncConfig {
    pub fn check_remote_name(&self, root: &str, name: &str) -> Result<(), FileError> {
        let name = normalize_remote_path(name)?;
        let path = Path::new(&name);
        if name.is_empty()
            || self.projects.iter().any(|other| {
                other.root != root
                    && (path.starts_with(&other.remote_name)
                        || Path::new(&other.remote_name).starts_with(path))
            })
        {
            return Err(invalid("project remote directories must not overlap"));
        }
        Ok(())
    }

    /// Normalizes remote paths and project roots, then checks every rule.
    pub fn validated(mut self) -> Result<Self, FileError> {
        if self.schema != CONFIG_SCHEMA {
            return Err(invalid(format!(
                "sync config schema must be {CONFIG_SCHEMA}"
            )));
        }
        let mut ids = BTreeSet::new();
        for source in &mut self.sources {
            if !is_source_id(&source.id) {
                return Err(invalid(
                    "sync source id must be src_ followed by 12 lowercase hex digits",
                ));
            }
            if !ids.insert(source.id.clone()) {
                return Err(invalid("sync source ids must be unique"));
            }
            source.root = normalize_remote_path(&source.root)?;
            validate_source(source)?;
        }
        if let Some(id) = &self.default_source_id
            && !ids.contains(id)
        {
            return Err(invalid("the default sync source does not exist"));
        }
        let mut roots = BTreeSet::new();
        for project in &mut self.projects {
            project.root = normalize_project_root(&project.root)?;
            project.remote_name = normalize_remote_path(&project.remote_name)?;
            if project.remote_name.is_empty() {
                return Err(invalid("project remote name must not be empty"));
            }
            if project.auto_interval_sec < AUTO_INTERVAL_MIN {
                return Err(invalid(format!(
                    "project auto interval must be at least {AUTO_INTERVAL_MIN} seconds"
                )));
            }
            if !roots.insert(project.root.clone()) {
                return Err(invalid("the same project root is bound twice"));
            }
        }
        for project in &self.projects {
            self.check_remote_name(&project.root, &project.remote_name)?;
        }
        if self.limits.concurrency == 0 {
            return Err(invalid("sync concurrency must be at least 1"));
        }
        Ok(self)
    }
}

fn validate_source(source: &SourceConfig) -> Result<(), FileError> {
    match source.kind {
        SourceKind::S3 => {
            let s3 = source
                .s3
                .as_ref()
                .ok_or_else(|| invalid("an s3 source requires s3 settings"))?;
            if s3.bucket.is_empty() {
                return Err(invalid("s3 bucket must not be empty"));
            }
            if s3.preset == S3Preset::CloudflareR2 && s3.region != "auto" {
                return Err(invalid("cloudflare r2 region must be auto"));
            }
            validate_endpoint(&s3.endpoint, PlainHttp::LoopbackOnly)
        }
        SourceKind::Webdav => {
            let webdav = source
                .webdav
                .as_ref()
                .ok_or_else(|| invalid("a webdav source requires webdav settings"))?;
            if webdav.max_requests_per_minute == Some(0) || webdav.username.trim().is_empty() {
                return Err(invalid(
                    "webdav requires a username and a positive request limit when set",
                ));
            }
            if webdav.endpoint == WebdavPreset::Nextcloud.settings().endpoint {
                return Err(invalid("replace the Nextcloud endpoint template"));
            }
            if webdav.endpoint.contains(['?', '#']) {
                return Err(invalid(
                    "webdav endpoint cannot contain a query or fragment",
                ));
            }
            let plain = if webdav.allow_insecure_http {
                PlainHttp::Allowed
            } else {
                PlainHttp::Never
            };
            validate_endpoint(&webdav.endpoint, plain)
        }
        SourceKind::Gdrive => Ok(()),
    }
}

fn validate_endpoint(endpoint: &str, plain: PlainHttp) -> Result<(), FileError> {
    let url = reqwest::Url::parse(endpoint)
        .map_err(|_| invalid("sync source endpoint is not a valid URL"))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    let plain_ok = match plain {
        PlainHttp::Never => false,
        PlainHttp::LoopbackOnly => loopback,
        PlainHttp::Allowed => true,
    };
    if url.scheme() != "https" && !(url.scheme() == "http" && plain_ok) {
        return Err(invalid("sync source endpoint must use https"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid("sync source endpoint must not embed credentials"));
    }
    Ok(())
}

pub fn normalize_remote_path(value: &str) -> Result<String, FileError> {
    let trimmed = value.trim_matches('/');
    if value.contains('\\')
        || trimmed
            .split('/')
            .any(|part| matches!(part, "." | ".." | "") && !trimmed.is_empty())
    {
        return Err(invalid(
            "sync remote paths must not contain backslashes, empty segments, . or .. segments",
        ));
    }
    Ok(trimmed.nfc().collect())
}

pub fn check_bound_root(root: &str) -> Result<(), FileError> {
    let path = Path::new(root);
    let canonical = fs::canonicalize(path).map_err(|e| io_error(root, &e))?;
    if canonical != path || !canonical.is_dir() {
        return Err(invalid("the bound project must be a canonical directory"));
    }
    Ok(())
}

pub fn normalize_project_root(root: &str) -> Result<String, FileError> {
    let path = Path::new(root);
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(invalid("project root must be an absolute path without .."));
    }
    Ok(path
        .components()
        .collect::<PathBuf>()
        .to_string_lossy()
        .into_owned())
}

fn invalid(message: impl Into<String>) -> FileError {
    FileError::new(FileErrorCode::InvalidPath, message, false)
}

pub fn new_source_id() -> String {
    let mut bytes = [0u8; 6];
    rand::rng().fill_bytes(&mut bytes);
    format!("src_{}", hex::encode(bytes))
}

pub fn is_source_id(id: &str) -> bool {
    id.strip_prefix("src_").is_some_and(is_lower_hex_12)
}

fn is_lower_hex_12(digits: &str) -> bool {
    digits.len() == 12 && is_lower_hex(digits)
}

pub fn is_device_id(id: &str) -> bool {
    id.len() == 32 && is_lower_hex(id)
}

fn is_lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn device_id(dir: &Path) -> Result<String, FileError> {
    let path = dir.join(DEVICE_ID_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => parse_device_id(&text, &path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => create_device_id(&path),
        Err(err) => Err(io_error(&path.to_string_lossy(), &err)),
    }
}

fn parse_device_id(text: &str, path: &Path) -> Result<String, FileError> {
    let id = text.trim();
    if is_device_id(id) {
        return Ok(id.to_string());
    }
    Err(FileError::new(
        FileErrorCode::Unknown,
        format!("{} is not a valid device id", path.display()),
        false,
    ))
}

fn create_device_id(path: &Path) -> Result<String, FileError> {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    let id = hex::encode(bytes);
    let dir = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(dir).map_err(|err| io_error(&dir.to_string_lossy(), &err))?;
    let written = atomic_write(path, id.as_bytes(), AtomicWrite::CreateNew, || Ok(()));
    match written {
        Ok(()) => Ok(id),
        // Another process won the race; adopt the id it wrote.
        Err(err) if err.code == FileErrorCode::PathExists => match fs::read_to_string(path) {
            Ok(text) => parse_device_id(&text, path),
            Err(err) => Err(io_error(&path.to_string_lossy(), &err)),
        },
        Err(err) => Err(err),
    }
}

/// A missing file yields the default config. An unreadable or invalid one is
/// reported and left untouched.
pub fn load(dir: &Path) -> Result<SyncConfig, FileError> {
    let path = dir.join(CONFIG_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(SyncConfig::default()),
        Err(err) => return Err(io_error(&path.to_string_lossy(), &err)),
    };
    let parsed = serde_json::from_slice::<SyncConfig>(&bytes);
    let config = parsed.map_err(|err| unreadable(&path, err.to_string()))?;
    config
        .validated()
        .map_err(|err| unreadable(&path, err.message))
}

fn unreadable(path: &Path, detail: impl std::fmt::Display) -> FileError {
    FileError::new(
        FileErrorCode::Unknown,
        format!(
            "{} is not a valid sync configuration: {detail}",
            path.display()
        ),
        false,
    )
}

pub fn save(dir: &Path, config: &SyncConfig) -> Result<(), FileError> {
    let path = dir.join(CONFIG_FILE);
    fs::create_dir_all(dir).map_err(|err| io_error(&dir.to_string_lossy(), &err))?;
    let bytes = serde_json::to_vec_pretty(config).map_err(|err| {
        FileError::new(
            FileErrorCode::Unknown,
            format!("unable to encode sync configuration: {err}"),
            false,
        )
    })?;
    atomic_write(&path, &bytes, AtomicWrite::Replace, || Ok(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s3_source(id: &str) -> SourceConfig {
        SourceConfig {
            id: id.into(),
            name: "bucket".into(),
            kind: SourceKind::S3,
            root: String::new(),
            s3: Some(S3Settings {
                preset: S3Preset::Custom,
                endpoint: "https://s3.example.com".into(),
                region: "us-east-1".into(),
                bucket: "notes".into(),
                access_key_id: "key-id".into(),
                path_style: true,
            }),
            webdav: None,
            gdrive: None,
            capabilities: None,
        }
    }

    fn config_with(mut config: SyncConfig) -> SyncConfig {
        if config.default_source_id.is_none() && !config.sources.is_empty() {
            config.default_source_id = Some(config.sources[0].id.clone());
        }
        config
    }

    fn accept(config: SyncConfig) -> SyncConfig {
        config_with(config).validated().unwrap()
    }

    fn reject(config: SyncConfig) -> String {
        config_with(config).validated().unwrap_err().message
    }

    #[cfg(windows)]
    const PROJECT_ROOT: &str = r"C:\tmp\notes";
    #[cfg(not(windows))]
    const PROJECT_ROOT: &str = "/tmp/notes";

    fn project(root: &str) -> ProjectBinding {
        ProjectBinding {
            root: root.into(),
            remote_name: "notes".into(),
            enabled: true,
            auto_interval_sec: AUTO_INTERVAL_MIN,
        }
    }

    #[test]
    fn bound_roots_must_be_canonical_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        check_bound_root(root.to_str().unwrap()).unwrap();
        let file = root.join("file");
        fs::write(&file, "").unwrap();
        assert!(check_bound_root(file.to_str().unwrap()).is_err());
        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&root, &link).unwrap();
            assert!(check_bound_root(link.to_str().unwrap()).is_err());
        }
    }

    #[test]
    fn rejects_ambiguous_remote_directories() {
        let config = SyncConfig {
            projects: vec![project(PROJECT_ROOT)],
            ..SyncConfig::default()
        };
        for name in [".", "a/./b", "a//b", "notes", "notes/sub"] {
            assert!(config.check_remote_name("other", name).is_err());
        }
        assert!(config.check_remote_name("other", "notes2").is_ok());
    }

    fn write_bytes(dir: &Path, bytes: &[u8]) -> PathBuf {
        let path = dir.join(CONFIG_FILE);
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn default_config_round_trips_through_json() {
        let config = SyncConfig::default();
        let json = serde_json::to_string(&config).unwrap();
        assert!(json.contains("\"defaultSourceId\":null"));
        assert!(json.contains("\"maxFileBytes\":268435456"));
        assert_eq!(serde_json::from_str::<SyncConfig>(&json).unwrap(), config);
    }

    #[test]
    fn default_config_matches_plan_values() {
        let config = SyncConfig::default();
        assert_eq!(config.schema, 1);
        assert_eq!(config.default_source_id, None);
        assert!(config.sources.is_empty() && config.projects.is_empty());
        assert_eq!(config.limits.max_file_bytes, 268_435_456);
        assert_eq!(config.limits.concurrency, 4);
    }

    #[test]
    fn valid_config_is_accepted_and_normalized() {
        let mut source = s3_source("src_0123456789ab");
        source.root = "/notes/dir//".into();
        let mut binding = project(&format!("{PROJECT_ROOT}/"));
        binding.remote_name = "notes/".into();
        let config = accept(SyncConfig {
            sources: vec![source],
            projects: vec![binding],
            ..SyncConfig::default()
        });
        assert_eq!(config.sources[0].root, "notes/dir");
        assert_eq!(config.projects[0].root, PROJECT_ROOT);
        assert_eq!(config.projects[0].remote_name, "notes");
    }

    #[test]
    fn schema_must_equal_config_schema() {
        let config = SyncConfig {
            schema: 2,
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("schema"));
    }

    #[test]
    fn source_id_must_be_src_plus_12_lowercase_hex() {
        for id in [
            "src_0123456789AB",
            "src_012345678",
            "src_0123456789abc",
            "0123456789ab",
            "src_0123456789ag",
        ] {
            let config = SyncConfig {
                sources: vec![s3_source(id)],
                ..SyncConfig::default()
            };
            assert!(reject(config).contains("source id"), "{id}");
        }
    }

    #[test]
    fn source_ids_must_be_unique() {
        let config = SyncConfig {
            sources: vec![s3_source("src_0123456789ab"), s3_source("src_0123456789ab")],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("unique"));
    }

    #[test]
    fn default_source_must_exist() {
        let config = SyncConfig {
            default_source_id: Some("src_000000000000".into()),
            sources: vec![s3_source("src_0123456789ab")],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("default sync source"));
    }

    #[test]
    fn s3_bucket_must_not_be_empty() {
        let mut source = s3_source("src_0123456789ab");
        source.s3.as_mut().unwrap().bucket = String::new();
        let config = SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("bucket"));
    }

    #[test]
    fn s3_endpoint_must_be_https() {
        for endpoint in ["http://s3.example.com", "ftp://s3.example.com", "not a url"] {
            let mut source = s3_source("src_0123456789ab");
            source.s3.as_mut().unwrap().endpoint = endpoint.into();
            let config = SyncConfig {
                sources: vec![source],
                ..SyncConfig::default()
            };
            assert!(reject(config).contains("endpoint"), "{endpoint}");
        }
    }

    #[test]
    fn s3_endpoint_may_be_http_on_loopback() {
        for endpoint in [
            "http://127.0.0.1:19000",
            "http://localhost:9000",
            "https://s3.example.com",
        ] {
            let mut source = s3_source("src_0123456789ab");
            source.s3.as_mut().unwrap().endpoint = endpoint.into();
            let config = SyncConfig {
                sources: vec![source],
                ..SyncConfig::default()
            };
            assert_eq!(
                accept(config).sources[0].s3.as_ref().unwrap().endpoint,
                endpoint
            );
        }
    }

    #[test]
    fn s3_endpoint_must_not_embed_credentials() {
        let mut source = s3_source("src_0123456789ab");
        source.s3.as_mut().unwrap().endpoint = "https://user:pw@s3.example.com".into();
        let config = SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("credentials"));
    }

    #[test]
    fn r2_preset_forces_region_auto() {
        let mut source = s3_source("src_0123456789ab");
        let s3 = source.s3.as_mut().unwrap();
        s3.preset = S3Preset::CloudflareR2;
        s3.region = "us-east-1".into();
        let config = SyncConfig {
            sources: vec![source.clone()],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("auto"));

        source.s3.as_mut().unwrap().region = "auto".into();
        let config = SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        };
        assert!(config.validated().is_ok());
    }

    #[test]
    fn s3_source_requires_s3_settings() {
        let mut source = s3_source("src_0123456789ab");
        source.s3 = None;
        let config = SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("s3 settings"));
    }

    fn webdav_source(allow_insecure: bool) -> SourceConfig {
        SourceConfig {
            id: "src_0123456789ab".into(),
            name: "dav".into(),
            kind: SourceKind::Webdav,
            root: String::new(),
            s3: None,
            webdav: Some(WebdavSettings {
                preset: WebdavPreset::Generic,
                endpoint: "http://dav.example.com".into(),
                username: "user".into(),
                allow_insecure_http: allow_insecure,
                disable_depth_infinity: false,
                max_requests_per_minute: None,
            }),
            gdrive: None,
            capabilities: None,
        }
    }

    #[test]
    fn webdav_limits_and_presets() {
        let mut source = webdav_source(false);
        let mut settings = WebdavPreset::Nutstore.settings();
        assert_eq!(settings.endpoint, "https://dav.jianguoyun.com/dav/");
        assert!(settings.disable_depth_infinity);
        assert_eq!(settings.max_requests_per_minute, Some(20));
        settings.username = "user".into();
        source.webdav = Some(settings);
        assert!(validate_source(&source).is_ok());
        assert_eq!(source.concurrency(8), 2);
        assert_eq!(source.concurrency(1), 1);
        source.webdav.as_mut().unwrap().max_requests_per_minute = Some(0);
        assert!(validate_source(&source).is_err());
        source.webdav.as_mut().unwrap().max_requests_per_minute = None;
        for endpoint in [
            "https://user@dav.example.org",
            "https://dav.example.org?",
            "ftp://dav.example.org",
        ] {
            source.webdav.as_mut().unwrap().endpoint = endpoint.into();
            assert!(validate_source(&source).is_err());
        }
    }

    #[test]
    fn webdav_http_requires_allow_insecure_http() {
        let config = SyncConfig {
            sources: vec![webdav_source(false)],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("https"));
        accept(SyncConfig {
            sources: vec![webdav_source(true)],
            ..SyncConfig::default()
        });
    }

    #[test]
    fn webdav_loopback_does_not_bypass_https() {
        let mut source = webdav_source(false);
        source.webdav.as_mut().unwrap().endpoint = "http://127.0.0.1:18080".into();
        let config = SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("https"));
    }

    #[test]
    fn webdav_source_requires_webdav_settings() {
        let mut source = webdav_source(true);
        source.webdav = None;
        let config = SyncConfig {
            sources: vec![source],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("webdav settings"));
    }

    #[test]
    fn remote_paths_reject_backslashes_and_parent_segments() {
        for root in [r"notes\dir", "notes/../secret", "../notes"] {
            let mut source = s3_source("src_0123456789ab");
            source.root = root.into();
            let config = SyncConfig {
                sources: vec![source],
                ..SyncConfig::default()
            };
            assert!(reject(config).contains("remote paths"), "{root}");
        }
        let mut binding = project(PROJECT_ROOT);
        binding.remote_name = "notes/..".into();
        let config = SyncConfig {
            projects: vec![binding],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("remote paths"));
    }

    #[test]
    fn remote_name_must_not_be_empty() {
        let mut binding = project(PROJECT_ROOT);
        binding.remote_name = "/".into();
        let config = SyncConfig {
            projects: vec![binding],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("remote name"));
    }

    #[test]
    fn auto_interval_has_a_minimum() {
        let mut binding = project(PROJECT_ROOT);
        binding.auto_interval_sec = AUTO_INTERVAL_MIN - 1;
        let config = SyncConfig {
            projects: vec![binding],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("auto interval"));

        let mut binding = project(PROJECT_ROOT);
        binding.auto_interval_sec = AUTO_INTERVAL_MIN;
        let config = SyncConfig {
            projects: vec![binding],
            ..SyncConfig::default()
        };
        assert!(config.validated().is_ok());
    }

    #[test]
    fn project_root_must_be_absolute() {
        let config = SyncConfig {
            projects: vec![project("relative/notes")],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("absolute"));

        #[cfg(unix)]
        {
            let config = SyncConfig {
                projects: vec![project("/tmp/../notes")],
                ..SyncConfig::default()
            };
            assert!(reject(config).contains("absolute"));
        }
    }

    #[test]
    fn project_roots_must_be_unique() {
        let config = SyncConfig {
            projects: vec![project(PROJECT_ROOT), project(PROJECT_ROOT)],
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("twice"));
    }

    #[test]
    fn concurrency_must_be_positive() {
        let config = SyncConfig {
            limits: SyncLimits {
                max_file_bytes: 1,
                concurrency: 0,
            },
            ..SyncConfig::default()
        };
        assert!(reject(config).contains("concurrency"));
    }

    #[test]
    fn load_returns_default_when_file_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()).unwrap(), SyncConfig::default());
        assert!(!dir.path().join(CONFIG_FILE).exists());
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let config = SyncConfig {
            sources: vec![s3_source("src_0123456789ab")],
            projects: vec![project(PROJECT_ROOT)],
            ..SyncConfig::default()
        };
        save(dir.path(), &config).unwrap();
        assert_eq!(load(dir.path()).unwrap().schema, CONFIG_SCHEMA);
        let loaded = load(dir.path()).unwrap();
        assert_eq!(loaded.default_source_id, config.default_source_id);
        assert_eq!(loaded.sources, config.sources);
        assert_eq!(loaded.projects, config.projects);
    }

    #[test]
    fn corrupted_file_is_reported_and_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        for bytes in [
            &b"{ not json"[..],
            &b"{\"schema\":9,\"defaultSourceId\":null,\"sources\":[],\"projects\":[],\"limits\":{\"maxFileBytes\":1,\"concurrency\":4}}"[..],
            &b"{\"schema\":1,\"defaultSourceId\":\"src_000000000000\",\"sources\":[],\"projects\":[],\"limits\":{\"maxFileBytes\":1,\"concurrency\":4}}"[..],
        ] {
            let path = write_bytes(dir.path(), bytes);
            assert!(load(dir.path()).is_err(), "{}", String::from_utf8_lossy(bytes));
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn new_source_id_has_the_documented_format() {
        let mut seen = BTreeSet::new();
        for _ in 0..64 {
            let id = new_source_id();
            assert!(is_source_id(&id), "{id}");
            assert_eq!(id.len(), 16);
            assert!(seen.insert(id));
        }
    }

    #[test]
    fn device_id_is_generated_once_and_stable() {
        let dir = tempfile::tempdir().unwrap();
        let first = device_id(dir.path()).unwrap();
        assert_eq!(first.len(), 32);
        assert!(is_device_id(&first));
        assert_eq!(device_id(dir.path()).unwrap(), first);
        let stored = fs::read_to_string(dir.path().join("sync/device-id")).unwrap();
        assert_eq!(stored.trim(), first);
    }

    #[test]
    fn device_ids_differ_between_directories() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        assert_ne!(device_id(a.path()).unwrap(), device_id(b.path()).unwrap());
    }

    #[test]
    fn invalid_stored_device_id_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("sync")).unwrap();
        fs::write(dir.path().join("sync/device-id"), "not-hex").unwrap();
        assert!(device_id(dir.path()).is_err());
    }
}
