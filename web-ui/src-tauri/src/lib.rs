//! Rikkahub desktop shell: application setup and public IPC commands.
//! Window/menu, notifications, and owned backend lifecycle each have a single module.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

mod config;
mod desktop;
#[cfg(target_os = "macos")]
mod environment;
#[cfg(target_os = "macos")]
mod fonts;
mod linux_desktop;
mod notifications;
mod sidecar;
mod startup;
#[cfg(target_os = "macos")]
mod updates;

use config::{
    ensure_writable_directory, load_user_config, lock_config_write, resolve_data_dir,
    save_user_config,
};
use desktop::minimize_to_tray_enabled;

static STARTUP_EXE_PATH: OnceLock<PathBuf> = OnceLock::new();

fn startup_exe_path() -> PathBuf {
    STARTUP_EXE_PATH
        .get_or_init(|| {
            std::env::current_exe()
                .map(linux_desktop::sanitize_executable_path)
                .unwrap_or_else(|_| PathBuf::from("rikkahub"))
        })
        .clone()
}

/// Platform environment setup run before GTK / Tauri initialization.
pub fn prepare_platform_environment() {
    let _ = startup_exe_path();
    #[cfg(target_os = "linux")]
    linux_desktop::configure_environment();
}

#[tauri::command]
fn get_data_dir(app: AppHandle) -> Result<String, String> {
    Ok(resolve_data_dir(&app)?.to_string_lossy().into_owned())
}

#[tauri::command]
fn set_data_dir(app: AppHandle, path: String) -> Result<(), String> {
    let trimmed = path.trim().to_string();
    let _guard = lock_config_write();
    let mut cfg = load_user_config(&app)?;
    cfg.data_dir = if trimmed.is_empty() {
        None
    } else {
        ensure_writable_directory(Path::new(&trimmed))?;
        Some(trimmed)
    };
    save_user_config(&app, &cfg)
}

#[tauri::command]
fn get_minimize_to_tray(app: AppHandle) -> Result<bool, String> {
    minimize_to_tray_enabled(&app)
}

#[tauri::command]
fn set_minimize_to_tray(app: AppHandle, enabled: bool) -> Result<(), String> {
    let _guard = lock_config_write();
    let mut cfg = load_user_config(&app)?;
    cfg.minimize_to_tray = Some(enabled);
    save_user_config(&app, &cfg)
}

#[tauri::command]
fn is_tray_available() -> bool {
    desktop::is_tray_available()
}

/// 统一无损重启命令（跨平台修改端口/数据目录后「立即重启」与 Linux 原地更新后重启共用）：
///   1. 销毁提醒浮窗并优雅停掉 sidecar，确保 SQLite WAL / state.json 刷盘并释放实例锁与端口；
///   2. 显式调用 `tauri_plugin_single_instance::destroy(&app)` 同步释放单实例锁，避免新实例撞锁自退；
///   3. 使用启动期固化的干净路径 `startup_exe_path()` 拉起新进程并退出当前进程。
#[tauri::command]
fn restart_app(app: AppHandle) -> Result<(), String> {
    notifications::destroy_notification_window(&app);
    if let Err(error) = sidecar::stop_for_restart(&app) {
        startup::log(&format!("Restart sidecar shutdown warning: {error}"));
    }
    tauri_plugin_single_instance::destroy(&app);

    let exe = startup_exe_path();
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    std::process::Command::new(&exe)
        .args(&args)
        .spawn()
        .map_err(|e| format!("Failed to relaunch {}: {e}", exe.display()))?;
    std::process::exit(0);
}

/// Launches an installer .exe as a detached process so our shell exiting doesn't take it
/// down. Used by the in-app update flow: backend downloads to the data directory's cache,
/// frontend calls this to launch it, then the user is prompted to close Rikkahub so the
/// NSIS installer's "close target app" check doesn't block.
#[tauri::command]
#[cfg(windows)]
fn launch_installer(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Installer path is empty".to_string());
    }
    let installer_path = PathBuf::from(trimmed);
    if !installer_path.exists() {
        return Err(format!("Installer not found: {}", installer_path.display()));
    }
    let ext_ok = installer_path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !ext_ok {
        return Err(format!(
            "Refusing to launch non-exe: {}",
            installer_path.display()
        ));
    }
    spawn_installer(&installer_path)
        .map(|_| ())
        .map_err(|e| format!("Failed to launch installer: {e}"))
}

#[cfg(windows)]
fn spawn_installer(installer: &Path) -> std::io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    std::process::Command::new(installer)
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| {
            std::process::Command::new(installer)
                .creation_flags(0)
                .spawn()
        })
}

#[cfg(not(windows))]
#[tauri::command]
fn launch_installer(path: String) -> Result<(), String> {
    let _ = path;
    Err("Windows installers can only be launched on Windows".into())
}

#[tauri::command]
async fn open_update_dmg(app: AppHandle, path: String, version: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let data_dir = resolve_data_dir(&app)?;
        tauri::async_runtime::spawn_blocking(move || {
            updates::open_downloaded_dmg(&data_dir, Path::new(&path), &version)
        })
        .await
        .map_err(|error| format!("Failed to verify update package: {error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, path, version);
        Err("DMG updates can only be opened on macOS".into())
    }
}

/// Headless platform helper, deliberately before Tauri/instance/data initialization.
#[cfg(target_os = "macos")]
pub fn print_system_fonts() -> Result<(), String> {
    let names = fonts::families()?;
    serde_json::to_writer(std::io::stdout().lock(), &names).map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = startup_exe_path();

    let mut builder = tauri::Builder::default();

    #[cfg(target_os = "linux")]
    let register_single_instance = linux_desktop::has_session_dbus();
    #[cfg(not(target_os = "linux"))]
    let register_single_instance = true;

    if register_single_instance {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            startup::log("Second launch received; restoring existing window");
            desktop::show_main_window(app);
        }));
    } else {
        startup::log("D-Bus session bus unavailable; skipping single-instance plugin");
    }

    builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[notifications::WINDOW_LABEL])
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::VISIBLE
                        & !tauri_plugin_window_state::StateFlags::DECORATIONS,
                )
                .build(),
        )
        .manage(sidecar::SidecarState::default())
        .manage(notifications::NotificationWindowState::default())
        .invoke_handler(tauri::generate_handler![
            get_data_dir,
            set_data_dir,
            launch_installer,
            open_update_dmg,
            get_minimize_to_tray,
            set_minimize_to_tray,
            is_tray_available,
            restart_app,
            notifications::sync_notification_context,
            notifications::dismiss_task_notification,
            notifications::notification_window_ready,
            notifications::present_notification_window,
            notifications::activate_task_notification,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            if let Err(error) = startup::initialize_log(&handle)
                .and_then(|_| desktop::initialize(&handle))
                .and_then(|_| load_user_config(&handle).map(|_| ()))
            {
                startup::show_error(&handle, "Rikkahub 启动失败", &error, true);
                return Ok(());
            }
            config::consume_installer_data_dir_handoff(&handle);
            match startup::desktop_dev_url() {
                Ok(Some(url)) => {
                    if let Err(error) =
                        resolve_data_dir(&handle).and_then(|dir| ensure_writable_directory(&dir))
                    {
                        startup::show_error(&handle, "Rikkahub 启动失败", &error, true);
                        return Ok(());
                    }
                    sidecar::set_ui_origin(&handle, url.origin().ascii_serialization());
                    startup::log(&format!(
                        "Development backend owned by launcher; WebView: {url}"
                    ));
                    if let Some(window) = handle.get_webview_window("main") {
                        if let Err(error) = window.navigate(url) {
                            startup::show_error(
                                &handle,
                                "Rikkahub 启动失败",
                                &error.to_string(),
                                true,
                            );
                            return Ok(());
                        }
                    }
                    desktop::show_main_window(&handle);
                    let _ = handle.emit("sidecar://ready", true);
                }
                Ok(None) => {
                    desktop::show_main_window(&handle);
                    if let Err(error) = sidecar::start(&handle) {
                        startup::show_error(&handle, "Rikkahub 启动失败", &error, true);
                    }
                }
                Err(error) => startup::show_error(&handle, "Rikkahub 启动失败", &error, true),
            }
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(sidecar::on_run_event);
}
