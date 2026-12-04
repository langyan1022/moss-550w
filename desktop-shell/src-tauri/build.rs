fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "moss_backend_status",
            "moss_restart_backend",
            "moss_window_action",
            "moss_window_state",
            "moss_open_logs_dir",
            "moss_quit_app",
            "get_wake_hotkey",
        ]),
    ))
    .expect("failed to run tauri-build");
}
