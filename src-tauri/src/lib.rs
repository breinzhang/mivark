mod asset_file;
mod assets;
mod commands;
mod error;
mod files;
mod folder_search;
mod fonts;
mod image_import;
mod install_channel;
mod locale;
mod menu;
mod paths;
mod printing;
mod quick_open;
mod session;
mod sync;
mod types;
mod update_config;
mod update_download;
mod updater;
mod watch;
mod workspace;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tauri::{
    DragDropEvent, Emitter, Manager, RunEvent, State, UriSchemeContext, WindowEvent, http,
};

use commands::AppState;
use types::OpenSource;

/// Read-only asset protocol (04-INTERFACES §5). URL shapes:
///   macOS/WebKit:  mdasset://localhost/<documentId>/<assetId>
///   Windows/WV2:   http://mdasset.localhost/<documentId>/<assetId>
/// Both arrive as path segments; the actual file is resolved strictly through
/// the in-memory registry — the request can never name a path directly.
fn asset_protocol(
    ctx: UriSchemeContext<'_, tauri::Wry>,
    request: http::Request<Vec<u8>>,
) -> http::Response<std::borrow::Cow<'static, [u8]>> {
    let resp = |status: u16, mime: &'static str, body: &'static [u8]| {
        http::Response::builder()
            .status(status)
            .header("Content-Type", mime)
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .body(std::borrow::Cow::Borrowed(body))
            .unwrap()
    };

    if request.method() != http::Method::GET {
        return resp(405, "text/plain", b"method not allowed");
    }
    let segments: Vec<&str> = request
        .uri()
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let [document_id, asset_id] = segments.as_slice() else {
        return resp(404, "text/plain", b"not found");
    };

    let app = ctx.app_handle();
    let state: State<AppState> = app.state();
    let Some(entry) = state.assets.lookup(document_id, asset_id) else {
        return resp(404, "text/plain", b"not found");
    };
    // Serve-time re-verification (N6): regular file, size cap and content
    // type are re-checked against the CURRENT file, so a replaced/grown/
    // re-typed file cannot ride the old registration.
    match assets::AssetRegistry::verified_bytes(&entry) {
        Some(bytes) => http::Response::builder()
            .status(200)
            .header("Content-Type", entry.mime)
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .body(std::borrow::Cow::Owned(bytes))
            .unwrap(),
        None => resp(404, "text/plain", b"not found"),
    }
}

fn cli_paths(args: impl IntoIterator<Item = OsString>, cwd: &Path) -> Vec<PathBuf> {
    let mut positional_only = false;
    args.into_iter()
        .filter_map(|arg| {
            if !positional_only && arg == "--" {
                positional_only = true;
                return None;
            }
            if !positional_only && arg.as_encoded_bytes().starts_with(b"-") {
                return None;
            }
            Some(if arg.is_empty() {
                PathBuf::new()
            } else {
                cwd.join(arg)
            })
        })
        .collect()
}

fn collect_cli_paths() -> Vec<PathBuf> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args
        .iter()
        .take_while(|arg| *arg != "--")
        .any(|arg| arg == "--version" || arg == "-V")
    {
        println!("Mivark {}", env!("CARGO_PKG_VERSION"));
        std::process::exit(0);
    }
    let cwd = std::env::current_dir().unwrap_or_default();
    cli_paths(args, &cwd)
}

fn dispatch_cli_paths(app: &tauri::AppHandle, state: &AppState, paths: Vec<PathBuf>) {
    commands::dispatch_launch_items(
        app,
        state,
        paths
            .iter()
            .map(|path| commands::prepare_open_path(&state.paths, path)),
    );
}

/// Set once the exit has started waiting for pending uploads.
static FLUSHING_EXIT: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // Second launch: forward paths with the invoking process’s cwd.
            let state: State<AppState> = app.state();
            let paths = cli_paths(
                argv.into_iter().skip(1).map(OsString::from),
                Path::new(&cwd),
            );
            if paths.is_empty() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            } else {
                dispatch_cli_paths(app, &state, paths);
            }
        }))
        .manage(commands::AppState::new())
        .manage(updater::UpdaterManager::new())
        .register_uri_scheme_protocol("mdasset", asset_protocol)
        // Unsaved-changes guard (R03): intercept close requests; windows the
        // user has confirmed (frontend `confirm_close`) close immediately.
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                let state: State<AppState> = window.state();
                commands::queue_open_items(
                    window.app_handle(),
                    &state,
                    window.label(),
                    OpenSource::Drop,
                    paths
                        .iter()
                        .map(|path| commands::prepare_open_path(&state.paths, path)),
                );
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window
                    .state::<updater::UpdaterManager>()
                    .window_closing(window.label())
                {
                    api.prevent_close();
                    window
                        .state::<AppState>()
                        .close_confirmed
                        .lock()
                        .expect("close confirmed poisoned")
                        .remove(window.label());
                    return;
                }
                let state: State<AppState> = window.state();
                let label = window.label().to_string();
                let confirmed = state
                    .close_confirmed
                    .lock()
                    .expect("close confirmed poisoned")
                    .contains(&label);
                if !confirmed {
                    api.prevent_close();
                    let _ = window.emit_to(
                        window.label(),
                        "mivark://close-requested",
                        serde_json::json!({ "label": label }),
                    );
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            fonts::list_system_fonts,
            menu::sync_app_menu,
            commands::path_is_directory,
            commands::open_folder_window,
            commands::take_pending_folder,
            commands::authorize_paths,
            commands::pick_open_files,
            commands::pick_save_destination,
            commands::open_document,
            commands::read_file_page,
            commands::read_pdf,
            commands::reveal_path,
            commands::save_text_document,
            commands::save_text_document_as,
            commands::stat_document,
            commands::sync_document_watches,
            commands::resolve_relative_target,
            commands::bind_document_root,
            commands::pick_markdown_image,
            commands::pick_markdown_file,
            commands::import_markdown_image,
            commands::register_asset,
            commands::release_document_assets,
            commands::open_external_url,
            commands::open_external_file,
            commands::take_pending_open_paths,
            commands::confirm_close,
            commands::window_menu_action,
            commands::start_window_drag,
            session::save_unsaved_session,
            session::load_unsaved_session,
            session::forget_unsaved_tab,
            printing::print_markdown,
            commands::pick_folder,
            commands::list_directory,
            quick_open::begin_quick_open,
            quick_open::scan_quick_open,
            quick_open::cancel_quick_open,
            folder_search::begin_folder_search,
            folder_search::scan_folder_search,
            folder_search::cancel_folder_search,
            folder_search::replace_folder_search,
            workspace::workspace_file_action,
            sync::commands::sync_get_config,
            sync::commands::sync_save_source,
            sync::commands::sync_delete_source,
            sync::commands::sync_set_default_source,
            sync::commands::sync_test_source,
            sync::commands::sync_set_project,
            sync::commands::sync_project_opened,
            sync::commands::sync_run,
            sync::commands::sync_cancel,
            sync::commands::sync_confirm,
            sync::commands::sync_pending_confirms,
            sync::commands::sync_status,
            sync::commands::sync_read_rules,
            sync::commands::sync_save_rules,
            sync::commands::sync_preview,
            sync::commands::sync_reveal_backups,
            updater::get_update_state,
            updater::initialize_update_config,
            updater::get_update_config,
            updater::set_update_config,
            updater::check_for_update,
            updater::confirm_update_window,
            updater::install_update,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            app.state::<updater::UpdaterManager>().setup(&handle);
            commands::build_app_window(&handle, "main", None)?;
            #[cfg(target_os = "macos")]
            commands::install_macos_titlebar_monitor(&handle);
            if let Err(e) = menu::setup_app_menu(&handle) {
                eprintln!("menu build failed: {e}");
            }
            let state: State<AppState> = app.state();
            match watch::WatchService::new(handle.clone()) {
                Ok(svc) => {
                    let _ = state.watch.set(std::sync::Arc::new(svc));
                }
                Err(e) => eprintln!("watcher unavailable: {e}"),
            }
            match sync::SyncService::new(handle.clone(), state.workspace_files.clone()) {
                Ok(sync) => {
                    let sync = std::sync::Arc::new(sync);
                    let _ = state.sync.set(sync.clone());
                    sync.start();
                }
                Err(error) => eprintln!("sync unavailable: {}", error.message),
            }
            let paths = collect_cli_paths();
            if !paths.is_empty() {
                dispatch_cli_paths(&handle, &state, paths);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
                RunEvent::Opened { urls } => {
                    // macOS Dock / open-with events arrive as file:// URLs.
                    let state: State<AppState> = app.state();
                    let items = urls.iter().map(|url| match url.to_file_path() {
                        Ok(path) => commands::prepare_open_path(&state.paths, &path),
                        Err(()) => types::OpenItem::Error {
                            path: url.to_string(),
                            error: error::FileError::new(
                                error::FileErrorCode::InvalidPath,
                                "系统打开项不是本地文件路径",
                                false,
                            ),
                        },
                    });
                    commands::dispatch_launch_items(app, &state, items);
                }
                RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Destroyed,
                    ..
                } => {
                    app.state::<updater::UpdaterManager>()
                        .window_destroyed(&label);
                    let state: State<AppState> = app.state();
                    state.remove_pending_for_window(&label);
                    if let Some(watcher) = state.watcher() {
                        watcher.remove_window(&label);
                    }
                }
                RunEvent::WindowEvent {
                    event: tauri::WindowEvent::Focused(true),
                    ..
                } => {
                    let state: State<AppState> = app.state();
                    if let Some(sync) = state.sync() {
                        sync.on_focus();
                    }
                }
                RunEvent::ExitRequested { api, code, .. } => {
                    if FLUSHING_EXIT.load(std::sync::atomic::Ordering::Acquire) == 1 {
                        api.prevent_exit();
                        return;
                    }
                    let updater = app.state::<updater::UpdaterManager>();
                    if updater.installing() && code == Some(tauri::RESTART_EXIT_CODE) {
                        return;
                    }
                    if updater.window_closing("application") {
                        api.prevent_exit();
                        return;
                    }
                    // App-level quit (Cmd+Q): let each window persist Hot Exit
                    // via `mivark://close-requested` and close with
                    // `confirm_close`. The final exit can then go through.
                    let state: State<AppState> = app.state();
                    let confirmed = state
                        .close_confirmed
                        .lock()
                        .expect("close confirmed poisoned");
                    let all_confirmed = app
                        .webview_windows()
                        .iter()
                        .all(|(label, _)| confirmed.contains(label));
                    if !all_confirmed {
                        api.prevent_exit();
                        for (_, win) in app.webview_windows() {
                            let _ = win.emit_to(
                                win.label(),
                                "mivark://close-requested",
                                serde_json::json!({ "label": win.label() }),
                            );
                        }
                        return;
                    }
                    // Every window agreed to close. A change that was saved
                    // shortly before is still waiting for its debounce, so
                    // the uploads get one bounded chance to finish.
                    let Some(sync) = state.sync() else {
                        return;
                    };
                    if !sync.pending_uploads()
                        || !FLUSHING_EXIT
                            .compare_exchange(
                                0,
                                1,
                                std::sync::atomic::Ordering::AcqRel,
                                std::sync::atomic::Ordering::Acquire,
                            )
                            .is_ok()
                    {
                        return;
                    }
                    api.prevent_exit();
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        sync.flush(sync::params::EXIT_FLUSH_TIMEOUT).await;
                        FLUSHING_EXIT.store(2, std::sync::atomic::Ordering::Release);
                        app.exit(0);
                    });
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_keeps_missing_and_dash_prefixed_positional_paths_for_validation() {
        let cwd = Path::new("test-workspace");
        let args = [
            "first.md",
            "-psn_0_1234",
            "missing.md",
            "--",
            "-last.md",
            "",
        ];
        assert_eq!(
            cli_paths(args.map(OsString::from), cwd),
            [
                cwd.join("first.md"),
                cwd.join("missing.md"),
                cwd.join("-last.md"),
                PathBuf::new(),
            ]
        );
    }
}
