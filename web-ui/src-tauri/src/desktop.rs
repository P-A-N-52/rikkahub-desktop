use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, WindowEvent,
};
#[cfg(target_os = "macos")]
use tauri::{
    menu::{PredefinedMenuItem, Submenu},
    Emitter,
};

use crate::{config::load_user_config, notifications, startup};

static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);

static APP_ICON_512_PNG: &[u8] = include_bytes!("../icons/icon.png");
static TRAY_TEMPLATE_PNG: &[u8] = include_bytes!("../icons/tray-template.png");

fn is_chinese() -> bool {
    sys_locale::get_locale().is_some_and(|locale| locale.starts_with("zh"))
}

pub(crate) fn is_tray_available() -> bool {
    TRAY_AVAILABLE.load(Ordering::Relaxed)
}

pub(crate) fn minimize_to_tray_enabled(app: &AppHandle) -> Result<bool, String> {
    Ok(load_user_config(app)?.minimize_to_tray.unwrap_or(true))
}

/// Hide the main window to the system tray while explicitly synchronizing the
/// inner WebView2 controller's visibility (`ICoreWebView2Controller::SetIsVisible(FALSE)`).
/// `WebviewWindow::hide()` only hides the outer Win32 HWND; syncing `Webview::hide()`
/// transitions `document.visibilityState` to `"hidden"`, pauses internal animations,
/// and releases background DirectComposition resources across overnight standby.
fn hide_main_window_to_tray(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    #[cfg(windows)]
    {
        let webview: &tauri::Webview = window.as_ref();
        let _ = webview.hide();
    }
    window.hide()
}

pub(crate) fn show_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if let Err(error) = app.show() {
        startup::log(&format!("Failed to unhide application: {error}"));
    }
    if let Some(window) = app.get_webview_window("main") {
        let result = window.unminimize().and_then(|_| window.show());
        #[cfg(windows)]
        {
            let webview: &tauri::Webview = window.as_ref();
            let _ = webview.show();
        }
        let result = result.and_then(|_| window.set_focus());
        #[cfg(windows)]
        {
            let webview: &tauri::Webview = window.as_ref();
            let _ = webview.set_focus();
        }
        if let Err(error) = result {
            startup::log(&format!("Failed to restore main window: {error}"));
        }
        #[cfg(target_os = "linux")]
        crate::linux_desktop::nudge_window(&window);
    }
}

pub(crate) fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    match event {
        WindowEvent::Focused(true) => {
            if window.label() == "main" {
                notifications::dismiss_viewed_notifications_if_main_focused(window.app_handle());
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            let app = window.app_handle();
            if window.label() == notifications::WINDOW_LABEL {
                api.prevent_close();
                notifications::hide_notification_window(app);
                return;
            }
            if window.label() != "main" {
                return;
            }
            // Keep the window alive until the shared shutdown has finished, or hide it.
            api.prevent_close();
            match minimize_to_tray_enabled(app) {
                Ok(true) => {
                    // On Linux without AppIndicator there is no Dock/menu bar to recover a hidden
                    // window, so degrade cleanly to exiting. macOS always has the Dock and menu bar.
                    #[cfg(target_os = "linux")]
                    if !is_tray_available() {
                        app.exit(0);
                        return;
                    }
                    if let Some(main_window) = app.get_webview_window("main") {
                        if let Err(error) = hide_main_window_to_tray(&main_window) {
                            startup::log(&format!("Failed to hide main window: {error}"));
                        } else {
                            startup::log("Main window hidden; backend remains active");
                        }
                    } else if let Err(error) = window.hide() {
                        startup::log(&format!("Failed to hide main window: {error}"));
                    }
                }
                Ok(false) => app.exit(0),
                Err(error) => startup::show_error(app, "Rikkahub 配置错误", &error, false),
            }
        }
        _ => {}
    }
}

#[cfg(target_os = "macos")]
fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    let zh = is_chinese();
    let text = |chinese, english| if zh { chinese } else { english };
    let app_menu = Submenu::with_items(
        app,
        "Rikkahub",
        true,
        &[
            &PredefinedMenuItem::about(app, Some(text("关于 Rikkahub", "About Rikkahub")), None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "app_settings",
                text("设置…", "Settings…"),
                true,
                // The configurable web shortcut owns this key, including disabled/recording states.
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some(text("服务", "Services")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some(text("隐藏 Rikkahub", "Hide Rikkahub")))?,
            &PredefinedMenuItem::hide_others(app, Some(text("隐藏其他", "Hide Others")))?,
            &PredefinedMenuItem::show_all(app, Some(text("显示全部", "Show All")))?,
            &PredefinedMenuItem::separator(app)?,
            // Explicit app.exit enters ExitRequested before plugin teardown. The native
            // predefined Quit action can terminate the Cocoa loop directly.
            &MenuItem::with_id(
                app,
                "app_quit",
                text("退出 Rikkahub", "Quit Rikkahub"),
                true,
                Some("CmdOrCtrl+Q"),
            )?,
        ],
    )?;
    let file_menu = Submenu::with_items(
        app,
        text("文件", "File"),
        true,
        &[&MenuItem::with_id(
            app,
            "window_close",
            text("关闭窗口", "Close Window"),
            true,
            Some("CmdOrCtrl+W"),
        )?],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        text("编辑", "Edit"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(text("撤销", "Undo")))?,
            &PredefinedMenuItem::redo(app, Some(text("重做", "Redo")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(text("剪切", "Cut")))?,
            &PredefinedMenuItem::copy(app, Some(text("复制", "Copy")))?,
            &PredefinedMenuItem::paste(app, Some(text("粘贴", "Paste")))?,
            &PredefinedMenuItem::select_all(app, Some(text("全选", "Select All")))?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        text("窗口", "Window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(text("最小化", "Minimize")))?,
            &PredefinedMenuItem::maximize(app, Some(text("缩放", "Zoom")))?,
            &PredefinedMenuItem::fullscreen(app, Some(text("切换全屏", "Toggle Full Screen")))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(
                app,
                "window_show",
                text("显示主窗口", "Show Main Window"),
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::bring_all_to_front(
                app,
                Some(text("全部置于顶层", "Bring All to Front")),
            )?,
        ],
    )?;
    app.set_menu(Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &window_menu],
    )?)?;
    window_menu.set_as_windows_menu_for_nsapp()?;
    app.on_menu_event(|app, event| match event.id.as_ref() {
        "app_quit" => app.exit(0),
        "window_close" => {
            if let Some(window) = app.get_webview_window("main") {
                if let Err(error) = window.close() {
                    startup::log(&format!("Failed to request window close: {error}"));
                }
            }
        }
        "window_show" => show_main_window(app),
        "app_settings" => {
            show_main_window(app);
            if let Err(error) = app.emit("desktop://settings", ()) {
                startup::log(&format!("Failed to open settings: {error}"));
            }
        }
        _ => {}
    });
    Ok(())
}

#[cfg(target_os = "linux")]
fn tray_icon_target_size(scale: f64) -> u32 {
    ((32.0 * scale).round() as u32).clamp(32, 128)
}

#[cfg(not(target_os = "linux"))]
fn tray_icon_target_size(scale: f64) -> u32 {
    ((16.0 * scale).round() as u32).clamp(16, 64)
}

#[cfg(not(target_os = "macos"))]
fn main_window_icon() -> Option<tauri::image::Image<'static>> {
    let rgba = image::load_from_memory_with_format(APP_ICON_512_PNG, image::ImageFormat::Png)
        .ok()?
        .into_rgba8();
    let (w, h) = rgba.dimensions();
    Some(tauri::image::Image::new_owned(rgba.into_raw(), w, h))
}

fn tray_icon(scale: f64, template: bool) -> Result<tauri::image::Image<'static>, String> {
    let target = tray_icon_target_size(scale);
    let bytes = if template {
        TRAY_TEMPLATE_PNG
    } else {
        APP_ICON_512_PNG
    };
    let master = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|error| error.to_string())?;
    let mut pixels = image::imageops::resize(
        &master.into_rgba8(),
        target,
        target,
        image::imageops::FilterType::Lanczos3,
    );
    if template {
        // macOS template icons derive their visible silhouette purely from alpha; zero RGB
        // guarantees crisp light/dark vibrancy without stray edge tinting.
        for pixel in pixels.pixels_mut() {
            pixel.0[..3].fill(0);
        }
    }
    Ok(tauri::image::Image::new_owned(
        pixels.into_raw(),
        target,
        target,
    ))
}

fn build_tray(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if !crate::linux_desktop::has_appindicator_library() {
        TRAY_AVAILABLE.store(false, Ordering::Relaxed);
        return Err(
            "libayatana-appindicator3 / libappindicator3 not found; tray disabled".to_string(),
        );
    }

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<(), String> {
        let zh = is_chinese();
        let show = MenuItem::with_id(
            app,
            "tray_show",
            if zh { "显示主窗口" } else { "Show window" },
            true,
            None::<&str>,
        )
        .map_err(|error| error.to_string())?;
        let quit = MenuItem::with_id(
            app,
            "tray_quit",
            if zh {
                "退出 Rikkahub"
            } else {
                "Quit Rikkahub"
            },
            true,
            None::<&str>,
        )
        .map_err(|error| error.to_string())?;
        let menu = Menu::with_items(app, &[&show, &quit]).map_err(|error| error.to_string())?;
        let scale = app
            .primary_monitor()
            .map_err(|error| error.to_string())?
            .map(|monitor| monitor.scale_factor())
            .unwrap_or(1.0);
        let template = cfg!(target_os = "macos");
        let builder = TrayIconBuilder::with_id("main-tray")
            .icon(tray_icon(scale, template)?)
            .icon_as_template(template)
            .tooltip("Rikkahub")
            .menu(&menu)
            .on_menu_event(|app, event| match event.id.as_ref() {
                "tray_show" => show_main_window(app),
                "tray_quit" => app.exit(0),
                _ => {}
            });

        #[cfg(not(target_os = "linux"))]
        let builder = {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
            builder
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show_main_window(tray.app_handle());
                    }
                })
        };
        #[cfg(target_os = "linux")]
        let builder = builder.show_menu_on_left_click(true);

        builder.build(app).map_err(|error| error.to_string())?;
        Ok(())
    }));

    match result {
        Ok(Ok(())) => {
            TRAY_AVAILABLE.store(true, Ordering::Relaxed);
            Ok(())
        }
        Ok(Err(error)) => {
            TRAY_AVAILABLE.store(false, Ordering::Relaxed);
            Err(error)
        }
        Err(_) => {
            TRAY_AVAILABLE.store(false, Ordering::Relaxed);
            Err("tray initialization panicked (AppIndicator runtime unavailable)".to_string())
        }
    }
}

pub(crate) fn initialize(app: &AppHandle) -> Result<(), String> {
    let window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .ok_or("Main window configuration is missing")?;
    let builder = tauri::WebviewWindowBuilder::from_config(app, window_config)
        .map_err(|error| error.to_string())?;
    // Create the main window with final platform chrome from frame zero instead of mutating
    // decorations after creation (tao's macOS set_decorations dispatches setStyleMask async,
    // which can otherwise race with and clear FullSizeContentView on TitleBarStyle::Overlay).
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(12.0, 18.0));
    let window = builder.build().map_err(|error| error.to_string())?;

    #[cfg(target_os = "macos")]
    {
        let _ = &window;
        install_menu(app).map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = main_window_icon() {
        let _ = window.set_icon(icon);
    }
    if let Err(error) = build_tray(app) {
        // Dock and the app menu remain available on macOS if a status item fails.
        startup::log(&format!("Tray unavailable: {error}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_icon_renders_pure_black_n2_mark_on_transparent_canvas_at_retina_scale() {
        let expected_size = tray_icon_target_size(2.0);
        #[cfg(target_os = "linux")]
        assert_eq!(expected_size, 64);
        #[cfg(not(target_os = "linux"))]
        assert_eq!(expected_size, 32);

        let template = tray_icon(2.0, true).unwrap();
        let full_color = tray_icon(2.0, false).unwrap();
        assert_eq!(
            (template.width(), template.height()),
            (expected_size, expected_size)
        );
        assert_eq!(
            (full_color.width(), full_color.height()),
            (expected_size, expected_size)
        );
        assert!(template.rgba().chunks_exact(4).any(|pixel| pixel[3] > 0));
        assert!(template
            .rgba()
            .chunks_exact(4)
            .all(|pixel| pixel[..3] == [0, 0, 0]));
        let total_alpha: usize = template
            .rgba()
            .chunks_exact(4)
            .map(|pixel| usize::from(pixel[3]))
            .sum();
        let pixel_count = usize::try_from(expected_size).unwrap().pow(2);
        let max_alpha = usize::from(u8::MAX) * pixel_count;
        assert!(
            total_alpha > max_alpha / 12,
            "brand mark silhouette must remain clearly visible"
        );
        assert!(
            total_alpha < max_alpha / 2,
            "background outside the mark must stay transparent"
        );
    }
}
