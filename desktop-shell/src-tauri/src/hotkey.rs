use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, Runtime, State};

const DEFAULT_HOTKEY: &str = "Alt+Shift+M";
const MOD_ALT: u32 = 0x0001;
const MOD_CONTROL: u32 = 0x0002;
const MOD_SHIFT: u32 = 0x0004;
const MOD_WIN: u32 = 0x0008;
const VK_SPACE: u32 = 0x20;
const VK_F1: u32 = 0x70;
const VK_F12: u32 = 0x7B;

#[derive(Clone, Serialize)]
pub struct HotkeyStatus {
    hotkey: String,
    registered: bool,
    error: Option<String>,
}

pub struct HotkeyState {
    status: Arc<Mutex<HotkeyStatus>>,
    #[cfg(windows)]
    worker: Mutex<Option<win32::Worker>>,
}

impl HotkeyState {
    pub fn start<R: Runtime>(app: &AppHandle<R>) -> Self {
        let configured = std::env::var_os("MOSS_WAKE_HOTKEY");
        let spec = configured
            .as_deref()
            .map_or(Some(DEFAULT_HOTKEY), |value| value.to_str());
        let mut state = Self {
            status: Arc::new(Mutex::new(HotkeyStatus {
                hotkey: spec.unwrap_or_default().trim().to_owned(),
                registered: false,
                error: None,
            })),
            #[cfg(windows)]
            worker: Mutex::new(None),
        };
        let result = spec
            .ok_or("MOSS_WAKE_HOTKEY must contain valid Unicode")
            .and_then(parse_hotkey)
            .map_err(str::to_owned)
            .and_then(|(modifiers, key)| state.register(app, modifiers, key));
        if let Err(error) = result {
            eprintln!("[moss-desktop] wake hotkey unavailable: {error}");
            set_status(&state.status, false, Some(error));
        }
        state
    }

    fn register<R: Runtime>(
        &mut self,
        app: &AppHandle<R>,
        modifiers: u32,
        key: u32,
    ) -> Result<(), String> {
        #[cfg(windows)]
        {
            let app = app.clone();
            let worker = win32::Worker::start(modifiers, key, self.status.clone(), move || {
                dispatch_wake(&app);
            })?;
            *self.worker.get_mut().expect("wake hotkey worker poisoned") = Some(worker);
        }
        #[cfg(not(windows))]
        {
            register_shortcut_plugin(app, modifiers, key)?;
            set_status(&self.status, true, None);
        }
        Ok(())
    }

    #[cfg(windows)]
    pub fn stop(&self) {
        let worker = self
            .worker
            .lock()
            .expect("wake hotkey worker poisoned")
            .take();
        drop(worker);
    }
}

#[tauri::command]
pub fn get_wake_hotkey(state: State<'_, HotkeyState>) -> HotkeyStatus {
    state
        .status
        .lock()
        .expect("wake hotkey status poisoned")
        .clone()
}

fn set_status(status: &Mutex<HotkeyStatus>, registered: bool, error: Option<String>) {
    let mut status = status.lock().expect("wake hotkey status poisoned");
    status.registered = registered;
    status.error = error;
}

fn parse_hotkey(spec: &str) -> Result<(u32, u32), &'static str> {
    let mut parts = spec.rsplit('+');
    let key = parts.next().unwrap_or_default().trim().to_ascii_uppercase();
    let key = match key.as_bytes() {
        [letter @ b'A'..=b'Z'] => u32::from(*letter),
        b"SPACE" => VK_SPACE,
        [b'F', digit @ b'1'..=b'9'] => VK_F1 + u32::from(*digit - b'1'),
        [b'F', b'1', digit @ b'0'..=b'2'] => VK_F12 - u32::from(b'2' - *digit),
        _ => return Err("Wake hotkey key must be A-Z, Space, or F1-F12"),
    };
    let mut modifiers = 0;
    for part in parts {
        let modifier = match part.trim().to_ascii_uppercase().as_str() {
            "ALT" => MOD_ALT,
            "CTRL" | "CONTROL" => MOD_CONTROL,
            "SHIFT" => MOD_SHIFT,
            "WIN" | "SUPER" => MOD_WIN,
            _ => return Err("Wake hotkey modifiers must be Alt, Ctrl, Shift, or Win"),
        };
        if modifiers & modifier != 0 {
            return Err("Wake hotkey modifiers must be unique");
        }
        modifiers |= modifier;
    }
    Ok((modifiers, key))
}

fn dispatch_wake<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if handle.state::<crate::QuitState>().is_quitting() {
            return;
        }
        if let Some(window) = handle.get_webview_window("main") {
            if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
                let _ = window.hide();
            } else {
                crate::show_main_window(&handle);
            }
        }
    });
}

#[cfg(not(windows))]
fn register_shortcut_plugin<R: Runtime>(
    app: &AppHandle<R>,
    modifiers: u32,
    key: u32,
) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{Builder, ShortcutState};

    let mut parts = Vec::new();
    for (bit, name) in [
        (MOD_ALT, "Alt"),
        (MOD_CONTROL, "Ctrl"),
        (MOD_SHIFT, "Shift"),
        (MOD_WIN, "Super"),
    ] {
        if modifiers & bit != 0 {
            parts.push(name);
        }
    }
    let key = match key {
        VK_SPACE => String::from("Space"),
        VK_F1..=VK_F12 => format!("F{}", key - VK_F1 + 1),
        _ => char::from(key as u8).to_string(),
    };
    parts.push(&key);
    let shortcut = parts.join("+");
    let plugin = Builder::new()
        .with_shortcut(shortcut.as_str())
        .map_err(|error| error.to_string())?
        .with_handler(|app, _, event| {
            if event.state() == ShortcutState::Pressed {
                dispatch_wake(app);
            }
        })
        .build();
    app.plugin(plugin).map_err(|error| error.to_string())
}

#[cfg(windows)]
mod win32 {
    use super::{set_status, HotkeyStatus};
    use std::ffi::c_void;
    use std::io;
    use std::mem::MaybeUninit;
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::thread::{self, JoinHandle};

    const HOTKEY_ID: i32 = 1;
    const MOD_NOREPEAT: u32 = 0x4000;
    const WM_QUIT: u32 = 0x0012;
    const WM_HOTKEY: u32 = 0x0312;
    const WM_USER: u32 = 0x0400;
    const PM_NOREMOVE: u32 = 0;
    const ERROR_NOT_ENOUGH_QUOTA: i32 = 1816;

    #[repr(C)]
    struct Message {
        hwnd: *mut c_void,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        point: [i32; 2],
        private: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterHotKey(hwnd: *mut c_void, id: i32, modifiers: u32, key: u32) -> i32;
        fn UnregisterHotKey(hwnd: *mut c_void, id: i32) -> i32;
        fn PeekMessageW(
            msg: *mut Message,
            hwnd: *mut c_void,
            min: u32,
            max: u32,
            remove: u32,
        ) -> i32;
        fn GetMessageW(msg: *mut Message, hwnd: *mut c_void, min: u32, max: u32) -> i32;
        fn PostThreadMessageW(thread_id: u32, msg: u32, wparam: usize, lparam: isize) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    pub(super) struct Worker {
        thread_id: u32,
        thread: Option<JoinHandle<()>>,
        stopping: Arc<AtomicBool>,
    }

    impl Worker {
        pub(super) fn start(
            modifiers: u32,
            key: u32,
            status: Arc<Mutex<HotkeyStatus>>,
            wake: impl Fn() + Send + 'static,
        ) -> Result<Self, String> {
            let (ready, started) = mpsc::channel();
            let stopping = Arc::new(AtomicBool::new(false));
            let stop_requested = stopping.clone();
            let thread = thread::Builder::new()
                .name("moss-wake-hotkey".to_owned())
                .spawn(move || {
                    let mut msg = MaybeUninit::<Message>::zeroed();
                    // Create the thread's queue before publishing its ID for WM_QUIT.
                    unsafe {
                        PeekMessageW(msg.as_mut_ptr(), null_mut(), WM_USER, WM_USER, PM_NOREMOVE)
                    };
                    if unsafe {
                        RegisterHotKey(null_mut(), HOTKEY_ID, modifiers | MOD_NOREPEAT, key)
                    } == 0
                    {
                        let _ = ready.send(Err(format!(
                            "RegisterHotKey: {}",
                            io::Error::last_os_error()
                        )));
                        return;
                    }
                    set_status(&status, true, None);
                    let mut error = None;
                    if ready.send(Ok(unsafe { GetCurrentThreadId() })).is_ok() {
                        loop {
                            let result = unsafe { GetMessageW(msg.as_mut_ptr(), null_mut(), 0, 0) };
                            if result <= 0 {
                                if result < 0 {
                                    error = Some(format!(
                                        "GetMessageW: {}",
                                        io::Error::last_os_error()
                                    ));
                                }
                                break;
                            }
                            if stop_requested.load(Ordering::Acquire) {
                                break;
                            }
                            let event = unsafe { msg.assume_init_ref() };
                            if event.message == WM_HOTKEY && event.wparam == HOTKEY_ID as usize {
                                wake();
                            }
                        }
                    }
                    if unsafe { UnregisterHotKey(null_mut(), HOTKEY_ID) } == 0 && error.is_none() {
                        error = Some(format!("UnregisterHotKey: {}", io::Error::last_os_error()));
                    }
                    set_status(&status, false, error);
                })
                .map_err(|error| format!("Could not start wake hotkey thread: {error}"))?;
            let registration = started
                .recv()
                .unwrap_or_else(|_| Err("Wake hotkey thread stopped during setup".to_owned()));
            match registration {
                Ok(thread_id) => Ok(Self {
                    thread_id,
                    thread: Some(thread),
                    stopping,
                }),
                Err(error) => {
                    let _ = thread.join();
                    Err(error)
                }
            }
        }
    }

    impl Drop for Worker {
        fn drop(&mut self) {
            if let Some(thread) = self.thread.take() {
                self.stopping.store(true, Ordering::Release);
                if !thread.is_finished()
                    && unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) } == 0
                {
                    let error = io::Error::last_os_error();
                    // A full queue already has a message to wake the worker and observe stopping.
                    if error.raw_os_error() != Some(ERROR_NOT_ENOUGH_QUOTA) && !thread.is_finished()
                    {
                        eprintln!("[moss-desktop] PostThreadMessageW: {error}");
                        return;
                    }
                }
                let _ = thread.join();
            }
        }
    }
}
