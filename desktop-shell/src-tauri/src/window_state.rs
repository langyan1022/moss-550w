use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Monitor, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

const MIN_WIDTH: u32 = 960;
const MIN_HEIGHT: u32 = 640;
const DEFAULT_WIDTH: u32 = 1440;
const DEFAULT_HEIGHT: u32 = 900;
const WRITE_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct SavedWindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    pub always_on_top: bool,
}

impl Default for SavedWindowState {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
            always_on_top: false,
        }
    }
}

struct StoreInner {
    saved: SavedWindowState,
    last_write: Option<Instant>,
}

pub struct WindowStateStore {
    path: PathBuf,
    inner: Mutex<StoreInner>,
    has_saved_geometry: bool,
}

impl WindowStateStore {
    pub fn new(path: PathBuf) -> Self {
        let loaded = fs::read(&path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<SavedWindowState>(&raw).ok());
        Self {
            path,
            inner: Mutex::new(StoreInner {
                saved: loaded.unwrap_or_default(),
                last_write: None,
            }),
            has_saved_geometry: loaded.is_some(),
        }
    }

    pub fn pinned(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .saved
            .always_on_top
    }

    pub fn restore<R: Runtime>(&self, window: &WebviewWindow<R>) -> Result<(), String> {
        let saved = self.inner.lock().unwrap_or_else(|e| e.into_inner()).saved;
        if self.has_saved_geometry {
            let monitors = window.available_monitors().map_err(|e| e.to_string())?;
            let target = monitors
                .iter()
                .find(|monitor| contains(monitor, saved.x, saved.y));
            if let Some(monitor) = target {
                apply_clamped(
                    window,
                    monitor,
                    saved.width,
                    saved.height,
                    Some((saved.x, saved.y)),
                )?;
                if saved.maximized {
                    window.maximize().map_err(|e| e.to_string())?;
                }
            } else {
                restore_centered(window, &monitors)?;
            }
        }
        window
            .set_always_on_top(saved.always_on_top)
            .map_err(|e| e.to_string())
    }

    pub fn capture<R: Runtime>(&self, window: &WebviewWindow<R>, pinned: bool, force: bool) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.saved.always_on_top = pinned;
        inner.saved.maximized = window.is_maximized().unwrap_or(inner.saved.maximized);
        if !inner.saved.maximized && !window.is_fullscreen().unwrap_or(false) {
            if let Ok(position) = window.outer_position() {
                inner.saved.x = position.x;
                inner.saved.y = position.y;
            }
            if let Ok(size) = window.inner_size() {
                inner.saved.width = size.width.max(MIN_WIDTH);
                inner.saved.height = size.height.max(MIN_HEIGHT);
            }
        }
        self.write_locked(&mut inner, force);
    }

    pub fn flush(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        self.write_locked(&mut inner, true);
    }

    fn write_locked(&self, inner: &mut StoreInner, force: bool) {
        if !force
            && inner
                .last_write
                .is_some_and(|at| at.elapsed() < WRITE_INTERVAL)
        {
            return;
        }
        let Some(parent) = self.path.parent() else {
            return;
        };
        if fs::create_dir_all(parent).is_err() {
            return;
        }
        let temp = self.path.with_extension("json.tmp");
        if let Ok(payload) = serde_json::to_vec_pretty(&inner.saved) {
            if fs::write(&temp, payload).is_ok() && fs::rename(&temp, &self.path).is_ok() {
                inner.last_write = Some(Instant::now());
            }
        }
    }
}

fn contains(monitor: &Monitor, x: i32, y: i32) -> bool {
    let right = i64::from(monitor.position().x) + i64::from(monitor.size().width);
    let bottom = i64::from(monitor.position().y) + i64::from(monitor.size().height);
    i64::from(x) >= i64::from(monitor.position().x)
        && i64::from(x) < right
        && i64::from(y) >= i64::from(monitor.position().y)
        && i64::from(y) < bottom
}

fn apply_clamped<R: Runtime>(
    window: &WebviewWindow<R>,
    monitor: &Monitor,
    width: u32,
    height: u32,
    position: Option<(i32, i32)>,
) -> Result<(), String> {
    let area = monitor.work_area();
    let width = width.max(MIN_WIDTH).min(area.size.width);
    let height = height.max(MIN_HEIGHT).min(area.size.height);
    let max_x = i64::from(area.position.x) + i64::from(area.size.width - width);
    let max_y = i64::from(area.position.y) + i64::from(area.size.height - height);
    let (wanted_x, wanted_y) = position.unwrap_or((
        (i64::from(area.position.x) + i64::from(area.size.width - width) / 2) as i32,
        (i64::from(area.position.y) + i64::from(area.size.height - height) / 2) as i32,
    ));
    let x = i64::from(wanted_x).clamp(i64::from(area.position.x), max_x) as i32;
    let y = i64::from(wanted_y).clamp(i64::from(area.position.y), max_y) as i32;
    window
        .set_size(PhysicalSize::new(width, height))
        .map_err(|e| e.to_string())?;
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

fn restore_centered<R: Runtime>(
    window: &WebviewWindow<R>,
    monitors: &[Monitor],
) -> Result<(), String> {
    let primary = window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| monitors.first().cloned());
    if let Some(primary) = primary {
        apply_clamped(window, &primary, DEFAULT_WIDTH, DEFAULT_HEIGHT, None)
    } else {
        window
            .set_size(PhysicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT))
            .map_err(|e| e.to_string())?;
        window.center().map_err(|e| e.to_string())
    }
}
