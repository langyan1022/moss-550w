mod backend;
mod tray;

use backend::{BackendManager, BackendStatus};
use std::fs;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, State, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

pub struct QuitState(AtomicBool);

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
        let _ = window.unminimize();
        let _ = window.show();
        // Windows 11 blocks SetForegroundWindow from background processes;
        // brief topmost toggle guarantees raising the window on double-click / tray / hotkey.
        let _ = window.set_always_on_top(true);
        let _ = window.set_focus();
        let _ = window.set_always_on_top(false);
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

    match action.as_str() {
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
        "show" => {
            show_main_window(&app);
            Ok(())
        }
        "start_drag" => window.start_dragging().map_err(|e| e.to_string()),
        other => Err(format!("Unsupported window action: {other}")),
    }
}

#[tauri::command]
fn moss_open_logs_dir(backend: State<'_, BackendManager>) -> Result<String, String> {
    let logs_dir = backend.logs_dir()?;
    fs::create_dir_all(&logs_dir)
        .map_err(|err| format!("Failed to ensure logs directory {}: {err}", logs_dir.display()))?;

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
            if let WindowEvent::CloseRequested { api, .. } = event {
                let quit_state = window.app_handle().state::<QuitState>();
                if !quit_state.is_quitting() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let backend = app.state::<BackendManager>().inner().clone();
            backend.set_resource_dir(resource_dir);

            if let Err(err) = tray::setup_tray(app.handle()) {
                eprintln!("[moss-desktop] failed to initialize system tray: {err}");
            }

            let shortcut = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyM);
            let shortcut_plugin = tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app_handle, received, event| {
                    if event.state() == ShortcutState::Pressed && received == &shortcut {
                        toggle_main_window(app_handle);
                    }
                })
                .build();
            if let Err(err) = app.handle().plugin(shortcut_plugin) {
                eprintln!("[moss-desktop] failed to register global shortcut plugin: {err}");
            } else if let Err(err) = app.global_shortcut().register(shortcut) {
                eprintln!("[moss-desktop] failed to bind Alt+Shift+M shortcut: {err}");
            }

            let startup_handle = app.handle().clone();
            thread::spawn(move || {
                let status = backend.ensure_started();
                let _ = startup_handle.emit("moss-backend-status", status);
            });

            show_main_window(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            moss_backend_status,
            moss_restart_backend,
            moss_window_action,
            moss_open_logs_dir,
            moss_quit_app,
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
            let backend = app_handle.state::<BackendManager>();
            backend.shutdown_graceful();
        }
    });
}
