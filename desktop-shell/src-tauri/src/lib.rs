mod backend;
mod hotkey;
mod tray;
mod window_state;

use backend::{BackendManager, BackendStatus};
use serde::Serialize;
use std::fs;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, State, WindowEvent};

pub struct QuitState(AtomicBool);
pub struct PinnedState(AtomicBool);

#[derive(Clone, Serialize)]
struct WindowChromeState {
    maximized: bool,
    fullscreen: bool,
    always_on_top: bool,
}

fn chrome_state<R: Runtime>(app: &AppHandle<R>) -> Result<WindowChromeState, String> {
    let window = app
        .get_webview_window("main")
        .ok_or("Main window not available")?;
    let pinned = app
        .try_state::<PinnedState>()
        .is_some_and(|state| state.0.load(Ordering::SeqCst));
    Ok(WindowChromeState {
        maximized: window.is_maximized().map_err(|e| e.to_string())?,
        fullscreen: window.is_fullscreen().map_err(|e| e.to_string())?,
        always_on_top: pinned,
    })
}

fn emit_window_state<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(state) = chrome_state(app) {
        let _ = app.emit("moss-window-state", state);
    }
}

fn save_main_state<R: Runtime>(app: &AppHandle<R>, force: bool) {
    if let (Some(store), Some(pinned), Some(window)) = (
        app.try_state::<window_state::WindowStateStore>(),
        app.try_state::<PinnedState>(),
        app.get_webview_window("main"),
    ) {
        store.capture(&window, pinned.0.load(Ordering::SeqCst), force);
    }
}

impl Default for QuitState {
    fn default() -> Self {
        Self(AtomicBool::new(false))
    }
}

impl QuitState {
    pub fn is_quitting(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    pub fn mark_quitting(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        if !window.is_visible().unwrap_or(false) {
            let _ = window.show();
        }
        let is_fs = window.is_fullscreen().unwrap_or(false);
        let pinned = app
            .try_state::<PinnedState>()
            .is_some_and(|state| state.0.load(Ordering::SeqCst));
        if !is_fs {
            // Windows 11 blocks SetForegroundWindow from background processes;
            // brief topmost toggle guarantees raising windowed mode on tray/hotkey.
            let _ = window.set_always_on_top(true);
            let _ = window.set_focus();
            let _ = window.set_always_on_top(pinned);
        } else {
            let _ = window.set_focus();
        }
        let _ = app.emit("moss-window-restored", true);
        emit_window_state(app);
    }
}

pub fn toggle_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let is_visible = window.is_visible().unwrap_or(false);
        let is_minimized = window.is_minimized().unwrap_or(false);
        if is_visible && !is_minimized {
            let _ = window.hide();
        } else {
            show_main_window(app);
        }
    }
}

pub fn quit_app<R: Runtime>(app: &AppHandle<R>) {
    let quit_state = app.state::<QuitState>();
    quit_state.mark_quitting();
    let backend = app.state::<BackendManager>();
    backend.shutdown_graceful();
    app.exit(0);
}

#[tauri::command]
fn moss_backend_status(backend: State<'_, BackendManager>) -> BackendStatus {
    backend.status()
}

#[tauri::command]
async fn moss_restart_backend(backend: State<'_, BackendManager>) -> Result<BackendStatus, String> {
    let manager = backend.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.restart())
        .await
        .map_err(|err| format!("Failed to join backend restart task: {err}"))
}

#[tauri::command]
fn moss_window_action<R: Runtime>(app: AppHandle<R>, action: String) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window not available".to_string())?;

    let result = match action.as_str() {
        "minimize" => window.minimize().map_err(|e| e.to_string()),
        "toggle_maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize().map_err(|e| e.to_string())
            } else {
                window.maximize().map_err(|e| e.to_string())
            }
        }
        "hide_to_tray" => window.hide().map_err(|e| e.to_string()),
        "enter_fullscreen" => window.set_fullscreen(true).map_err(|e| e.to_string()),
        "exit_fullscreen" => window.set_fullscreen(false).map_err(|e| e.to_string()),
        "toggle_fullscreen" => {
            let next = !window.is_fullscreen().unwrap_or(false);
            window.set_fullscreen(next).map_err(|e| e.to_string())
        }
        "toggle_always_on_top" => {
            let pinned = app.state::<PinnedState>();
            let next = !pinned.0.load(Ordering::SeqCst);
            window.set_always_on_top(next).map_err(|e| e.to_string())?;
            pinned.0.store(next, Ordering::SeqCst);
            Ok(())
        }
        "reload" => window.reload().map_err(|e| e.to_string()),
        "show" => {
            show_main_window(&app);
            Ok(())
        }
        "start_drag" => window.start_dragging().map_err(|e| e.to_string()),
        other => Err(format!("Unsupported window action: {other}")),
    };
    if result.is_ok()
        && matches!(
            action.as_str(),
            "toggle_maximize"
                | "toggle_fullscreen"
                | "enter_fullscreen"
                | "exit_fullscreen"
                | "toggle_always_on_top"
        )
    {
        save_main_state(&app, true);
        emit_window_state(&app);
    }
    result
}

#[tauri::command]
fn moss_window_state<R: Runtime>(app: AppHandle<R>) -> Result<WindowChromeState, String> {
    chrome_state(&app)
}

#[cfg(target_os = "windows")]
fn install_webview_permissions<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
    use windows::core::PWSTR;

    let window = app
        .get_webview_window("main")
        .ok_or("Main window not available")?;
    window
        .with_webview(move |platform| {
            let result = (|| -> windows::core::Result<()> {
                let webview = unsafe { platform.controller().CoreWebView2()? };
                let mut token = 0;
                unsafe {
                    webview.add_PermissionRequested(
                        &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                            let Some(args) = args else { return Ok(()) };
                            let mut uri = PWSTR::null();
                            args.Uri(&mut uri)?;
                            let uri = take_pwstr(uri).to_ascii_lowercase();
                            let trusted = ["http://127.0.0.1:18221", "http://localhost:18221"]
                                .iter()
                                .any(|origin| {
                                    uri == *origin || uri.starts_with(&format!("{origin}/"))
                                });
                            if !trusted {
                                return Ok(());
                            }
                            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                            args.PermissionKind(&mut kind)?;
                            if matches!(
                                kind,
                                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                                    | COREWEBVIEW2_PERMISSION_KIND_CAMERA
                                    | COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ
                            ) {
                                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                            }
                            Ok(())
                        })),
                        &mut token,
                    )?;
                }
                Ok(())
            })();
            if let Err(err) = result {
                eprintln!("[moss-desktop] WebView2 permission hook failed: {err}");
            }
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn moss_open_logs_dir(backend: State<'_, BackendManager>) -> Result<String, String> {
    let logs_dir = backend.logs_dir()?;
    fs::create_dir_all(&logs_dir).map_err(|err| {
        format!(
            "Failed to ensure logs directory {}: {err}",
            logs_dir.display()
        )
    })?;

    #[cfg(target_os = "windows")]
    let spawn_result = Command::new("explorer").arg(&logs_dir).spawn();

    #[cfg(target_os = "macos")]
    let spawn_result = Command::new("open").arg(&logs_dir).spawn();

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let spawn_result = Command::new("xdg-open").arg(&logs_dir).spawn();

    spawn_result.map_err(|err| format!("Failed to open logs directory: {err}"))?;
    Ok(logs_dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn moss_quit_app<R: Runtime>(app: AppHandle<R>) {
    quit_app(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(BackendManager::default())
        .manage(QuitState::default())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                        save_main_state(window.app_handle(), false);
                        emit_window_state(window.app_handle());
                    }
                    WindowEvent::Focused(true) => {
                        let _ = window.app_handle().emit("moss-window-restored", true);
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        save_main_state(window.app_handle(), true);
                        let quit_state = window.app_handle().state::<QuitState>();
                        if !quit_state.is_quitting() {
                            api.prevent_close();
                            let _ = window.hide();
                        }
                    }
                    _ => {}
                }
            }
        })
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let backend = app.state::<BackendManager>().inner().clone();
            backend.set_resource_dir(resource_dir);

            let state_dir = app.path().app_local_data_dir()?;
            let store = window_state::WindowStateStore::new(state_dir.join("window_state.json"));
            let pinned = store.pinned();
            let start_fullscreen = std::env::var("MOSS_START_WINDOWED").as_deref() != Ok("1");
            app.manage(PinnedState(AtomicBool::new(pinned)));
            if let Some(window) = app.get_webview_window("main") {
                if start_fullscreen {
                    let _ = window.set_always_on_top(pinned);
                    let _ = window.set_fullscreen(true);
                } else {
                    store.restore(&window).map_err(std::io::Error::other)?;
                }
                // Skip bootloader flash when backend is already listening on loopback.
                if std::net::TcpStream::connect_timeout(
                    &std::net::SocketAddr::from(([127, 0, 0, 1], 18221)),
                    std::time::Duration::from_millis(80),
                )
                .is_ok()
                {
                    if let Ok(url) = "http://127.0.0.1:18221/".parse() {
                        let _ = window.navigate(url);
                    }
                }
            }
            app.manage(store);
            emit_window_state(app.handle());

            #[cfg(target_os = "windows")]
            install_webview_permissions(app.handle()).map_err(std::io::Error::other)?;

            if let Err(err) = tray::setup_tray(app.handle()) {
                eprintln!("[moss-desktop] failed to initialize system tray: {err}");
            }

            app.manage(hotkey::HotkeyState::start(app.handle()));

            let startup_handle = app.handle().clone();
            thread::spawn(move || {
                let status = backend.ensure_started();
                let _ = startup_handle.emit("moss-backend-status", status);
            });

            show_main_window(app.handle());
            save_main_state(app.handle(), true);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            moss_backend_status,
            moss_restart_backend,
            moss_window_action,
            moss_window_state,
            moss_open_logs_dir,
            moss_quit_app,
            hotkey::get_wake_hotkey,
        ]);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(err) => {
            eprintln!("[moss-desktop] failed to build Tauri application: {err}");
            return;
        }
    };

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            #[cfg(windows)]
            if let Some(hotkey) = app_handle.try_state::<hotkey::HotkeyState>() {
                hotkey.stop();
            }
            save_main_state(app_handle, true);
            if let Some(store) = app_handle.try_state::<window_state::WindowStateStore>() {
                store.flush();
            }
            let backend = app_handle.state::<BackendManager>();
            backend.shutdown_graceful();
        }
    });
}
