use serde::{Deserialize, Serialize};

/// Machine-readable error codes shared with the frontend (04-INTERFACES-AND-DATA.md §2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FileErrorCode {
    NotFound,
    PermissionDenied,
    UnsupportedType,
    InvalidUtf8,
    FileTooLarge,
    ExternalModification,
    DiskFull,
    AtomicReplaceFailed,
    InvalidPath,
    AssetOutsideRoot,
    AssetTypeDenied,
    NotAuthorized,
    PathExists,
    ConditionFailed,
    AuthFailed,
    NetworkError,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileError {
    pub code: FileErrorCode,
    pub message: String,
    pub recoverable: bool,
}

impl FileError {
    pub fn new(code: FileErrorCode, message: impl Into<String>, recoverable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            recoverable,
        }
    }

    pub fn not_authorized(path: &str) -> Self {
        Self::new(
            FileErrorCode::NotAuthorized,
            crate::locale::detail("unauthorizedPath", path),
            false,
        )
    }
}

impl std::fmt::Display for FileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for FileError {}

/// Map an io::Error onto the shared error vocabulary, preserving enough
/// detail for the UI to tell permission / disk-full / missing apart.
pub fn io_error(path: &str, err: &std::io::Error) -> FileError {
    let msg = format!("{path}: {err}");
    match err.kind() {
        std::io::ErrorKind::NotFound => FileError::new(FileErrorCode::NotFound, msg, false),
        std::io::ErrorKind::PermissionDenied => {
            FileError::new(FileErrorCode::PermissionDenied, msg, false)
        }
        _ => {
            // Space exhaustion surfaces as ENOSPC on unix and often as
            // "There is not enough space on the disk." on Windows.
            let raw = err.raw_os_error().unwrap_or(0);
            if raw == 28 || err.to_string().to_lowercase().contains("not enough space") {
                FileError::new(FileErrorCode::DiskFull, msg, true)
            } else {
                FileError::new(FileErrorCode::Unknown, msg, true)
            }
        }
    }
}
