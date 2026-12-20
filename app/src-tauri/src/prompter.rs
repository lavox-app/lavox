//! Meeting prompter window: a small glass panel that drops down UNDER the bar
//! with 1-3 hint points (bold keyword + small gray hint) when the other party
//! asks a question. The hints come from the local `lavox-prompter` service
//! (127.0.0.1:8042, server-sent events); this module only owns the window.
//!
//! - Separate window (not the pill) so the pill's state machine is untouched
//!   and "hide from screen share" applies to the hints only.
//! - Non-activating NSPanel like the pill: never steals focus from the call.
//! - Hide from screen share = `set_content_protected` (NSWindowSharingNone).
//!   Best effort: some ScreenCaptureKit-based capturers on macOS 14+ may still
//!   see it, test per meeting app.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

pub(crate) const LABEL: &str = "prompter";
/// Gap between the top of the screen (or the notch) and the panel, logical px.
/// Leaves room for the collapsed pill / REC capsule above it.
const TOP_OFFSET_NOTCH: f64 = 44.0;
const TOP_OFFSET_FLOAT: f64 = 26.0 + 64.0;

#[derive(Serialize, Deserialize, Clone, Default)]
pub(crate) struct PrompterUi {
    /// Exclude the hint window from screen sharing / recording.
    #[serde(default)]
    pub hide_on_share: bool,
}

fn ui_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| {
        PathBuf::from(h)
            .join("Library/Application Support/live.plansmart.hangar")
            .join("prompter_ui.json")
    })
}

pub(crate) fn load_ui() -> PrompterUi {
    ui_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_ui(ui: &PrompterUi) {
    if let Some(p) = ui_path() {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, serde_json::to_string_pretty(ui).unwrap_or_default());
    }
}

/// Creates the (hidden) prompter window at startup.
pub(crate) fn setup(app: &AppHandle) {
    let built = tauri::WebviewWindowBuilder::new(
        app,
        LABEL,
        tauri::WebviewUrl::App("index.html?window=prompter".into()),
    )
    .title("Lavox súgó")
    .inner_size(340.0, 120.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .focused(false)
    .visible(false)
    .build();
    let win = match built {
        Ok(w) => w,
        Err(e) => {
            crate::dbg(&format!("PROMPTER_WINDOW_FAIL {e}"));
            return;
        }
    };
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::cocoa::appkit::NSWindowCollectionBehavior;
        use tauri_nspanel::WebviewWindowExt as _;
        if let Ok(panel) = win.to_panel() {
            #[allow(non_upper_case_globals)]
            const NSStatusWindowLevel: i32 = 25;
            panel.set_level(NSStatusWindowLevel);
            #[allow(non_upper_case_globals)]
            const NSWindowStyleMaskNonActivatingPanel: i32 = 1 << 7;
            panel.set_style_mask(NSWindowStyleMaskNonActivatingPanel);
            panel.set_collection_behaviour(
                NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
                    | NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenAuxiliary,
            );
            panel.set_hides_on_deactivate(false);
            // hover events while the call app has focus: the card stays while
            // the mouse is on it
            panel.set_accepts_mouse_moved_events(true);
            panel.set_becomes_key_only_if_needed(true);
            panel.set_has_shadow(false);
        }
    }
    let _ = win.set_content_protected(load_ui().hide_on_share);
}

fn position(win: &WebviewWindow, width: f64, height: f64) {
    let ni = crate::NOTCH_INFO.lock().ok().and_then(|g| g.clone());
    if let Some(ni) = ni.as_ref().filter(|n| n.has_notch) {
        let scale = if ni.scale > 0.0 { ni.scale } else { 2.0 };
        let w = (width * scale).round() as i32;
        let h = (height * scale).round() as i32;
        let center = (ni.notch_left + ni.notch_right) / 2.0;
        let x = (center * scale).round() as i32 - w / 2;
        let y = ((ni.notch_height + TOP_OFFSET_NOTCH) * scale).round() as i32;
        let _ = win.set_size(tauri::PhysicalSize::new(w.max(1) as u32, h.max(1) as u32));
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        return;
    }
    let monitor = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten());
    if let Some(m) = monitor {
        let scale = m.scale_factor();
        let w = (width * scale) as i32;
        let h = (height * scale) as i32;
        let x = m.position().x + (m.size().width as i32 - w) / 2;
        let y = m.position().y + (TOP_OFFSET_FLOAT * scale) as i32;
        let _ = win.set_size(tauri::PhysicalSize::new(w.max(1) as u32, h.max(1) as u32));
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

/// Show (or resize) the hint panel. Called by the prompter frontend.
#[tauri::command]
pub(crate) fn prompter_show(app: AppHandle, width: f64, height: f64) {
    let Some(win) = app.get_webview_window(LABEL) else { return };
    position(&win, width, height);
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::ManagerExt as _;
        if let Ok(panel) = app.get_webview_panel(LABEL) {
            // order_front_regardless: visible without activating Lavox (the call keeps focus)
            panel.order_front_regardless();
            return;
        }
    }
    let _ = win.show();
}

#[tauri::command]
pub(crate) fn prompter_hide(app: AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::ManagerExt as _;
        if let Ok(panel) = app.get_webview_panel(LABEL) {
            panel.order_out(None);
            return;
        }
    }
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.hide();
    }
}

#[tauri::command]
pub(crate) fn prompter_get_ui() -> PrompterUi {
    load_ui()
}

#[tauri::command]
pub(crate) fn prompter_set_hide_on_share(app: AppHandle, hidden: bool) {
    let mut ui = load_ui();
    ui.hide_on_share = hidden;
    save_ui(&ui);
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.set_content_protected(hidden);
    }
}

/// Global hotkey (⌃⇧K): ask now / dismiss. The frontend decides which.
pub(crate) fn on_hotkey(app: &AppHandle) {
    let _ = app.emit_to(LABEL, "prompter-hotkey", ());
}

// ── Bridge to the lavox-prompter service ──────────────────────────────────
// The webview does not talk to 127.0.0.1:8042 itself (WKWebView blocks the
// plain-http request from the tauri:// page in the release build). Rust holds
// the event stream and relays it; requests go through `prompter_request`.
// Plain std TCP: the service is a local HTTP/1.0 server that closes each reply.

const SERVICE_ADDR: &str = "127.0.0.1:8042";

/// Relays the service's server-sent events to the prompter window as
/// `prompter-sse` {event, data}. Reconnects every 5 s while the service is down.
/// The hotkey is registered only while connected, so on a Mac without the
/// service ⌃⇧K stays free for other apps.
pub(crate) fn start_bridge(app: AppHandle, shortcut: tauri_plugin_global_shortcut::Shortcut) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt as _;
    std::thread::spawn(move || loop {
        if let Ok(stream) = std::net::TcpStream::connect(SERVICE_ADDR) {
            let taken = app.global_shortcut().register(shortcut);
            if let Err(e) = &taken {
                crate::dbg(&format!("PROMPTER_HOTKEY_FAIL {e}"));
            }
            let _ = relay_events(&app, stream);
            if taken.is_ok() {
                let _ = app.global_shortcut().unregister(shortcut);
            }
        }
        std::thread::sleep(std::time::Duration::from_secs(5));
    });
}

#[derive(Serialize, Clone)]
struct SseEvent {
    event: String,
    data: String,
}

fn relay_events(app: &AppHandle, mut stream: std::net::TcpStream) -> std::io::Result<()> {
    use std::io::{BufRead, BufReader, Write};
    // the service pings every 15 s; 60 s of silence = dead connection
    stream.set_read_timeout(Some(std::time::Duration::from_secs(60)))?;
    stream.write_all(b"GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/event-stream\r\n\r\n")?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    // skip the response headers
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            break;
        }
    }
    let (mut event, mut data) = (String::new(), String::new());
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let l = line.trim_end_matches(['\r', '\n']);
        if l.is_empty() {
            if !event.is_empty() {
                let _ = app.emit_to(LABEL, "prompter-sse", SseEvent { event: event.clone(), data: data.clone() });
            }
            event.clear();
            data.clear();
        } else if let Some(v) = l.strip_prefix("event:") {
            event = v.trim().to_string();
        } else if let Some(v) = l.strip_prefix("data:") {
            data.push_str(v.trim_start());
        }
    }
}

/// One request to the service (GET/POST, JSON body). Returns the response body.
#[tauri::command]
pub(crate) async fn prompter_request(method: String, path: String, body: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || http_request(&method, &path, body.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

fn http_request(method: &str, path: &str, body: Option<&str>) -> Result<String, String> {
    use std::io::{Read, Write};
    if !matches!(method, "GET" | "POST") || !path.starts_with('/') || path.contains(['\r', '\n', ' ']) {
        return Err("bad request".into());
    }
    let mut s = std::net::TcpStream::connect_timeout(
        &SERVICE_ADDR.parse().map_err(|e: std::net::AddrParseError| e.to_string())?,
        std::time::Duration::from_secs(2),
    )
    .map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(std::time::Duration::from_secs(30))).map_err(|e| e.to_string())?;
    let body = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw);
    let (head, payload) = text.split_once("\r\n\r\n").ok_or("bad response")?;
    let ok = head.lines().next().map(|l| l.contains(" 200 ")).unwrap_or(false);
    if ok { Ok(payload.to_string()) } else { Err(head.lines().next().unwrap_or("").to_string()) }
}
