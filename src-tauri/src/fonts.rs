use crate::error::{FileError, FileErrorCode};

#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<String>, FileError> {
    tauri::async_runtime::spawn_blocking(system_fonts)
        .await
        .map_err(|e| FileError::new(FileErrorCode::Unknown, e.to_string(), true))?
}

#[cfg(target_os = "macos")]
fn system_fonts() -> Result<Vec<String>, FileError> {
    use std::ffi::{c_char, c_void};
    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        fn CTFontManagerCopyAvailableFontFamilyNames() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
        fn CFStringGetCString(
            string: *const c_void,
            buffer: *mut c_char,
            size: isize,
            encoding: u32,
        ) -> bool;
        fn CFRelease(value: *const c_void);
    }
    let mut fonts = Vec::new();
    // CoreText returns an owned immutable CFArray of CFStrings. Borrow each
    // string only while the array is alive, then release the array exactly once.
    unsafe {
        let array = CTFontManagerCopyAvailableFontFamilyNames();
        if array.is_null() {
            return Ok(fonts);
        }
        for i in 0..CFArrayGetCount(array) {
            let string = CFArrayGetValueAtIndex(array, i);
            let mut buffer = [0u8; 4096];
            if CFStringGetCString(
                string,
                buffer.as_mut_ptr().cast(),
                buffer.len() as isize,
                0x08000100,
            ) {
                let end = buffer.iter().position(|&b| b == 0).unwrap_or(buffer.len());
                if let Ok(name) = std::str::from_utf8(&buffer[..end]) {
                    fonts.push(name.to_string());
                }
            }
        }
        CFRelease(array);
    }
    fonts.sort();
    fonts.dedup();
    Ok(fonts)
}

#[cfg(target_os = "windows")]
fn system_fonts() -> Result<Vec<String>, FileError> {
    use std::os::windows::process::CommandExt;
    // Fixed script, no user input and no downloaded font data.
    let output = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; $fonts = New-Object System.Drawing.Text.InstalledFontCollection; @($fonts.Families | ForEach-Object { $_.Name } | Sort-Object -Unique) | ConvertTo-Json -Compress"])
        .creation_flags(0x08000000).output()
        .map_err(|e| FileError::new(FileErrorCode::Unknown, e.to_string(), true))?;
    serde_json::from_slice(&output.stdout)
        .map_err(|e| FileError::new(FileErrorCode::Unknown, e.to_string(), true))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_fonts() -> Result<Vec<String>, FileError> {
    Ok(Vec::new())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn lists_installed_font_families() {
        assert!(!super::system_fonts().unwrap().is_empty());
    }
}
