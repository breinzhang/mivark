use crate::locale::Locale;
use serde::Deserialize;
use tauri::{AppHandle, Runtime};

#[derive(Deserialize)]
pub struct RecentEntry {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    path: String,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    directory: bool,
}

#[cfg(target_os = "macos")]
mod native_menu {
    use std::{collections::HashMap, path::Path};

    use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, Submenu, SubmenuBuilder};
    use tauri::{AppHandle, Emitter, Manager, Runtime};

    use super::RecentEntry;
    use crate::locale::Locale;

    const QUIT_ACCELERATOR: &str = "Cmd+Q";
    const FILE_MENU: &str = "mivark-file-menu";
    const RECENT_FILES: &str = "mivark-recent-files";
    const RECENT_FOLDERS: &str = "mivark-recent-folders";
    const PROJECTS: &str = "mivark-projects";
    const PROJECT_ITEM: &str = "mivark-project:";
    const RECENT_FILE_ITEM: &str = "mivark-recent-file:";
    const RECENT_FOLDER_ITEM: &str = "mivark-recent-folder:";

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

    fn refresh_submenus<R: Runtime>(
        app: &AppHandle<R>,
        menu: &Menu<R>,
        locale: Locale,
        entries: &[RecentEntry],
        projects: Vec<String>,
    ) -> tauri::Result<()> {
        let file = menu.get(FILE_MENU);
        let submenu = |id| {
            file.as_ref()
                .and_then(|item| item.as_submenu())
                .and_then(|file| file.get(id))
                .and_then(|item| item.as_submenu().cloned())
        };

        for (id, directory, prefix) in [
            (RECENT_FILES, false, RECENT_FILE_ITEM),
            (RECENT_FOLDERS, true, RECENT_FOLDER_ITEM),
        ] {
            if let Some(submenu) = submenu(id) {
                let paths = entries
                    .iter()
                    .filter(|entry| entry.directory == directory && !entry.path.is_empty())
                    .take(10)
                    .map(|entry| entry.path.clone())
                    .collect();
                refresh_path_submenu(app, &submenu, paths, prefix, locale.text("noMenuHistory"))?;
            }
        }

        if let Some(submenu) = submenu(PROJECTS) {
            let paths = projects
                .into_iter()
                .filter(|path| !path.is_empty())
                .collect();
            refresh_path_submenu(
                app,
                &submenu,
                paths,
                PROJECT_ITEM,
                locale.text("noMenuProjects"),
            )?;
        }
        Ok(())
    }

    pub fn sync_app_menu(
        app: &AppHandle,
        locale: Locale,
        entries: &[RecentEntry],
        projects: Vec<String>,
    ) -> Result<(), String> {
        if locale == Locale::active()
            && let Some(menu) = app.menu()
        {
            return refresh_submenus(app, &menu, locale, entries, projects)
                .map_err(|error| error.to_string());
        }

        let update = || -> tauri::Result<()> {
            let menu = build_menu(app, locale)?;
            refresh_submenus(app, &menu, locale, entries, projects)?;
            app.set_menu(menu)?;
            locale.activate();
            Ok(())
        };
        update().map_err(|error| error.to_string())
    }

    fn build_menu<R: Runtime>(app: &AppHandle<R>, locale: Locale) -> tauri::Result<Menu<R>> {
        let t = |key| locale.text(key);
        let about = MenuItemBuilder::with_id("mivark-about", t("about")).build(app)?;
        let settings = MenuItemBuilder::with_id("mivark-settings", t("menuSettings"))
            .accelerator("CmdOrCtrl+,")
            .build(app)?;
        let quit = MenuItemBuilder::with_id("mivark-quit", t("quit"))
            .accelerator(QUIT_ACCELERATOR)
            .build(app)?;
        let app_menu = SubmenuBuilder::new(app, "Mivark")
            .item(&about)
            .item(&settings)
            .separator()
            .item(&quit)
            .build()?;

        let open = MenuItemBuilder::with_id("mivark-open", t("menuOpenFile"))
            .accelerator("CmdOrCtrl+O")
            .build(app)?;
        let quick_open = MenuItemBuilder::with_id("mivark-quick-open", t("menuQuickOpen"))
            .accelerator("CmdOrCtrl+P")
            .build(app)?;
        let open_folder = MenuItemBuilder::with_id("mivark-open-folder", t("menuOpenFolder"))
            .accelerator("Alt+CmdOrCtrl+O")
            .build(app)?;
        let new_doc = MenuItemBuilder::with_id("mivark-new", t("newFile"))
            .accelerator("CmdOrCtrl+N")
            .build(app)?;
        let new_window = MenuItemBuilder::with_id("mivark-new-window", t("newWindow"))
            .accelerator("Shift+CmdOrCtrl+N")
            .build(app)?;
        let close_tab = MenuItemBuilder::with_id("mivark-close-tab", t("menuCloseTab"))
            .accelerator("CmdOrCtrl+W")
            .build(app)?;
        let close_folder =
            MenuItemBuilder::with_id("mivark-close-folder", t("closeFolder")).build(app)?;
        let save = MenuItemBuilder::with_id("mivark-save", t("save"))
            .accelerator("CmdOrCtrl+S")
            .build(app)?;
        let save_as = MenuItemBuilder::with_id("mivark-save-as", t("saveAs"))
            .accelerator("Shift+CmdOrCtrl+S")
            .build(app)?;
        let save_all = MenuItemBuilder::with_id("mivark-save-all", t("saveAll"))
            .accelerator("Alt+CmdOrCtrl+S")
            .build(app)?;

        let welcome =
            MenuItemBuilder::with_id("mivark-open-welcome", t("openWelcome")).build(app)?;
        let sidebar = MenuItemBuilder::with_id("mivark-toggle-sidebar", t("toggleSidebar"))
            .accelerator("Shift+CmdOrCtrl+E")
            .build(app)?;
        let split_right = MenuItemBuilder::with_id("mivark-split-right", t("splitRight"))
            .accelerator("CmdOrCtrl+\\")
            .build(app)?;
        let split_down =
            MenuItemBuilder::with_id("mivark-split-down", t("splitDown")).build(app)?;
        let focus_other_pane =
            MenuItemBuilder::with_id("mivark-focus-other-pane", t("focusOtherPane")).build(app)?;
        let close_pane =
            MenuItemBuilder::with_id("mivark-close-pane", t("closeActivePane")).build(app)?;

        let recent_files = SubmenuBuilder::with_id(app, RECENT_FILES, t("recentFiles"))
            .item(&empty_menu_item(app, t("noMenuHistory"))?)
            .build()?;
        let recent_folders = SubmenuBuilder::with_id(app, RECENT_FOLDERS, t("recentFolders"))
            .item(&empty_menu_item(app, t("noMenuHistory"))?)
            .build()?;

        let projects = SubmenuBuilder::with_id(app, PROJECTS, t("projects"))
            .item(&empty_menu_item(app, t("noMenuProjects"))?)
            .build()?;

        let file = SubmenuBuilder::with_id(app, FILE_MENU, t("menuFile"))
            .item(&open)
            .item(&quick_open)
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

        let search_in_folder =
            MenuItemBuilder::with_id("mivark-search-in-folder", t("searchInFolder"))
                .accelerator("Shift+CmdOrCtrl+F")
                .build(app)?;

        let edit = SubmenuBuilder::new(app, t("edit"))
            .undo_with_text(t("undo"))
            .redo_with_text(t("redo"))
            .separator()
            .cut_with_text(t("cut"))
            .copy_with_text(t("copyStandard"))
            .paste_with_text(t("paste"))
            .select_all_with_text(t("selectAll"))
            .separator()
            .item(&search_in_folder)
            .build()?;

        let view = SubmenuBuilder::new(app, t("view"))
            .item(&welcome)
            .item(&sidebar)
            .separator()
            .item(&split_right)
            .item(&split_down)
            .item(&focus_other_pane)
            .item(&close_pane)
            .separator()
            .fullscreen_with_text(t("toggleFullscreen"))
            .minimize_with_text(t("minimize"))
            .build()?;

        MenuBuilder::new(app)
            .item(&app_menu)
            .item(&file)
            .item(&edit)
            .item(&view)
            .build()
    }

    pub fn setup_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
        app.set_menu(build_menu(app, Locale::active())?)?;
        app.on_menu_event(move |app, event| {
            let action = event.id().as_ref();
            let project = action.strip_prefix(PROJECT_ITEM);
            let recent = action
                .strip_prefix(RECENT_FILE_ITEM)
                .map(|path| (path, false))
                .or_else(|| {
                    action
                        .strip_prefix(RECENT_FOLDER_ITEM)
                        .map(|path| (path, true))
                });
            let payload = match action {
                "mivark-open" => Some("open"),
                "mivark-quick-open" => Some("quick-open"),
                "mivark-open-folder" => Some("open-folder"),
                "mivark-new" => Some("new"),
                "mivark-new-window" => Some("new-window"),
                "mivark-save" => Some("save"),
                "mivark-save-as" => Some("save-as"),
                "mivark-save-all" => Some("save-all"),
                "mivark-close-tab" => Some("close-tab"),
                "mivark-close-folder" => Some("close-folder"),
                "mivark-open-welcome" => Some("open-welcome"),
                "mivark-toggle-sidebar" => Some("toggle-sidebar"),
                "mivark-search-in-folder" => Some("search-in-folder"),
                "mivark-split-right" => Some("split-right"),
                "mivark-split-down" => Some("split-down"),
                "mivark-focus-other-pane" => Some("focus-other-pane"),
                "mivark-close-pane" => Some("close-pane"),
                "mivark-about" => Some("about"),
                "mivark-settings" => Some("settings"),
                "mivark-quit" => Some("quit"),
                _ if project.is_some() => Some("open-project"),
                _ => recent.map(|_| "open-recent"),
            };
            if let Some(action) = payload {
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
}

/// Sync application menu / active locale. On macOS, native menu bar items and
/// submenus are updated; on non-macOS platforms, the webview renders its own
/// custom menu bar, so only the backend locale is synchronized.
#[tauri::command]
pub fn sync_app_menu(
    app: AppHandle,
    locale: Locale,
    entries: Vec<RecentEntry>,
    projects: Vec<String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        native_menu::sync_app_menu(&app, locale, &entries, projects)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, entries, projects);
        locale.activate();
        Ok(())
    }
}

pub fn setup_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        native_menu::setup_app_menu(app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}
