use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallChannel {
    Installed,
    #[cfg(target_os = "macos")]
    NpmCache,
    #[cfg(windows)]
    NpmPortable,
    #[cfg(windows)]
    WindowsPortable,
    ReadOnlyApp,
    #[cfg(windows)]
    WindowsOtherInstall,
}

pub fn current(config: &tauri::Config) -> InstallChannel {
    let Ok(executable) = std::env::current_exe() else {
        return InstallChannel::ReadOnlyApp;
    };
    #[cfg(target_os = "macos")]
    {
        let product = config.product_name.as_deref().unwrap_or("Mivark");
        let cache = std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .map(|home| {
                home.join("Library/Application Support")
                    .join(product)
                    .join("npm")
            });
        if cache.is_some_and(|cache| executable.starts_with(cache)) {
            return InstallChannel::NpmCache;
        }
        if executable
            .components()
            .any(|part| part.as_os_str() == "AppTranslocation")
        {
            return InstallChannel::ReadOnlyApp;
        }
        let bundle = executable
            .ancestors()
            .find(|path| path.extension().is_some_and(|ext| ext == "app"));
        if let Some(bundle) = bundle
            && let Some(parent) = bundle.parent()
            && !read_only(parent)
        {
            return InstallChannel::Installed;
        }
        InstallChannel::ReadOnlyApp
    }
    #[cfg(windows)]
    {
        use tauri::utils::{BundleType, platform::bundle_type};
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        let product = config.product_name.as_deref().unwrap_or("Mivark");
        let publisher = config.bundle.publisher.as_deref().unwrap_or_else(|| {
            config
                .identifier
                .split('.')
                .nth(1)
                .unwrap_or(&config.identifier)
        });
        let marker = bundle_type();
        if matches!(marker, Some(BundleType::Nsis)) {
            if registered(HKEY_CURRENT_USER, &executable, product, publisher) {
                return InstallChannel::Installed;
            }
            if registered(HKEY_LOCAL_MACHINE, &executable, product, publisher) {
                return InstallChannel::WindowsOtherInstall;
            }
            return InstallChannel::WindowsOtherInstall;
        }
        if std::env::var("MIVARK_NPM_PORTABLE").as_deref() == Ok("1") {
            InstallChannel::NpmPortable
        } else if marker.is_some() {
            InstallChannel::WindowsOtherInstall
        } else {
            InstallChannel::WindowsPortable
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (config, executable);
        InstallChannel::ReadOnlyApp
    }
}

#[cfg(target_os = "macos")]
fn read_only(path: &std::path::Path) -> bool {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return true;
    };
    let mut info = MaybeUninit::<libc::statvfs>::uninit();
    // The kernel writes the filesystem information when the call succeeds.
    unsafe {
        libc::statvfs(path.as_ptr(), info.as_mut_ptr()) != 0
            || info.assume_init().f_flag & libc::ST_RDONLY != 0
    }
}

#[cfg(windows)]
fn registered(
    hive: winreg::HKEY,
    executable: &std::path::Path,
    product: &str,
    publisher: &str,
) -> bool {
    use std::path::{Path, PathBuf};
    use winreg::{RegKey, enums::KEY_READ};

    fn normalize(value: &str) -> Option<PathBuf> {
        let value = value.trim().trim_matches('"');
        let path = if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{unc}"))
        } else {
            PathBuf::from(value.strip_prefix(r"\\?\").unwrap_or(value))
        };
        path.is_absolute().then_some(path)
    }

    fn existing_registry_path(key: &RegKey, name: &str) -> Option<PathBuf> {
        normalize(&key.get_value::<String, _>(name).ok()?)
    }

    fn validated(
        hive: winreg::HKEY,
        executable: &Path,
        product: &str,
        publisher: &str,
    ) -> Option<bool> {
        let root = RegKey::predef(hive);
        let uninstall = root
            .open_subkey_with_flags(
                format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{product}"),
                KEY_READ,
            )
            .ok()?;
        let manufacturer = root
            .open_subkey_with_flags(format!(r"Software\{publisher}\{product}"), KEY_READ)
            .ok()?;
        let name = uninstall.get_value::<String, _>("MainBinaryName").ok()?;
        let display_name = uninstall.get_value::<String, _>("DisplayName").ok()?;
        let display_publisher = uninstall.get_value::<String, _>("Publisher").ok()?;
        let version = uninstall.get_value::<String, _>("DisplayVersion").ok()?;
        let directory = existing_registry_path(&uninstall, "InstallLocation")?;
        let from_manufacturer = existing_registry_path(&manufacturer, "")?;
        let uninstaller = existing_registry_path(&uninstall, "UninstallString")?;
        Some(
            name.eq_ignore_ascii_case("mivark.exe")
                && display_name.eq_ignore_ascii_case(product)
                && display_publisher.eq_ignore_ascii_case(publisher)
                && version == env!("CARGO_PKG_VERSION")
                && same_file::is_same_file(&directory, from_manufacturer).unwrap_or(false)
                && same_file::is_same_file(directory.join("uninstall.exe"), uninstaller)
                    .unwrap_or(false)
                && same_file::is_same_file(directory.join(name), executable).unwrap_or(false),
        )
    }

    validated(hive, executable, product, publisher).unwrap_or(false)
}
