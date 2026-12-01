use std::{collections::HashMap, path::Path};

use serde::Deserialize;
use tauri::menu::{MenuBuilder, MenuItemBuilder, Submenu, SubmenuBuilder};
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

const FILE_MENU: &str = "mivark-file-menu";
const RECENT_FILES: &str = "mivark-recent-files";
const RECENT_FOLDERS: &str = "mivark-recent-folders";
const PROJECTS: &str = "mivark-projects";
const PROJECT_ITEM: &str = "mivark-project:";
const RECENT_FILE_ITEM: &str = "mivark-recent-file:";
const RECENT_FOLDER_ITEM: &str = "mivark-recent-folder:";

#[derive(Deserialize)]
pub struct RecentEntry {
    path: String,
    directory: bool,
}

fn empty_menu_item<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
) -> tauri::Result<tauri::menu::MenuItem<R>> {
    MenuItemBuilder::new(label).enabled(false).build(app)
}

fn path_label(path: &str) -> &str {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(path)
}

fn refresh_path_submenu<R: Runtime>(
    app: &AppHandle<R>,
    submenu: &Submenu<R>,
    paths: Vec<String>,
    prefix: &str,
    empty_label: &str,
) -> tauri::Result<()> {
    let mut name_counts = HashMap::new();
    for path in &paths {
        *name_counts.entry(path_label(path)).or_insert(0) += 1;
    }
    let mut items = Vec::new();
    for path in &paths {
        let name = path_label(path);
        let label = if name_counts[name] > 1 {
            path.as_str()
        } else {
            name
        };
        let label = label.replace('&', "&&").replace(['\r', '\n', '\t'], " ");
        items.push(MenuItemBuilder::with_id(format!("{prefix}{path}"), label).build(app)?);
    }
    if items.is_empty() {
        items.push(empty_menu_item(app, empty_label)?);
    }
    for item in submenu.items()? {
        submenu.remove(&item)?;
    }
    for item in items {
        submenu.append(&item)?;
    }
    Ok(())
}

fn file_submenu(app: &AppHandle, id: &str) -> Result<Submenu<tauri::Wry>, String> {
    app.menu()
        .and_then(|menu| menu.get(FILE_MENU))
        .and_then(|file| file.as_submenu().and_then(|submenu| submenu.get(id)))
        .and_then(|item| item.as_submenu().cloned())
        .ok_or_else(|| format!("文件子菜单不可用：{id}"))
}

#[tauri::command]
pub fn sync_recent_menu(app: AppHandle, entries: Vec<RecentEntry>) -> Result<(), String> {
    for (id, directory, prefix) in [
        (RECENT_FILES, false, RECENT_FILE_ITEM),
        (RECENT_FOLDERS, true, RECENT_FOLDER_ITEM),
    ] {
        let submenu = file_submenu(&app, id)?;
        let paths = entries
            .iter()
            .filter(|entry| entry.directory == directory && !entry.path.is_empty())
            .take(10)
            .map(|entry| entry.path.clone())
            .collect();
        refresh_path_submenu(&app, &submenu, paths, prefix, "无记录")
            .map_err(|error| error.to_string())?;
    }

    Ok(())
}

#[tauri::command]
pub fn sync_projects_menu(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    let submenu = file_submenu(&app, PROJECTS)?;
    let paths = paths.into_iter().filter(|path| !path.is_empty()).collect();
    refresh_path_submenu(&app, &submenu, paths, PROJECT_ITEM, "暂无项目")
        .map_err(|error| error.to_string())
}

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
    let welcome = MenuItemBuilder::with_id("mivark-open-welcome", "打开起始页").build(app)?;
    let sidebar = MenuItemBuilder::with_id("mivark-toggle-sidebar", "显示或隐藏侧边栏")
        .accelerator("Shift+CmdOrCtrl+E")
        .build(app)?;

    let recent_files = SubmenuBuilder::with_id(app, RECENT_FILES, "最近打开的文件")
        .item(&empty_menu_item(app, "无记录")?)
        .build()?;
    let recent_folders = SubmenuBuilder::with_id(app, RECENT_FOLDERS, "最近打开的文件夹")
        .item(&empty_menu_item(app, "无记录")?)
        .build()?;

    let projects = SubmenuBuilder::with_id(app, PROJECTS, "项目")
        .item(&empty_menu_item(app, "暂无项目")?)
        .build()?;

    let file = SubmenuBuilder::with_id(app, FILE_MENU, "文件")
        .item(&open)
        .item(&open_folder)
        .item(&recent_files)
        .item(&recent_folders)
        .item(&projects)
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
        .item(&welcome)
        .item(&sidebar)
        .separator()
        .fullscreen_with_text("切换全屏")
        .minimize_with_text("最小化")
        .separator()
        .item(&theme_light)
        .item(&theme_dark)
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
        let project = action.strip_prefix(PROJECT_ITEM);
        let recent = action.strip_prefix(RECENT_FILE_ITEM).map(|path| (path, false))
            .or_else(|| action.strip_prefix(RECENT_FOLDER_ITEM).map(|path| (path, true)));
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
            "mivark-open-welcome" => Some("open-welcome"),
            "mivark-toggle-sidebar" => Some("toggle-sidebar"),
            "mivark-about" => Some("about"),
            "mivark-settings" => Some("settings"),
            "mivark-quit" => Some("quit"),
            _ if project.is_some() => Some("open-project"),
            _ => recent.map(|_| "open-recent"),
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
                let payload = if let Some((path, directory)) = recent {
                    serde_json::json!({ "action": action, "recent": { "path": path, "directory": directory } })
                } else if let Some(path) = project {
                    serde_json::json!({ "action": action, "project": path })
                } else {
                    serde_json::json!({ "action": action })
                };
                let _ = win.emit_to(win.label(), "mivark://menu", payload);
            }
        }
    });

    Ok(())
}
