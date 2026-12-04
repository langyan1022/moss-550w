use reqwest::blocking::Client;
use serde::Serialize;
use serde_json::{json, Value};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const BACKEND_HOST: &str = "127.0.0.1";
pub const BACKEND_PORT: u16 = 18221;
pub const EXPECTED_HEALTH_APP: &str = "moss-local-chat";
const HEALTH_POLL_TIMEOUT_SECS: u64 = 30;
const HEALTH_POLL_INTERVAL_MS: u64 = 250;
const SHUTDOWN_WAIT_MS: u64 = 2500;
const SHUTDOWN_POLL_MS: u64 = 100;

#[derive(Debug, Clone, Serialize)]
pub struct BackendStatus {
    pub state: String,
    pub url: String,
    pub owned: bool,
    pub pid: Option<u32>,
    pub log_path: String,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct HealthProbe {
    pub pid: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct RuntimePaths {
    pub prototype_dir: PathBuf,
    pub python_exe: PathBuf,
    pub serve_script: PathBuf,
    pub log_path: PathBuf,
}

struct BackendInner {
    state: String,
    url: String,
    owned: bool,
    pid: Option<u32>,
    log_path: String,
    detail: String,
    resource_dir: Option<PathBuf>,
    prototype_dir: Option<PathBuf>,
    child: Option<Child>,
}

#[derive(Clone)]
pub struct BackendManager {
    inner: Arc<Mutex<BackendInner>>,
    lifecycle_lock: Arc<Mutex<()>>,
    shutdown_requested: Arc<AtomicBool>,
}

impl Default for BackendManager {
    fn default() -> Self {
        Self::new(None)
    }
}

impl BackendManager {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        let url = format!("http://{BACKEND_HOST}:{BACKEND_PORT}");
        let mut log_path = String::new();
        let mut prototype_dir = None;
        if let Ok(runtime) = resolve_runtime(resource_dir.as_deref()) {
            log_path = runtime.log_path.to_string_lossy().into_owned();
            prototype_dir = Some(runtime.prototype_dir);
        }
        Self {
            inner: Arc::new(Mutex::new(BackendInner {
                state: "starting".to_string(),
                url,
                owned: false,
                pid: None,
                log_path,
                detail: "Initializing MOSS 550W native runtime...".to_string(),
                resource_dir,
                prototype_dir,
                child: None,
            })),
            lifecycle_lock: Arc::new(Mutex::new(())),
            shutdown_requested: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn set_resource_dir(&self, resource_dir: Option<PathBuf>) {
        let mut guard = self.lock_inner();
        guard.resource_dir = resource_dir;
        if guard.prototype_dir.is_none() {
            if let Ok(runtime) = resolve_runtime(guard.resource_dir.as_deref()) {
                guard.log_path = runtime.log_path.to_string_lossy().into_owned();
                guard.prototype_dir = Some(runtime.prototype_dir);
            }
        }
    }

    pub fn status(&self) -> BackendStatus {
        let guard = self.lock_inner();
        BackendStatus {
            state: guard.state.clone(),
            url: guard.url.clone(),
            owned: guard.owned,
            pid: guard.pid,
            log_path: guard.log_path.clone(),
            detail: guard.detail.clone(),
        }
    }

    pub fn logs_dir(&self) -> Result<PathBuf, String> {
        let resource_dir = {
            let guard = self.lock_inner();
            if let Some(ref proto) = guard.prototype_dir {
                return Ok(proto.join("logs"));
            }
            guard.resource_dir.clone()
        };
        let runtime = resolve_runtime(resource_dir.as_deref())?;
        Ok(runtime.prototype_dir.join("logs"))
    }

    pub fn probe_health(&self) -> Option<HealthProbe> {
        self.probe_health_with_timeout(Duration::from_secs(2))
    }

    pub fn probe_health_with_timeout(&self, timeout: Duration) -> Option<HealthProbe> {
        let client = build_loopback_client(timeout)?;
        let (base_url, prototype_dir) = {
            let guard = self.lock_inner();
            (guard.url.clone(), guard.prototype_dir.clone())
        };
        let instance_path = prototype_dir?.join("data").join("instance.json");
        let instance: Value = serde_json::from_str(&fs::read_to_string(instance_path).ok()?).ok()?;
        if instance.get("port").and_then(Value::as_u64) != Some(BACKEND_PORT.into()) {
            return None;
        }
        let token = instance.get("token").and_then(Value::as_str).filter(|t| !t.is_empty())?;
        let health_url = format!("{base_url}/api/health/diagnostics");
        let response = client.get(&health_url).header("X-MOSS-Instance-Token", token).send().ok()?;
        if response.status() != reqwest::StatusCode::OK {
            return None;
        }
        let payload: Value = response.json().ok()?;
        let app_name = payload.get("app").and_then(Value::as_str)?;
        let ready = payload.get("status").and_then(Value::as_str) == Some("ok")
            && payload.get("ok").and_then(Value::as_bool) == Some(true);
        if app_name != EXPECTED_HEALTH_APP || !ready {
            return None;
        }
        let pid = payload.get("pid").and_then(Value::as_u64)?;
        if instance.get("pid").and_then(Value::as_u64) != Some(pid) {
            return None;
        }
        Some(HealthProbe { pid: Some(u32::try_from(pid).ok()?) })
    }

    pub fn ensure_started(&self) -> BackendStatus {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.ensure_started_locked()
    }

    fn ensure_started_locked(&self) -> BackendStatus {
        if self.shutdown_requested.load(Ordering::SeqCst) {
            return self.status();
        }

        let resource_dir = {
            let mut guard = self.lock_inner();
            guard.state = "starting".to_string();
            guard.detail = "Probing local MOSS 550W backend on 127.0.0.1:18221...".to_string();
            guard.resource_dir.clone()
        };

        // 1. Reuse an already healthy MOSS backend without conflict.
        if let Some(health) = self.probe_health() {
            let mut guard = self.lock_inner();
            if guard.prototype_dir.is_none() {
                if let Ok(runtime) = resolve_runtime(resource_dir.as_deref()) {
                    guard.log_path = runtime.log_path.to_string_lossy().into_owned();
                    guard.prototype_dir = Some(runtime.prototype_dir);
                }
            }
            let already_owned = guard.owned && guard.child.is_some();
            guard.state = "ready".to_string();
            guard.owned = already_owned;
            guard.pid = health.pid.or(guard.pid);
            guard.detail = if already_owned {
                "Managed MOSS 550W backend is running.".to_string()
            } else {
                "Attached to existing local MOSS 550W backend.".to_string()
            };
            return snapshot_from_guard(&guard);
        }

        // 2. Resolve prototype directory & Python interpreter.
        let runtime = match resolve_runtime(resource_dir.as_deref()) {
            Ok(rt) => rt,
            Err(err) => {
                let mut guard = self.lock_inner();
                guard.state = "error".to_string();
                guard.owned = false;
                guard.pid = None;
                guard.detail = err;
                return snapshot_from_guard(&guard);
            }
        };

        // 3. Prepare log file prototype/logs/desktop-shell.log.
        if let Some(parent) = runtime.log_path.parent() {
            if let Err(err) = fs::create_dir_all(parent) {
                let mut guard = self.lock_inner();
                guard.state = "error".to_string();
                guard.log_path = runtime.log_path.to_string_lossy().into_owned();
                guard.detail = format!("Failed to create log directory: {err}");
                return snapshot_from_guard(&guard);
            }
        }

        let (stdout_file, stderr_file) = match open_log_handles(&runtime.log_path) {
            Ok(pair) => pair,
            Err(err) => {
                let mut guard = self.lock_inner();
                guard.state = "error".to_string();
                guard.log_path = runtime.log_path.to_string_lossy().into_owned();
                guard.detail = err;
                return snapshot_from_guard(&guard);
            }
        };

        // 4. Spawn serve.py silently (CREATE_NO_WINDOW on Windows).
        let mut cmd = Command::new(&runtime.python_exe);
        cmd.arg("-u")
            .arg(&runtime.serve_script)
            .arg("--port")
            .arg(BACKEND_PORT.to_string())
            .current_dir(&runtime.prototype_dir)
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file));

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let mut guard = self.lock_inner();
                guard.state = "error".to_string();
                guard.owned = false;
                guard.pid = None;
                guard.prototype_dir = Some(runtime.prototype_dir);
                guard.log_path = runtime.log_path.to_string_lossy().into_owned();
                guard.detail = format!(
                    "Failed to spawn Python sidecar ({}): {err}",
                    runtime.python_exe.display()
                );
                return snapshot_from_guard(&guard);
            }
        };

        let spawned_pid = child.id();
        {
            let mut guard = self.lock_inner();
            guard.state = "starting".to_string();
            guard.owned = true;
            guard.pid = Some(spawned_pid);
            guard.prototype_dir = Some(runtime.prototype_dir.clone());
            guard.log_path = runtime.log_path.to_string_lossy().into_owned();
            guard.detail = format!("Launching MOSS 550W backend (PID {spawned_pid})...");
            guard.child = Some(child);
        }

        // 5. Poll authenticated instance health up to 30 seconds.
        let deadline = Instant::now() + Duration::from_secs(HEALTH_POLL_TIMEOUT_SECS);
        while Instant::now() < deadline {
            if self.shutdown_requested.load(Ordering::SeqCst) {
                return self.status();
            }

            if let Some(health) = self.probe_health() {
                let mut guard = self.lock_inner();
                guard.state = "ready".to_string();
                guard.pid = health.pid.or(Some(spawned_pid));
                guard.detail = "MOSS 550W backend ready.".to_string();
                return snapshot_from_guard(&guard);
            }

            // Detect early process crash immediately instead of waiting 30s.
            let early_exit = {
                let mut guard = self.lock_inner();
                match guard.child.as_mut() {
                    Some(child_ref) => match child_ref.try_wait() {
                        Ok(Some(status)) => {
                            guard.child = None;
                            guard.owned = false;
                            guard.pid = None;
                            guard.state = "error".to_string();
                            guard.detail = format!(
                                "Backend process exited early ({status}). Inspect desktop-shell.log."
                            );
                            Some(snapshot_from_guard(&guard))
                        }
                        Ok(None) => None,
                        Err(err) => {
                            guard.state = "error".to_string();
                            guard.detail = format!("Failed to inspect backend process: {err}");
                            Some(snapshot_from_guard(&guard))
                        }
                    },
                    None => None,
                }
            };

            if let Some(status) = early_exit {
                return status;
            }

            thread::sleep(Duration::from_millis(HEALTH_POLL_INTERVAL_MS));
        }

        let (timed_out_child, status) = {
            let mut guard = self.lock_inner();
            let child = guard.child.take();
            guard.owned = false;
            guard.pid = None;
            guard.state = "error".to_string();
            guard.detail = format!(
                "Timed out waiting {}s for MOSS 550W instance health. Check desktop-shell.log.",
                HEALTH_POLL_TIMEOUT_SECS
            );
            (child, snapshot_from_guard(&guard))
        };

        if let Some(mut child) = timed_out_child {
            let _ = child.kill();
            let _ = child.wait();
        }

        status
    }

    pub fn restart(&self) -> BackendStatus {
        self.shutdown_graceful();
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.shutdown_requested.store(false, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(200));
        self.ensure_started_locked()
    }

    pub fn shutdown_graceful(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);

        let (was_owned, base_url, prototype_dir, mut child_opt) = {
            let mut guard = self.lock_inner();
            let owned = guard.owned;
            let url = guard.url.clone();
            let proto = guard.prototype_dir.clone();
            let child = if owned { guard.child.take() } else { None };
            if owned {
                guard.owned = false;
                guard.pid = None;
                guard.state = "stopped".to_string();
                guard.detail = "MOSS 550W backend stopped.".to_string();
            }
            (owned, url, proto, child)
        };

        if !was_owned {
            return;
        }

        // Attempt authenticated HTTP graceful shutdown first using prototype/data/instance.json.
        if let Some(proto_dir) = prototype_dir {
            let instance_path = proto_dir.join("data").join("instance.json");
            if let Some(token) = read_instance_token(&instance_path) {
                if let Some(client) = build_loopback_client(Duration::from_secs(2)) {
                    let shutdown_url = format!("{base_url}/api/shutdown");
                    let _ = client
                        .post(&shutdown_url)
                        .json(&json!({ "token": token }))
                        .send();
                }
            }
        }

        // Wait briefly for graceful exit, then force-terminate child to prevent orphans.
        if let Some(ref mut child) = child_opt {
            let deadline = Instant::now() + Duration::from_millis(SHUTDOWN_WAIT_MS);
            let mut exited = false;
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        exited = true;
                        break;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(SHUTDOWN_POLL_MS)),
                    Err(_) => break,
                }
            }
            if !exited {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, BackendInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn snapshot_from_guard(guard: &BackendInner) -> BackendStatus {
    BackendStatus {
        state: guard.state.clone(),
        url: guard.url.clone(),
        owned: guard.owned,
        pid: guard.pid,
        log_path: guard.log_path.clone(),
        detail: guard.detail.clone(),
    }
}

fn build_loopback_client(timeout: Duration) -> Option<Client> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .ok()
}

fn read_instance_token(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let token = parsed.get("token").and_then(Value::as_str)?;
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

fn open_log_handles(log_path: &Path) -> Result<(fs::File, fs::File), String> {
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .map_err(|err| format!("Failed to open backend log {}: {err}", log_path.display()))?;

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(file, "\n=== MOSS 550W Desktop Shell launch (unix={ts}) ===");
    let _ = file.flush();

    let stderr_file = file
        .try_clone()
        .map_err(|err| format!("Failed to duplicate backend log handle: {err}"))?;
    Ok((file, stderr_file))
}

pub fn resolve_runtime(resource_dir: Option<&Path>) -> Result<RuntimePaths, String> {
    let prototype_dir = find_prototype_dir(resource_dir).ok_or_else(|| {
        "Unable to locate MOSS prototype/serve.py. Set MOSS_PROTOTYPE_DIR to your prototype folder."
            .to_string()
    })?;
    let serve_script = prototype_dir.join("serve.py");
    let python_exe = find_python_executable(&prototype_dir);
    let log_path = prototype_dir.join("logs").join("desktop-shell.log");

    Ok(RuntimePaths {
        prototype_dir,
        python_exe,
        serve_script,
        log_path,
    })
}

fn is_valid_prototype_dir(dir: &Path) -> bool {
    dir.is_dir() && dir.join("serve.py").is_file()
}

fn find_prototype_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    // 1. Explicit environment variable override.
    if let Ok(raw) = env::var("MOSS_PROTOTYPE_DIR") {
        let candidate = PathBuf::from(raw.trim());
        if is_valid_prototype_dir(&candidate) {
            return Some(candidate);
        }
    }

    // 2. Bundled Tauri resource directory.
    if let Some(res) = resource_dir {
        let candidate = res.join("prototype");
        if is_valid_prototype_dir(&candidate) {
            return Some(candidate);
        }
    }

    // 3. Walk ancestors from the running executable path.
    if let Ok(exe_path) = env::current_exe() {
        if let Some(found) = search_ancestors(&exe_path, 8) {
            return Some(found);
        }
    }

    // 4. Walk ancestors from current working directory.
    if let Ok(cwd) = env::current_dir() {
        if let Some(found) = search_ancestors(&cwd, 6) {
            return Some(found);
        }
    }

    // 5. Compile-time workspace fallback for locally built & installed desktop bundles.
    if let Some(found) = search_ancestors(Path::new(env!("CARGO_MANIFEST_DIR")), 4) {
        return Some(found);
    }

    None
}

fn search_ancestors(start: &Path, max_depth: usize) -> Option<PathBuf> {
    let mut cursor = if start.is_file() {
        start.parent()
    } else {
        Some(start)
    };
    let mut depth = 0;
    while let Some(dir) = cursor {
        if depth > max_depth {
            break;
        }
        let direct = dir.join("prototype");
        if is_valid_prototype_dir(&direct) {
            return Some(direct);
        }
        let nested = dir.join("agent-lab").join("prototype");
        if is_valid_prototype_dir(&nested) {
            return Some(nested);
        }
        if is_valid_prototype_dir(dir) {
            return Some(dir.to_path_buf());
        }
        cursor = dir.parent();
        depth += 1;
    }
    None
}

fn find_python_executable(prototype_dir: &Path) -> PathBuf {
    if let Ok(raw) = env::var("MOSS_PYTHON") {
        let candidate = PathBuf::from(raw.trim());
        if candidate.is_file() {
            return candidate;
        }
    }

    #[cfg(target_os = "windows")]
    {
        let candidates = [
            prototype_dir
                .join(".venv")
                .join("Scripts")
                .join("python.exe"),
            prototype_dir
                .join("..")
                .join(".venv")
                .join("Scripts")
                .join("python.exe"),
        ];
        for path in candidates {
            if path.is_file() {
                return path;
            }
        }
        PathBuf::from("python")
    }

    #[cfg(not(target_os = "windows"))]
    {
        let candidates = [
            prototype_dir.join(".venv").join("bin").join("python"),
            prototype_dir.join(".venv").join("bin").join("python3"),
            prototype_dir
                .join("..")
                .join(".venv")
                .join("bin")
                .join("python"),
            prototype_dir
                .join("..")
                .join(".venv")
                .join("bin")
                .join("python3"),
        ];
        for path in candidates {
            if path.is_file() {
                return path;
            }
        }
        PathBuf::from("python3")
    }
}
