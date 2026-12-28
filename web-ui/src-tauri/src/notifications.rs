use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::{desktop, sidecar, startup};

pub(crate) const WINDOW_LABEL: &str = "desktop-notification";

const WIN_WIDTH_LOGICAL: f64 = 460.0;
const WIN_DEFAULT_HEIGHT_LOGICAL: f64 = 172.0;
const WIN_MIN_HEIGHT_LOGICAL: f64 = 96.0;
const WIN_MAX_HEIGHT_LOGICAL: f64 = 260.0;
const MARGIN_LOGICAL: f64 = 6.0;
const MAX_QUEUE_ITEMS: usize = 32;

#[derive(Default, Clone)]
struct MainViewContext {
    /// True when Settings modal, /images, or /settings obscures the chat panes.
    obscured: bool,
    /// Conversation IDs currently visible in active panes (including in-flight new-chat submits).
    visible_conversation_ids: Vec<String>,
    /// Live resolved theme tokens & pure @font-face CSS pushed from the main window.
    theme: Option<serde_json::Value>,
}

#[derive(Default)]
pub(crate) struct NotificationWindowState {
    /// Single-flight async lock preventing concurrent WebviewWindowBuilder races.
    build_lock: tauri::async_runtime::Mutex<()>,
    ready: AtomicBool,
    /// Unread persistent notifications ordered oldest -> newest, deduplicated by `conversationId`.
    /// `items.last()` is always the active top card displayed to the user.
    items: Mutex<Vec<serde_json::Value>>,
    /// Last measured logical height reported by `desktop-notification.html` (`stageEl.offsetHeight`).
    last_height_logical: Mutex<Option<f64>>,
    view_context: Mutex<MainViewContext>,
}

/// Inspects a sidecar stdout line for desktop notification IPC markers.
/// Returns `true` when the line was consumed and should not be echoed as generic output.
pub(crate) fn handle_sidecar_line(app: &AppHandle, line: &str) -> bool {
    if let Some(rest) = line.strip_prefix("RIKKAHUB_DESKTOP_NOTIFY:") {
        match serde_json::from_str::<serde_json::Value>(rest.trim()) {
            Ok(payload) => {
                let conv_id = payload.get("conversationId").and_then(|v| v.as_str());
                if should_present_desktop_notification(app, conv_id) {
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(err) =
                            present_or_create_notification_window(app_clone, payload).await
                        {
                            startup::log(&format!("Desktop notification failed: {err}"));
                        }
                    });
                }
            }
            Err(err) => {
                startup::log(&format!(
                    "Failed to parse desktop notification payload: {err}"
                ));
            }
        }
        return true;
    }
    if let Some(rest) = line.strip_prefix("RIKKAHUB_DESKTOP_NOTIFY_CLEAR:") {
        let conv_id = rest.trim();
        if !conv_id.is_empty() {
            dismiss_notification_if_matches(app, Some(conv_id));
        }
        return true;
    }
    false
}

/// Position the borderless notification window at the bottom-right corner of the monitor's
/// work area (above the taskbar/Dock) sized snugly to `logical_height`, and show it without
/// stealing keyboard focus where supported by the OS.
fn present_notification_window_noactivate(
    app: &AppHandle,
    notif_win: &tauri::WebviewWindow,
    logical_height: f64,
) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| {
            app.available_monitors()
                .ok()
                .and_then(|mut list| list.drain(..).next())
        });

    let clamped_height = if logical_height.is_finite() && logical_height > 0.0 {
        logical_height.clamp(WIN_MIN_HEIGHT_LOGICAL, WIN_MAX_HEIGHT_LOGICAL)
    } else {
        WIN_DEFAULT_HEIGHT_LOGICAL
    };
    let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let w_phys = (WIN_WIDTH_LOGICAL * scale).round() as i32;
    let h_phys = (clamped_height * scale).round() as i32;
    let margin_phys = (MARGIN_LOGICAL * scale).round() as i32;
    let (x, y) = if let Some(m) = monitor {
        let area = m.work_area();
        (
            area.position.x + (area.size.width as i32) - w_phys - margin_phys,
            area.position.y + (area.size.height as i32) - h_phys - margin_phys,
        )
    } else {
        (40, 40)
    };

    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW,
            SW_SHOWNOACTIVATE,
        };
        let webview: &tauri::Webview = notif_win.as_ref();
        let _ = webview.show();
        if let Ok(raw_hwnd) = notif_win.hwnd() {
            let hwnd = HWND(raw_hwnd.0);
            unsafe {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    x,
                    y,
                    w_phys,
                    h_phys,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = notif_win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            w_phys.max(1) as u32,
            h_phys.max(1) as u32,
        )));
        let _ = notif_win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            x, y,
        )));
        let _ = notif_win.set_always_on_top(true);
        let _ = notif_win.show();
    }
}

fn is_main_window_actively_focused(app: &AppHandle) -> bool {
    let Some(main_win) = app.get_webview_window("main") else {
        return false;
    };
    let visible = main_win.is_visible().unwrap_or(false);
    let minimized = main_win.is_minimized().unwrap_or(false);
    let focused = main_win.is_focused().unwrap_or(false);
    visible && !minimized && focused
}

/// 主进程权威免打扰门控:
/// 1. 主窗口不可见 / 已最小化 / 未获焦点 -> 一律弹出提醒;
/// 2. 主窗口处于前台聚焦 -> 仅当主对话区被设置弹窗/图像页遮挡,或目标会话不在当前任何可见窗格内时才弹出。
fn should_present_desktop_notification(app: &AppHandle, conversation_id: Option<&str>) -> bool {
    let Some(conv_id) = conversation_id.filter(|s| !s.is_empty()) else {
        return false;
    };
    if !is_main_window_actively_focused(app) {
        return true;
    }
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return false;
    };
    let ctx = notif_state.view_context.lock().unwrap();
    if ctx.obscured {
        return true;
    }
    !ctx.visible_conversation_ids.iter().any(|id| id == conv_id)
}

fn build_top_notification_payload(
    notif_state: &NotificationWindowState,
) -> Option<serde_json::Value> {
    let cached_theme = notif_state.view_context.lock().unwrap().theme.clone();
    let items = notif_state.items.lock().unwrap();
    let mut top = items.last()?.clone();
    let extra_count = items.len().saturating_sub(1);
    if let Some(obj) = top.as_object_mut() {
        obj.insert("extraCount".to_string(), serde_json::json!(extra_count));
        if let Some(theme) = cached_theme {
            obj.insert("theme".to_string(), theme);
        }
    }
    Some(top)
}

fn push_top_payload_to_ready_window(app: &AppHandle, top_payload: &serde_json::Value) {
    let Some(notif_win) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    // 先唤醒可能因隐藏满 5 分钟而被 WebView2 节流的控制器(此时 HWND 仍隐藏,不会抢先闪屏),
    // 确保 eval 同步完成 DOM 更新、实测 offsetHeight 并回调 present_notification_window。
    #[cfg(windows)]
    {
        let webview: &tauri::Webview = notif_win.as_ref();
        let _ = webview.show();
    }
    let serialized = serde_json::to_string(top_payload).unwrap_or_else(|_| "null".into());
    let notify_script = format!(
        "window.__rkReceiveNotification && window.__rkReceiveNotification({serialized});"
    );
    let _ = notif_win.eval(&notify_script);
}

pub(crate) fn hide_notification_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<NotificationWindowState>() {
        state.items.lock().unwrap().clear();
    }
    if let Some(notif_win) = app.get_webview_window(WINDOW_LABEL) {
        let _ = notif_win.eval("window.__rkResetNotification && window.__rkResetNotification();");
        #[cfg(windows)]
        {
            let webview: &tauri::Webview = notif_win.as_ref();
            let _ = webview.hide();
        }
        let _ = notif_win.hide();
    }
}

pub(crate) fn destroy_notification_window(app: &AppHandle) {
    if let Some(notif_win) = app.get_webview_window(WINDOW_LABEL) {
        let _ = notif_win.destroy();
    }
}

fn remove_conversations_from_notifications(app: &AppHandle, target_ids: &[&str]) {
    if target_ids.is_empty() {
        return;
    }
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let (became_empty, changed) = {
        let mut items = notif_state.items.lock().unwrap();
        let prev_len = items.len();
        if prev_len == 0 {
            return;
        }
        items.retain(|entry| {
            let cid = entry
                .get("conversationId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            !target_ids.contains(&cid)
        });
        (items.is_empty(), items.len() != prev_len)
    };
    if !changed {
        return;
    }
    if became_empty {
        hide_notification_window(app);
    } else if notif_state.ready.load(Ordering::Acquire) {
        if let Some(next_top) = build_top_notification_payload(&notif_state) {
            push_top_payload_to_ready_window(app, &next_top);
        }
    }
}

pub(crate) fn dismiss_notification_if_matches(app: &AppHandle, conversation_id: Option<&str>) {
    match conversation_id.filter(|s| !s.is_empty()) {
        Some(target_id) => remove_conversations_from_notifications(app, &[target_id]),
        None => hide_notification_window(app),
    }
}

pub(crate) fn dismiss_viewed_notifications_if_main_focused(app: &AppHandle) {
    if !is_main_window_actively_focused(app) {
        return;
    }
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let visible_ids = {
        let ctx = notif_state.view_context.lock().unwrap();
        if ctx.obscured || ctx.visible_conversation_ids.is_empty() {
            return;
        }
        ctx.visible_conversation_ids.clone()
    };
    let refs: Vec<&str> = visible_ids.iter().map(String::as_str).collect();
    remove_conversations_from_notifications(app, &refs);
}

/// 异步单飞创建或复用无边框常驻提醒小窗:
/// 严禁在同步 #[tauri::command] 主 UI 线程回调内调用 WebviewWindowBuilder::build()(Windows WebView2 wry#583 重入死锁)。
async fn present_or_create_notification_window(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return Err("NotificationWindowState unavailable".to_string());
    };
    let _guard = notif_state.build_lock.lock().await;

    {
        let mut items = notif_state.items.lock().unwrap();
        if let Some(conv_id) = payload.get("conversationId").and_then(|v| v.as_str()) {
            items.retain(|it| it.get("conversationId").and_then(|v| v.as_str()) != Some(conv_id));
        }
        if items.len() >= MAX_QUEUE_ITEMS {
            items.remove(0);
        }
        items.push(payload);
    }

    if app.get_webview_window(WINDOW_LABEL).is_some() {
        if notif_state.ready.load(Ordering::Acquire) {
            if let Some(top_payload) = build_top_notification_payload(&notif_state) {
                push_top_payload_to_ready_window(&app, &top_payload);
            }
        }
        return Ok(());
    }

    notif_state.ready.store(false, Ordering::Release);

    let origin = sidecar::ui_origin(&app).ok_or_else(|| "Sidecar UI origin not ready".to_string())?;
    let url: tauri::Url = format!("{}/desktop-notification.html", origin.trim_end_matches('/'))
        .parse()
        .map_err(|e| format!("Invalid notification URL: {e}"))?;

    let builder =
        tauri::WebviewWindowBuilder::new(&app, WINDOW_LABEL, tauri::WebviewUrl::External(url))
            .title("RikkaHub")
            .inner_size(WIN_WIDTH_LOGICAL, WIN_DEFAULT_HEIGHT_LOGICAL)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .accept_first_mouse(true)
            .skip_taskbar(true)
            .focused(false)
            .visible(false);
    // On macOS, tao's WebviewWindow::show() calls makeKeyAndOrderFront:; keep the floating
    // notification non-focusable so showing it never steals keyboard focus from the main window,
    // while accept_first_mouse(true) still delivers clicks directly to the card and close button.
    #[cfg(target_os = "macos")]
    let builder = builder.focusable(false);
    builder
        .build()
        .map_err(|e| format!("Failed to create notification window: {e}"))?;

    Ok(())
}

#[tauri::command]
pub(crate) fn sync_notification_context(
    app: AppHandle,
    obscured: bool,
    visible_conversation_ids: Vec<String>,
    theme: Option<serde_json::Value>,
) {
    if let Some(notif_state) = app.try_state::<NotificationWindowState>() {
        {
            let mut ctx = notif_state.view_context.lock().unwrap();
            ctx.obscured = obscured;
            ctx.visible_conversation_ids = visible_conversation_ids;
            if theme.is_some() {
                ctx.theme = theme.clone();
            }
        }
        if let Some(theme_val) = theme {
            if notif_state.ready.load(Ordering::Acquire) {
                if let Some(notif_win) = app.get_webview_window(WINDOW_LABEL) {
                    let serialized =
                        serde_json::to_string(&theme_val).unwrap_or_else(|_| "null".into());
                    let theme_script =
                        format!("window.__rkApplyTheme && window.__rkApplyTheme({serialized});");
                    let _ = notif_win.eval(&theme_script);
                }
            }
        }
    }
    dismiss_viewed_notifications_if_main_focused(&app);
}

#[tauri::command]
pub(crate) fn notification_window_ready(app: AppHandle) -> Option<serde_json::Value> {
    let notif_state = app.try_state::<NotificationWindowState>()?;
    notif_state.ready.store(true, Ordering::Release);
    build_top_notification_payload(&notif_state)
}

#[tauri::command]
pub(crate) fn present_notification_window(app: AppHandle, content_height: Option<f64>) {
    let Some(notif_state) = app.try_state::<NotificationWindowState>() else {
        return;
    };
    let has_active = !notif_state.items.lock().unwrap().is_empty();
    if !has_active {
        return;
    }
    let resolved_height = {
        let mut guard = notif_state.last_height_logical.lock().unwrap();
        if let Some(h) = content_height.filter(|v| v.is_finite() && *v > 0.0) {
            let clamped = h.clamp(WIN_MIN_HEIGHT_LOGICAL, WIN_MAX_HEIGHT_LOGICAL);
            *guard = Some(clamped);
            clamped
        } else {
            guard.unwrap_or(WIN_DEFAULT_HEIGHT_LOGICAL)
        }
    };
    if let Some(notif_win) = app.get_webview_window(WINDOW_LABEL) {
        present_notification_window_noactivate(&app, &notif_win, resolved_height);
    }
}

#[tauri::command]
pub(crate) fn dismiss_task_notification(app: AppHandle, conversation_id: Option<String>) {
    dismiss_notification_if_matches(&app, conversation_id.as_deref());
}

#[tauri::command]
pub(crate) fn activate_task_notification(
    app: AppHandle,
    conversation_id: String,
    workspace_id: Option<String>,
) {
    remove_conversations_from_notifications(&app, &[conversation_id.as_str()]);
    desktop::show_main_window(&app);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.emit(
            "task-notification://open",
            serde_json::json!({
                "conversationId": conversation_id,
                "workspaceId": workspace_id,
            }),
        );
    }
}
