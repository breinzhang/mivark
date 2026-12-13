use std::time::Duration;

pub const CONFIG_FILE: &str = "sync-config.json";
pub const CONFIG_SCHEMA: u8 = 1;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const STATE_DIR: &str = "sync/state";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const BACKUP_DIR: &str = "sync/backups";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const DEVICE_ID_FILE: &str = "sync/device-id";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const KEYCHAIN_SERVICE: &str = "app.mivark.sync";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const SAVE_DEBOUNCE: Duration = Duration::from_secs(15);
#[allow(dead_code, reason = "Wired in M1-B")]
pub const AUTO_INTERVAL_DEFAULT: u32 = 300;
pub const AUTO_INTERVAL_MIN: u32 = 60;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const FOCUS_MIN_GAP: Duration = Duration::from_secs(60);
#[allow(dead_code, reason = "Wired in M1-B")]
pub const EXIT_FLUSH_TIMEOUT: Duration = Duration::from_secs(10);
#[allow(dead_code, reason = "Wired in M1-B")]
pub const RETRY_BACKOFF_BASE: Duration = Duration::from_secs(30);
#[allow(dead_code, reason = "Wired in M1-B")]
pub const RETRY_BACKOFF_MAX: Duration = Duration::from_secs(30 * 60);
#[allow(dead_code, reason = "Wired in M1-B")]
pub const DELETE_ABS_THRESHOLD: usize = 20;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const DELETE_RATIO_THRESHOLD: f64 = 0.30;
pub const CANCEL_CHECK_FILES: usize = 200;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const MAX_FILE_BYTES_DEFAULT: u64 = 256 * 1024 * 1024;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const CONCURRENCY_DEFAULT: u8 = 4;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const BACKUP_FILE_CAP: u64 = 64 * 1024 * 1024;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const BACKUP_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);
#[allow(dead_code, reason = "Wired in M1-B")]
pub const BACKUP_TOTAL_CAP: u64 = 1024 * 1024 * 1024;
/// Modification times closer than this are treated as equal, so the hash
/// decides and every device picks the same side.
pub const LWW_TOLERANCE_MS: i64 = 2_000;
/// Temporary files a run did not clean up are removed once they are this old.
pub const STALE_TEMP_AGE: Duration = Duration::from_secs(60 * 60);
/// How many finished items are applied before the snapshot is written again.
pub const SNAPSHOT_EVERY: usize = 50;
#[allow(dead_code, reason = "Wired in M1-B")]
pub const META_SHA256: &str = "mivark-sha256";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const META_MTIME: &str = "mivark-mtime";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const META_DEVICE: &str = "mivark-device";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const SYNC_TEMP_PREFIX: &str = ".mivark-sync-tmp-";
#[allow(dead_code, reason = "Wired in M1-B")]
pub const ATOMIC_TEMP_PREFIX: &str = ".mivark-tmp-";
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
pub const READ_TIMEOUT: Duration = Duration::from_secs(60);
pub const OPERATION_TIMEOUT: Duration = Duration::from_secs(600);
pub const RETRY_TIMES: usize = 3;
pub const RETRY_MIN_DELAY: Duration = Duration::from_millis(500);
pub const RETRY_MAX_DELAY: Duration = Duration::from_secs(30);
pub const RETRY_FACTOR: f32 = 2.0;
