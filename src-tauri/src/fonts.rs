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

#[cfg(windows)]
fn system_fonts() -> Result<Vec<String>, FileError> {
    use windows::Win32::{
        Globalization::GetUserDefaultLocaleName,
        Graphics::DirectWrite::{DWRITE_FACTORY_TYPE_SHARED, DWriteCreateFactory, IDWriteFactory},
        System::SystemServices::LOCALE_NAME_MAX_LENGTH,
    };
    use windows::core::{BOOL, PCWSTR, w};

    let file_error = |error: windows::core::Error| {
        FileError::new(FileErrorCode::Unknown, error.to_string(), true)
    };
    let mut fonts = Vec::new();
    // DirectWrite owns the collection and localized strings. The Windows locale
    // and family-name buffers stay alive for the duration of each call.
    unsafe {
        let factory: IDWriteFactory =
            DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).map_err(file_error)?;
        let mut collection = None;
        factory
            .GetSystemFontCollection(&mut collection, true)
            .map_err(file_error)?;
        let collection = collection.ok_or_else(|| {
            FileError::new(
                FileErrorCode::Unknown,
                crate::locale::text("windowsFontsUnavailable"),
                true,
            )
        })?;

        let mut locale = [0u16; LOCALE_NAME_MAX_LENGTH as usize];
        let user_locale = if GetUserDefaultLocaleName(&mut locale) > 0 {
            PCWSTR(locale.as_ptr())
        } else {
            w!("en-US")
        };

        for family_index in 0..collection.GetFontFamilyCount() {
            let family = collection.GetFontFamily(family_index).map_err(file_error)?;
            let names = family.GetFamilyNames().map_err(file_error)?;
            let mut index = 0;
            let mut exists = BOOL::default();
            names
                .FindLocaleName(user_locale, &mut index, &mut exists)
                .map_err(file_error)?;
            if !exists.as_bool() {
                names
                    .FindLocaleName(w!("en-US"), &mut index, &mut exists)
                    .map_err(file_error)?;
                if !exists.as_bool() {
                    index = 0;
                }
            }
            let length = names.GetStringLength(index).map_err(file_error)? as usize;
            let mut name = vec![0; length + 1];
            names.GetString(index, &mut name).map_err(file_error)?;
            fonts.push(String::from_utf16_lossy(&name[..length]));
        }
    }
    fonts.sort();
    fonts.dedup();
    Ok(fonts)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn system_fonts() -> Result<Vec<String>, FileError> {
    Ok(Vec::new())
}

#[cfg(all(test, any(target_os = "macos", windows)))]
mod tests {
    #[test]
    fn lists_installed_font_families() {
        assert!(!super::system_fonts().unwrap().is_empty());
    }
}
