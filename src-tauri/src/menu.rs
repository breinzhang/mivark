use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Build the native application menu and set it as the app menu (TODO 07-01;
/// user report 2026-11-03: the default Tauri menu was showing because the
/// built menu was never assigned). Custom items emit `mivark://menu` events
/// to the FOCUSED window — each window's store acts on its own documents.
/// The accelerators here are the single source of shortcut registration on
/// desktop (the JS keydown handler stays as fallback with a 30 ms dedup).
/// Quit accelerator follows each platform's convention (user goal
/// 2026-11-04): ⌘Q on macOS, Alt+F4 on Windows/Linux. Both paths funnel into
/// the ExitRequested guard in lib.rs, so unsaved edits still hit the
/// confirm-quit flow before anything closes.
#[cfg(target_os = "macos")]
const QUIT_ACCELERATOR: &str = "Cmd+Q";
#[cfg(not(target_os = "macos"))]
const QUIT_ACCELERATOR: &str = "Alt+F4";

pub fn build_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    // App submenu (macOS shows it as the application menu).
    let about = MenuItemBuilder::with_id("mivark-about", "关于 Mivark").build(app)?;
    let settings = MenuItemBuilder::with_id("mivark-settings", "设置…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let quit = MenuItemBuilder::with_id("mivark-quit", "退出 Mivark")
        .accelerator(QUIT_ACCELERATOR)
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "Mivark")
        .item(&about)
        .item(&settings)
        .separator()
        .item(&quit)
        .build()?;

    let open = MenuItemBuilder::with_id("mivark-open", "打开文件…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let open_folder = MenuItemBuilder::with_id("mivark-open-folder", "打开文件夹…")
        // Alt-based: "Ctrl+CmdOrCtrl+O" degenerates to Ctrl+O on Windows and
        // collides with 打开文件 (N7).
        .accelerator("Alt+CmdOrCtrl+O")
        .build(app)?;
    let new_doc = MenuItemBuilder::with_id("mivark-new", "新建文件")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let new_window = MenuItemBuilder::with_id("mivark-new-window", "新窗口")
        .accelerator("Shift+CmdOrCtrl+N")
        .build(app)?;
    let close_tab = MenuItemBuilder::with_id("mivark-close-tab", "关闭标签")
        .accelerator("CmdOrCtrl+W")
        .build(app)?;
    let close_folder = MenuItemBuilder::with_id("mivark-close-folder", "关闭文件夹").build(app)?;
    let save = MenuItemBuilder::with_id("mivark-save", "保存")
        .accelerator("CmdOrCtrl+S")
        .build(app)?;
    let save_as = MenuItemBuilder::with_id("mivark-save-as", "另存为…")
        .accelerator("Shift+CmdOrCtrl+S")
        .build(app)?;
    let save_all = MenuItemBuilder::with_id("mivark-save-all", "全部保存")
        .accelerator("Alt+CmdOrCtrl+S")
        .build(app)?;

    let theme_light = MenuItemBuilder::with_id("mivark-theme-light", "浅色模式").build(app)?;
    let theme_dark = MenuItemBuilder::with_id("mivark-theme-dark", "深色模式").build(app)?;
    let theme_system = MenuItemBuilder::with_id("mivark-theme-system", "跟随系统").build(app)?;

    let file = SubmenuBuilder::new(app, "文件")
        .item(&open)
        .item(&open_folder)
        .item(&new_doc)
        .item(&new_window)
        .separator()
        .item(&save)
        .item(&save_as)
        .item(&save_all)
        .separator()
        .item(&close_tab)
        .item(&close_folder)
        .build()?;

    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("复制")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;

    let view = SubmenuBuilder::new(app, "显示")
        .fullscreen_with_text("切换全屏")
        .minimize_with_text("最小化")
        .separator()
        .item(&theme_light)
        .item(&theme_dark)
        .item(&theme_system)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&file)
        .item(&edit)
        .item(&view)
        .build()?;

    // Without this call the default Tauri menu stays active — the exact bug
    // reported by the user (File menu with only "Close Window").
    app.set_menu(menu)?;

    app.on_menu_event(move |app, event| {
        let action = event.id().as_ref();
        let payload = match action {
            "mivark-open" => Some("open"),
            "mivark-open-folder" => Some("open-folder"),
            "mivark-new" => Some("new"),
            "mivark-new-window" => Some("new-window"),
            "mivark-save" => Some("save"),
            "mivark-save-as" => Some("save-as"),
            "mivark-save-all" => Some("save-all"),
            "mivark-close-tab" => Some("close-tab"),
            "mivark-close-folder" => Some("close-folder"),
            "mivark-theme-light" => Some("theme-light"),
            "mivark-theme-dark" => Some("theme-dark"),
            "mivark-theme-system" => Some("theme-system"),
            "mivark-about" => Some("about"),
            "mivark-settings" => Some("settings"),
            "mivark-quit" => Some("quit"),
            _ => None,
        };
        if let Some(action) = payload {
            if action == "quit" {
                // ExitRequested (lib.rs) intercepts: every window confirms no
                // unsaved changes first; the exit only goes through once all
                // of them called confirm_close.
                app.exit(0);
                return;
            }
            if action == "new-window" {
                // New windows are created natively so they work even when the
                // originating webview is busy.
                let _ = crate::commands::create_window(app);
                return;
            }
            // Route to the focused window; fall back to the main window.
            let target = app
                .webview_windows()
                .into_iter()
                .find(|(_, w)| w.is_focused().unwrap_or(false))
                .map(|(_, w)| w)
                .or_else(|| app.get_webview_window("main"));
            if let Some(win) = target {
                let _ = win.emit_to(
                    win.label(),
                    "mivark://menu",
                    serde_json::json!({ "action": action }),
                );
            }
        }
    });

    Ok(())
}
