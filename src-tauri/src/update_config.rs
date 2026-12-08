use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::update_download::{normalize_registry, secure_url};

const CONFIG: &str = "updater-config.json";
const CACHE: &str = "updater-fallback-cache.json";
const SCHEMA: u8 = 1;
const CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const MIRROR: &str = "https://registry.npmmirror.com/";
const NPM: &str = "https://registry.npmjs.org/";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UpdateSource {
    NpmMirror,
    Npm,
    Custom,
    Github,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConfig {
    pub schema: u8,
    pub source: UpdateSource,
    pub custom_registry: Option<String>,
    pub auto_check: bool,
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            schema: SCHEMA,
            source: UpdateSource::NpmMirror,
            custom_registry: None,
            auto_check: true,
        }
    }
}

impl UpdateConfig {
    pub fn validated(mut self) -> Result<Self, String> {
        if self.schema != SCHEMA {
            return Err("Unsupported updater settings schema.".into());
        }
        self.custom_registry = self
            .custom_registry
            .as_deref()
            .map(normalize_registry)
            .transpose()?;
        if self.source == UpdateSource::Custom && self.custom_registry.is_none() {
            return Err("Enter an HTTPS npm registry.".into());
        }
        Ok(self)
    }

    pub fn registry(&self) -> Option<&str> {
        match self.source {
            UpdateSource::NpmMirror => {
                Some(option_env!("MIVARK_UPDATE_REGISTRY").unwrap_or(MIRROR))
            }
            UpdateSource::Npm => Some(NPM),
            UpdateSource::Custom => self.custom_registry.as_deref(),
            UpdateSource::Github => None,
        }
    }

    pub fn source_changed(&self, other: &Self) -> bool {
        self.source != other.source || self.registry() != other.registry()
    }
}

pub fn local_data<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|err| err.to_string())
}

fn write_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let directory = path.parent().ok_or("Missing settings directory.")?;
        std::fs::create_dir_all(directory)?;
        let temp = tempfile::NamedTempFile::new_in(directory)?;
        serde_json::to_writer(temp.as_file(), value)?;
        temp.as_file().sync_all()?;
        temp.persist(path)?;
        Ok(())
    })();
    result.map_err(|err| err.to_string())
}

pub fn save(directory: &Path, config: &UpdateConfig) -> Result<(), String> {
    write_atomic(&directory.join(CONFIG), config)
}

pub fn load(directory: &Path, legacy_auto_check: Option<bool>) -> Result<UpdateConfig, String> {
    let path = directory.join(CONFIG);
    match std::fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<UpdateConfig>(&bytes)
            .map_err(|err| err.to_string())
            .and_then(UpdateConfig::validated)
        {
            Ok(config) => Ok(config),
            Err(error) => {
                eprintln!("Malformed updater configuration, restoring defaults: {error}");
                let config = UpdateConfig::default();
                save(directory, &config)?;
                Ok(config)
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let config = UpdateConfig {
                auto_check: legacy_auto_check.unwrap_or(true),
                ..UpdateConfig::default()
            };
            save(directory, &config)?;
            Ok(config)
        }
        Err(error) => Err(error.to_string()),
    }
}

pub fn github_endpoint(config: &tauri::Config) -> Option<String> {
    let raw = config
        .plugins
        .0
        .get("updater")?
        .get("endpoints")?
        .as_array()?
        .first()?
        .as_str()?;
    secure_url(raw).ok().map(Into::into)
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct FallbackConfirmation {
    schema: u8,
    source: UpdateSource,
    registry: String,
    endpoint: String,
    target: String,
    version: String,
    confirmed_at: u64,
}

pub struct CacheKey<'a> {
    pub source: UpdateSource,
    pub registry: &'a str,
    pub endpoint: &'a str,
    pub target: &'a str,
    pub version: &'a str,
}

impl CacheKey<'_> {
    fn record(&self, timestamp: u64) -> FallbackConfirmation {
        FallbackConfirmation {
            schema: SCHEMA,
            source: self.source,
            registry: self.registry.into(),
            endpoint: self.endpoint.into(),
            target: self.target.into(),
            version: self.version.into(),
            confirmed_at: timestamp,
        }
    }

    pub fn fresh(&self, directory: &Path, now: SystemTime) -> bool {
        let Some(now) = now
            .duration_since(UNIX_EPOCH)
            .ok()
            .map(|time| time.as_secs())
        else {
            return false;
        };
        let Some(record) = std::fs::read(directory.join(CACHE))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<FallbackConfirmation>(&bytes).ok())
        else {
            return false;
        };
        now.checked_sub(record.confirmed_at)
            .is_some_and(|age| age < CACHE_TTL.as_secs())
            && record == self.record(record.confirmed_at)
    }

    pub fn save(&self, directory: &Path, now: SystemTime) -> Result<(), String> {
        let now = now
            .duration_since(UNIX_EPOCH)
            .map_err(|err| err.to_string())?;
        write_atomic(&directory.join(CACHE), &self.record(now.as_secs()))
    }
}

pub fn clear_cache(directory: &Path) {
    if let Err(error) = std::fs::remove_file(directory.join(CACHE))
        && error.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("Could not remove updater fallback confirmation: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_once_and_restores_defaults_on_corruption() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        assert!(!load(path, Some(false)).unwrap().auto_check);
        assert!(!load(path, Some(true)).unwrap().auto_check);
        std::fs::write(path.join(CONFIG), b"malformed").unwrap();
        assert_eq!(load(path, Some(false)).unwrap(), UpdateConfig::default());
        assert_eq!(load(path, Some(false)).unwrap(), UpdateConfig::default());
    }

    #[test]
    fn custom_registry_preserves_prefix_and_rejects_credentials_and_url_parameters() {
        assert_eq!(
            normalize_registry("https://EXAMPLE.test/mirrors/npm").unwrap(),
            "https://example.test/mirrors/npm/"
        );
        for url in [
            "http://host.test/",
            "https://@host.test",
            "https://a:b@host.test",
            "https://host.test/?",
            "https://host.test/#fragment",
        ] {
            assert!(normalize_registry(url).is_err(), "{url}");
        }
    }

    #[test]
    fn confirmation_survives_restart_and_expires_on_identity_or_time_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path();
        let time = UNIX_EPOCH + Duration::from_secs(100);
        let key = CacheKey {
            source: UpdateSource::NpmMirror,
            registry: MIRROR,
            endpoint: "https://example.test/latest",
            target: "darwin-aarch64",
            version: "0.1.10",
        };
        assert!(!key.fresh(path, time));
        key.save(path, time).unwrap();
        assert!(key.fresh(path, time + Duration::from_secs(1)));
        assert!(!key.fresh(path, time - Duration::from_secs(1)));
        assert!(!key.fresh(path, time + CACHE_TTL));
        assert!(
            !CacheKey {
                version: "0.1.11",
                ..key
            }
            .fresh(path, time)
        );
        assert!(
            !CacheKey {
                registry: NPM,
                ..key
            }
            .fresh(path, time)
        );
        assert!(
            !CacheKey {
                target: "windows-x86_64",
                ..key
            }
            .fresh(path, time)
        );
        assert!(
            !CacheKey {
                endpoint: "https://other.test/latest",
                ..key
            }
            .fresh(path, time)
        );
        std::fs::write(path.join(CACHE), b"broken").unwrap();
        assert!(!key.fresh(path, time));
    }
}
