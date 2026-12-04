use crate::backend::BackendManager;
use crate::{moss_window_action, quit_app, show_main_window, toggle_main_window};
use std::thread;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const TRAY_EVENT_NAME: &str = "moss-tray-action";

struct TrayLabels {
    show_hide: &'static str,
    fullscreen: &'static str,
    zen: &'static str,
    brain: &'static str,
    always_on_top: &'static str,
    reload: &'static str,
    restart_backend: &'static str,
    quit: &'static str,
    tooltip: &'static str,
}

const LABELS_ZH: TrayLabels = TrayLabels {
    show_hide: "显示 / 隐藏 MOSS 550W",
    fullscreen: "切换全屏 / 窗口",
    zen: "切换沉浸模式",
    brain: "打开大脑控制台",
    always_on_top: "切换窗口置顶",
    reload: "刷新控制台",
    restart_backend: "重启后端服务",
    quit: "退出 MOSS 550W",
    tooltip: "MOSS 550W 控制台",
};

const LABELS_EN: TrayLabels = TrayLabels {
    show_hide: "Show / Hide MOSS 550W",
    fullscreen: "Toggle Fullscreen",
    zen: "Toggle Zen Mode",
    brain: "Open Brain Deck",
    always_on_top: "Toggle Always On Top",
    reload: "Reload Console",
    restart_backend: "Restart Backend",
    quit: "Quit MOSS 550W",
    tooltip: "MOSS 550W",
};

fn tray_labels() -> &'static TrayLabels {
    if let Ok(override_lang) = std::env::var("MOSS_TRAY_LANG") {
        let lower = override_lang.trim().to_ascii_lowercase();
        if lower.starts_with("en") {
            return &LABELS_EN;
        }
        if lower.starts_with("zh") {
            return &LABELS_ZH;
        }
    }
    if os_prefers_english() {
        &LABELS_EN
    } else {
        &LABELS_ZH
    }
}

#[cfg(target_os = "windows")]
fn os_prefers_english() -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    // Primary language ID (low 10 bits): 0x09 = English, 0x04 = Chinese (default).
    let primary = unsafe { GetUserDefaultUILanguage() } & 0x03ff;
    primary == 0x09
}

#[cfg(not(target_os = "windows"))]
fn os_prefers_english() -> bool {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            let lower = val.trim().to_ascii_lowercase();
            if lower.starts_with("zh") {
                return false;
            }
            if lower.starts_with("en") {
                return true;
            }
        }
    }
    false
}

pub fn setup_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let labels = tray_labels();
    let show_hide_item = MenuItem::with_id(
        app,
        "show_hide",
        labels.show_hide,
        true,
        None::<&str>,
    )?;
    let sep_top = PredefinedMenuItem::separator(app)?;
    let fullscreen_item = MenuItem::with_id(
        app,
        "fullscreen",
        labels.fullscreen,
        true,
        None::<&str>,
    )?;
    let zen_item = MenuItem::with_id(app, "zen", labels.zen, true, None::<&str>)?;
    let brain_item = MenuItem::with_id(app, "brain", labels.brain, true, None::<&str>)?;
    let pinned_item = MenuItem::with_id(
        app,
        "always_on_top",
        labels.always_on_top,
        true,
        None::<&str>,
    )?;
    let reload_item = MenuItem::with_id(app, "reload", labels.reload, true, None::<&str>)?;
    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let restart_item = MenuItem::with_id(
        app,
        "restart_backend",
        labels.restart_backend,
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "quit", labels.quit, true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_hide_item,
            &sep_top,
            &fullscreen_item,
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
        .tooltip(labels.tooltip)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show_hide" => toggle_main_window(app),
            "fullscreen" => {
                show_main_window(app);
                let _ = moss_window_action(app.clone(), "toggle_fullscreen".to_string());
            }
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
