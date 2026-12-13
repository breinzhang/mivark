use std::sync::{Arc, Mutex};

use keyring_core::{CredentialStore, Entry};

use super::params::KEYCHAIN_SERVICE;
use crate::error::{FileError, FileErrorCode};

/// Serializes every keychain operation: the native stores do not handle
/// concurrent access to one entry reliably.
pub struct SecretStore {
    store: Arc<CredentialStore>,
    lock: Mutex<()>,
}

impl std::fmt::Debug for SecretStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretStore")
            .field("vendor", &self.store.vendor())
            .finish()
    }
}

impl SecretStore {
    pub fn new(store: Arc<CredentialStore>) -> Self {
        Self {
            store,
            lock: Mutex::new(()),
        }
    }

    /// Builds the store for the current platform, or reports that the
    /// platform has no secure credential store.
    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn platform() -> Result<Self, FileError> {
        platform_store().map(Self::new)
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn set(&self, source_id: &str, secret: &str) -> Result<(), FileError> {
        self.locked(source_id, |entry| {
            entry.set_password(secret).map_err(keychain_error)
        })
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn get(&self, source_id: &str) -> Result<Option<String>, FileError> {
        self.locked(source_id, |entry| match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(err) => Err(keychain_error(err)),
        })
    }

    #[allow(dead_code, reason = "Wired in M1-B")]
    pub fn delete(&self, source_id: &str) -> Result<(), FileError> {
        self.locked(source_id, |entry| match entry.delete_credential() {
            Ok(()) => Ok(()),
            // Removing an absent entry already yields the intended state.
            Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(err) => Err(keychain_error(err)),
        })
    }

    fn locked<T>(
        &self,
        source_id: &str,
        operation: impl FnOnce(&Entry) -> Result<T, FileError>,
    ) -> Result<T, FileError> {
        let _guard = self.lock.lock().map_err(|_| {
            FileError::new(
                FileErrorCode::Unknown,
                "sync secret store lock is poisoned",
                false,
            )
        })?;
        let entry = self
            .store
            .build(KEYCHAIN_SERVICE, source_id, None)
            .map_err(keychain_error)?;
        operation(&entry)
    }
}

#[cfg(target_os = "macos")]
fn platform_store() -> Result<Arc<CredentialStore>, FileError> {
    use apple_native_keyring_store::keychain;

    let store = keychain::Store::new().map_err(keychain_error)?;
    Ok(store as Arc<CredentialStore>)
}

#[cfg(target_os = "windows")]
fn platform_store() -> Result<Arc<CredentialStore>, FileError> {
    let store = windows_native_keyring_store::Store::new().map_err(keychain_error)?;
    Ok(store as Arc<CredentialStore>)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn platform_store() -> Result<Arc<CredentialStore>, FileError> {
    Err(FileError::new(
        FileErrorCode::UnsupportedType,
        "no secure credential store on this platform",
        false,
    ))
}

/// The keychain error text can quote the platform's own description, so only
/// a fixed category is surfaced and never the stored value.
fn keychain_error(err: keyring_core::Error) -> FileError {
    let (code, message) = match err {
        keyring_core::Error::NoEntry => (FileErrorCode::NotFound, "sync secret not found"),
        keyring_core::Error::NoStorageAccess(_) => (
            FileErrorCode::PermissionDenied,
            "sync secret store is not accessible",
        ),
        keyring_core::Error::Invalid(_, _)
        | keyring_core::Error::TooLong(_, _)
        | keyring_core::Error::BadStoreFormat(_) => (
            FileErrorCode::InvalidPath,
            "sync secret store rejected the request",
        ),
        _ => (FileErrorCode::Unknown, "sync secret store operation failed"),
    };
    FileError::new(code, message, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_store() -> (SecretStore, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let backing = dir.path().join("keyring-sample.ron");
        let config = std::collections::HashMap::from([("backing-file", backing.to_str().unwrap())]);
        let store = keyring_core::sample::Store::new_with_configuration(&config).unwrap();
        (SecretStore::new(store), dir)
    }

    #[test]
    fn set_get_overwrite_delete() {
        let (store, _dir) = sample_store();
        assert_eq!(store.get("src_0123456789ab").unwrap(), None);
        store.set("src_0123456789ab", "first").unwrap();
        assert_eq!(
            store.get("src_0123456789ab").unwrap().as_deref(),
            Some("first")
        );
        store.set("src_0123456789ab", "second").unwrap();
        assert_eq!(
            store.get("src_0123456789ab").unwrap().as_deref(),
            Some("second")
        );
        store.delete("src_0123456789ab").unwrap();
        assert_eq!(store.get("src_0123456789ab").unwrap(), None);
    }

    #[test]
    fn entries_are_isolated_per_source() {
        let (store, _dir) = sample_store();
        store.set("src_000000000001", "one").unwrap();
        store.set("src_000000000002", "two").unwrap();
        assert_eq!(
            store.get("src_000000000001").unwrap().as_deref(),
            Some("one")
        );
        assert_eq!(
            store.get("src_000000000002").unwrap().as_deref(),
            Some("two")
        );
        store.delete("src_000000000001").unwrap();
        assert_eq!(store.get("src_000000000001").unwrap(), None);
        assert_eq!(
            store.get("src_000000000002").unwrap().as_deref(),
            Some("two")
        );
    }

    #[test]
    fn deleting_an_absent_entry_succeeds() {
        let (store, _dir) = sample_store();
        store.delete("src_0123456789ab").unwrap();
    }

    #[test]
    fn secrets_never_appear_in_errors_or_debug_output() {
        let (store, _dir) = sample_store();
        store.set("src_0123456789ab", "s3cret-value").unwrap();
        let err = keychain_error(keyring_core::Error::PlatformFailure(Box::new(
            std::io::Error::other("s3cret-value"),
        )));
        assert_eq!(err.code, FileErrorCode::Unknown);
        assert!(!format!("{err:?} {err}").contains("s3cret-value"));
        assert!(!format!("{store:?}").contains("s3cret-value"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "touches the real login keychain; run manually and it cleans up"]
    fn keychain_roundtrip() {
        let store = SecretStore::platform().unwrap();
        let account = format!("src_{}", hex::encode(rand::random::<[u8; 6]>()));
        let _cleanup = Cleanup(&store, &account);
        let secret = hex::encode(rand::random::<[u8; 16]>());
        assert_eq!(store.get(&account).unwrap(), None);
        store.set(&account, &secret).unwrap();
        assert_eq!(
            store.get(&account).unwrap().as_deref(),
            Some(secret.as_str())
        );
        store.set(&account, "rotated").unwrap();
        assert_eq!(store.get(&account).unwrap().as_deref(), Some("rotated"));
        store.delete(&account).unwrap();
        assert_eq!(store.get(&account).unwrap(), None);
    }

    /// Removes the keychain entry even when an assertion fails.
    struct Cleanup<'a>(&'a SecretStore, &'a str);

    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            let _ = self.0.delete(self.1);
        }
    }
}
