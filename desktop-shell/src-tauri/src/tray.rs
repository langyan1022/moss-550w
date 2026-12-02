use crate::backend::BackendManager;
use crate::{moss_window_action, quit_app, show_main_window, toggle_main_window};
use std::thread;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const TRAY_EVENT_NAME: &str = "moss-tray-action";

pub fn setup_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let show_hide_item = MenuItem::with_id(
        app,
        "show_hide",
        "Show / Hide MOSS 550W",
        true,
        None::<&str>,
    )?;
    let sep_top = PredefinedMenuItem::separator(app)?;
    let zen_item = MenuItem::with_id(app, "zen", "Toggle Zen Mode", true, None::<&str>)?;
    let brain_item = MenuItem::with_id(app, "brain", "Open Brain Deck", true, None::<&str>)?;
    let pinned_item = MenuItem::with_id(
        app,
        "always_on_top",
        "Toggle Always On Top",
        true,
        None::<&str>,
    )?;
    let reload_item = MenuItem::with_id(app, "reload", "Reload Console", true, None::<&str>)?;
    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let restart_item = MenuItem::with_id(
        app,
        "restart_backend",
        "Restart Backend",
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit MOSS 550W", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_hide_item,
            &sep_top,
            &zen_item,
            &brain_item,
            &pinned_item,
            &reload_item,
            &sep_bottom,
            &restart_item,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id("moss-550w-tray")
        .menu(&menu)
        .tooltip("MOSS 550W")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show_hide" => toggle_main_window(app),
            "zen" => {
                show_main_window(app);
                let _ = app.emit(TRAY_EVENT_NAME, "zen");
            }
            "brain" => {
                show_main_window(app);
                let _ = app.emit(TRAY_EVENT_NAME, "brain");
            }
            "always_on_top" => {
                show_main_window(app);
                let _ = moss_window_action(app.clone(), "toggle_always_on_top".to_string());
            }
            "reload" => {
                show_main_window(app);
                let _ = moss_window_action(app.clone(), "reload".to_string());
            }
            "restart_backend" => {
                let backend = app.state::<BackendManager>().inner().clone();
                let handle = app.clone();
                thread::spawn(move || {
                    let status = backend.restart();
                    let _ = handle.emit("moss-backend-status", status);
                });
            }
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}
