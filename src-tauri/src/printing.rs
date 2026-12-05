use crate::error::{FileError, FileErrorCode};

#[cfg(target_os = "macos")]
mod footer;

fn print_error(error: impl ToString) -> FileError {
    FileError::new(FileErrorCode::Unknown, error.to_string(), true)
}

#[tauri::command]
pub async fn print_markdown(window: tauri::WebviewWindow) -> Result<(), FileError> {
    #[cfg(target_os = "macos")]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |platform| {
                let _ = send.send(macos::show_print_sheet(platform));
            })
            .map_err(print_error)?;
        receive.await.map_err(print_error)?
    }
    #[cfg(not(target_os = "macos"))]
    window.print().map_err(print_error)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::{rc::Retained, runtime::NSObjectProtocol};
    use objc2_app_kit::{NSPrintInfo, NSPrintOperation};
    use objc2_foundation::NSCopying;
    use objc2_web_kit::WKWebView;

    pub fn show_print_sheet(platform: tauri::webview::PlatformWebview) -> Result<(), FileError> {
        // Tauri supplies a live WKWebView pointer on the AppKit main thread.
        let webview: &WKWebView = unsafe { &*platform.inner().cast() };
        let window = webview
            .window()
            .ok_or_else(|| print_error("打印视图没有关联窗口"))?;
        if !webview.respondsToSelector(objc2::sel!(printOperationWithPrintInfo:)) {
            return Err(print_error("当前系统不支持网页打印"));
        }

        let print_info = NSPrintInfo::sharedPrintInfo().copy();
        // WebKit may return nil when it cannot create the operation.
        let operation: Option<Retained<NSPrintOperation>> =
            unsafe { objc2::msg_send![webview, printOperationWithPrintInfo: &*print_info] };
        let operation = operation.ok_or_else(|| print_error("无法创建打印作业"))?;
        let view = operation
            .view()
            .ok_or_else(|| print_error("无法创建打印视图"))?;
        // WKWebView can return a zero-size printing view. Give AppKit the
        // actual view bounds before it calculates pages for preview or PDF.
        view.setFrame(webview.bounds());
        operation.setCanSpawnSeparateThread(true);
        // The sheet owns the native settings and all three actions.
        unsafe {
            operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                &window,
                None,
                None,
                std::ptr::null_mut(),
            );
        }
        if let Some(sheet) = window.attachedSheet() {
            super::footer::replace_actions(&sheet);
        }
        Ok(())
    }
}
