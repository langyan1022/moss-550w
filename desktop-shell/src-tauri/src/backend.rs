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

#[derive(Clone, PartialEq, Eq)]
pub struct HealthProbe {
    pid: u32,
    token: String,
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
    owned_instance: Option<HealthProbe>,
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
                owned_instance: None,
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
            owned: guard.owned_instance.is_some(),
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
        let instance = read_instance(&prototype_dir?)?;
        authenticate_instance(&client, &base_url, &instance).then_some(instance)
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
            if self.shutdown_requested.load(Ordering::SeqCst) {
                return snapshot_from_guard(&guard);
            }
            if guard.prototype_dir.is_none() {
                if let Ok(runtime) = resolve_runtime(resource_dir.as_deref()) {
                    guard.log_path = runtime.log_path.to_string_lossy().into_owned();
                    guard.prototype_dir = Some(runtime.prototype_dir);
                }
            }
            let already_owned = guard.owned_instance.as_ref() == Some(&health);
            let displaced_launcher = if already_owned {
                None
            } else {
                guard.owned_instance = None;
                guard.child.take()
            };
            guard.state = "ready".to_string();
            guard.pid = Some(health.pid);
            guard.detail = if already_owned {
                "Managed MOSS 550W backend is running.".to_string()
            } else {
                "Attached to existing local MOSS 550W backend.".to_string()
            };
            let status = snapshot_from_guard(&guard);
            drop(guard);
            if let Some(child) = displaced_launcher {
                terminate_launcher(child);
            }
            return status;
        }

        // 2. Resolve prototype directory & Python interpreter.
        let runtime = match resolve_runtime(resource_dir.as_deref()) {
            Ok(rt) => rt,
            Err(err) => {
                let mut guard = self.lock_inner();
                guard.state = "error".to_string();
                guard.owned_instance = None;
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
                guard.owned_instance = None;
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
            if self.shutdown_requested.load(Ordering::SeqCst) {
                let status = snapshot_from_guard(&guard);
                drop(guard);
                terminate_launcher(child);
                return status;
            }
            guard.state = "starting".to_string();
            guard.owned_instance = None;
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
                if self.shutdown_requested.load(Ordering::SeqCst) {
                    return snapshot_from_guard(&guard);
                }
                let owned = guard
                    .child
                    .as_mut()
                    .is_some_and(|launcher| owns_live_instance(launcher, health.pid));
                guard.state = "ready".to_string();
                guard.pid = Some(health.pid);
                let losing_launcher = if owned {
                    guard.owned_instance = Some(health);
                    guard.detail = "MOSS 550W backend ready.".to_string();
                    None
                } else {
                    guard.detail = "Attached to existing local MOSS 550W backend.".to_string();
                    guard.child.take()
                };
                let status = snapshot_from_guard(&guard);
                drop(guard);
                if let Some(child) = losing_launcher {
                    terminate_launcher(child);
                }
                return status;
            }

            // Detect early process crash immediately instead of waiting 30s.
            let early_exit = {
                let mut guard = self.lock_inner();
                match guard.child.as_mut() {
                    Some(child_ref) => match child_ref.try_wait() {
                        Ok(Some(status)) => {
                            guard.child = None;
                            guard.owned_instance = None;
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
            guard.owned_instance = None;
            guard.pid = None;
            guard.state = "error".to_string();
            guard.detail = format!(
                "Timed out waiting {}s for MOSS 550W instance health. Check desktop-shell.log.",
                HEALTH_POLL_TIMEOUT_SECS
            );
            (child, snapshot_from_guard(&guard))
        };

        if let Some(child) = timed_out_child {
            terminate_launcher(child);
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

        let (owned_instance, base_url, prototype_dir, mut child_opt) = {
            let mut guard = self.lock_inner();
            let url = guard.url.clone();
            let proto = guard.prototype_dir.clone();
            let owned_instance = guard.owned_instance.take();
            let child = guard.child.take();
            if owned_instance.is_some() || child.is_some() {
                guard.pid = None;
                guard.state = "stopped".to_string();
                guard.detail = "MOSS 550W backend stopped.".to_string();
            }
            (owned_instance, url, proto, child)
        };

        // The current instance file may belong to a replacement started independently.
        if let (Some(instance), Some(proto_dir)) = (owned_instance, prototype_dir) {
            if read_instance(&proto_dir).as_ref() == Some(&instance) {
                if let Some(client) = build_loopback_client(Duration::from_secs(2)) {
                    if authenticate_instance(&client, &base_url, &instance) {
                        let shutdown_url = format!("{base_url}/api/shutdown");
                        let _ = client
                            .post(&shutdown_url)
                            .json(&json!({ "token": instance.token }))
                            .send();
                    }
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
        owned: guard.owned_instance.is_some(),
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

fn read_instance(prototype_dir: &Path) -> Option<HealthProbe> {
    let raw = fs::read_to_string(prototype_dir.join("data").join("instance.json")).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    if parsed.get("port").and_then(Value::as_u64) != Some(BACKEND_PORT.into()) {
        return None;
    }
    let pid = u32::try_from(parsed.get("pid")?.as_u64()?).ok()?;
    let token = parsed.get("token")?.as_str()?;
    (pid != 0 && !token.is_empty()).then(|| HealthProbe { pid, token: token.to_owned() })
}

fn authenticate_instance(client: &Client, base_url: &str, instance: &HealthProbe) -> bool {
    let Ok(response) = client
        .get(format!("{base_url}/api/health/diagnostics"))
        .header("X-MOSS-Instance-Token", &instance.token)
        .send()
    else {
        return false;
    };
    if response.status() != reqwest::StatusCode::OK {
        return false;
    }
    let Ok(payload) = response.json::<Value>() else {
        return false;
    };
    payload.get("app").and_then(Value::as_str) == Some(EXPECTED_HEALTH_APP)
        && payload.get("status").and_then(Value::as_str) == Some("ok")
        && payload.get("ok").and_then(Value::as_bool) == Some(true)
        && payload.get("pid").and_then(Value::as_u64) == Some(instance.pid.into())
}

fn owns_live_instance(launcher: &mut Child, pid: u32) -> bool {
    let launcher_pid = launcher.id();
    matches!(launcher.try_wait(), Ok(None))
        && (pid == launcher_pid || process_parent(pid) == Some(launcher_pid))
        && matches!(launcher.try_wait(), Ok(None))
}

#[cfg(not(target_os = "windows"))]
fn process_parent(_: u32) -> Option<u32> {
    None
}

#[cfg(target_os = "windows")]
fn process_parent(pid: u32) -> Option<u32> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};

    // Match the Windows Tool Help ABI so the check also works for the venv launcher process.
    #[repr(C)]
    struct ProcessEntry {
        size: u32,
        _usage: u32,
        pid: u32,
        _heap_id: usize,
        _module_id: u32,
        _threads: u32,
        parent_pid: u32,
        _priority: i32,
        _flags: u32,
        _exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> HANDLE;
        fn Process32FirstW(snapshot: HANDLE, entry: *mut ProcessEntry) -> i32;
        fn Process32NextW(snapshot: HANDLE, entry: *mut ProcessEntry) -> i32;
    }

    const TH32CS_SNAPPROCESS: u32 = 2;
    // The snapshot owns its handle. The zeroed entry contains only integer fields.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot.is_invalid() {
            return None;
        }
        let mut entry: ProcessEntry = std::mem::zeroed();
        entry.size = std::mem::size_of::<ProcessEntry>() as u32;
        let mut available = Process32FirstW(snapshot, &mut entry);
        while available != 0 && entry.pid != pid {
            available = Process32NextW(snapshot, &mut entry);
        }
        let _ = CloseHandle(snapshot);
        (available != 0).then_some(entry.parent_pid)
    }
}

fn terminate_launcher(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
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
