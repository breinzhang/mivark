mod asset_file;
mod assets;
mod commands;
mod error;
mod files;
mod fonts;
mod menu;
mod paths;
mod types;
mod watch;
mod workspace;

use std::path::PathBuf;

use tauri::{Emitter, Manager, RunEvent, State, UriSchemeContext, http};

use commands::AppState;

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

/// Collect CLI file arguments; ignore anything that is not an existing
/// supported document file. Never executes shell content.
fn collect_cli_paths() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for arg in std::env::args().skip(1) {
        if arg.starts_with('-') {
            if arg == "--version" || arg == "-V" {
                println!("Mivark {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            continue;
        }
        let p = PathBuf::from(&arg);
        if p.is_file() && files::kind_for_extension(&p).is_some() {
            out.push(p);
        }
    }
    out
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Second launch: forward file args to the running window.
            let state: State<AppState> = app.state();
            let paths: Vec<PathBuf> = argv
                .iter()
                .skip(1)
                .filter(|a| !a.starts_with('-'))
                .map(PathBuf::from)
                .filter(|p| p.is_file() && files::kind_for_extension(p).is_some())
                .collect();
            commands::dispatch_open_paths(app, &state, paths);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .manage(commands::AppState::new())
        .register_uri_scheme_protocol("mdasset", asset_protocol)
        // Unsaved-changes guard (R03): intercept close requests; windows the
        // user has confirmed (frontend `confirm_close`) close immediately.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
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
            menu::sync_recent_menu,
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
            commands::resolve_relative_target,
            commands::bind_document_root,
            commands::register_asset,
            commands::release_document_assets,
            commands::open_external_url,
            commands::open_external_file,
            commands::take_pending_open_paths,
            commands::confirm_close,
            commands::pick_folder,
            commands::list_directory,
            workspace::workspace_file_action,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            if let Err(e) = menu::build_app_menu(&handle) {
                eprintln!("menu build failed: {e}");
            }
            let state: State<AppState> = app.state();
            match watch::WatchService::new(handle.clone()) {
                Ok(svc) => {
                    let _ = state.watch.set(std::sync::Arc::new(svc));
                }
                Err(e) => eprintln!("watcher unavailable: {e}"),
            }
            let paths = collect_cli_paths();
            if !paths.is_empty() {
                commands::dispatch_open_paths(&handle, &state, paths);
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
                    let paths: Vec<PathBuf> = urls
                        .iter()
                        .filter_map(|u| u.to_file_path().ok())
                        .filter(|p| p.is_file() && files::kind_for_extension(p).is_some())
                        .collect();
                    commands::dispatch_open_paths(app, &state, paths);
                }
                RunEvent::ExitRequested { api, .. } => {
                    // App-level quit (Cmd+Q): hold the exit until every window
                    // has confirmed it has no unsaved changes (R03). Windows
                    // drive their own confirmation via `mivark://close-requested`
                    // and then call `confirm_close`, which closes them; when
                    // the last one closes, this fires again with no windows
                    // left and the exit goes through.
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
                    }
                }
                _ => {}
            }
        });
}
