//! The look of the notch bar (style, colour, effect on/off) and the effect window
//! under it: mist or cast light while dictating. This module owns the stored setting
//! and the window; the drawing is in the frontend (`BarFx.tsx`).
//!
//! The effect is its own window so the bar's stays small: the bar's window frame is
//! also its hover area and takes the clicks. This one never takes the mouse, and it is
//! left out of screen sharing (best effort, like the prompter window).

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

const LABEL: &str = "bar-fx";

/// Plain strings: the frontend knows the valid values and falls back on unknown ones.
#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct BarStyle {
    #[serde(default = "default_style")]
    style: String,
    #[serde(default = "default_color")]
    color: String,
    #[serde(default = "default_fx")]
    fx: bool,
}

fn default_style() -> String {
    "melyviz".into()
}
fn default_color() -> String {
    "menta".into()
}
fn default_fx() -> bool {
    true
}

impl Default for BarStyle {
    fn default() -> Self {
        Self { style: default_style(), color: default_color(), fx: default_fx() }
    }
}

fn path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| {
        PathBuf::from(h)
            .join("Library/Application Support/live.plansmart.hangar")
            .join("bar_style.json")
    })
}

#[tauri::command]
pub(crate) fn bar_style_get() -> BarStyle {
    path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// False for the classic look.
pub(crate) fn drawn() -> bool {
    bar_style_get().style != "klasszikus"
}

#[tauri::command]
pub(crate) fn bar_style_set(app: AppHandle, style: BarStyle) -> Result<(), String> {
    let p = path().ok_or("no HOME")?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&style).map_err(|e| e.to_string())?;
    std::fs::write(p, json).map_err(|e| e.to_string())?;
    let _ = app.emit("bar-style-changed", style);
    Ok(())
}

/// Creates the (hidden) effect window at startup.
pub(crate) fn setup(app: &AppHandle) {
    let built = tauri::WebviewWindowBuilder::new(
        app,
        LABEL,
        tauri::WebviewUrl::App("index.html?window=bar-fx".into()),
    )
    .title("Lavox effekt")
    .inner_size(420.0, 195.0)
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
            crate::dbg(&format!("BAR_FX_WINDOW_FAIL {e}"));
            return;
        }
    };
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::cocoa::appkit::NSWindowCollectionBehavior;
        use tauri_nspanel::WebviewWindowExt as _;
        if let Ok(panel) = win.to_panel() {
            // One below the bar and the prompter (25), so it never covers them.
            panel.set_level(24);
            #[allow(non_upper_case_globals)]
            const NSWindowStyleMaskNonActivatingPanel: i32 = 1 << 7;
            panel.set_style_mask(NSWindowStyleMaskNonActivatingPanel);
            panel.set_collection_behaviour(
                NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
                    | NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenAuxiliary,
            );
            panel.set_hides_on_deactivate(false);
            panel.set_becomes_key_only_if_needed(true);
            panel.set_has_shadow(false);
        }
    }
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.set_content_protected(true);
}

/// Show the effect window under the bar: centred on the notch, or on the main
/// display when that has none.
#[tauri::command]
pub(crate) fn bar_fx_show(app: AppHandle, width: f64, height: f64) {
    let Some(win) = app.get_webview_window(LABEL) else { return };
    let notch = crate::NOTCH_INFO.lock().ok().and_then(|g| g.clone()).filter(|n| n.has_notch);
    let (scale, center, top) = if let Some(ni) = notch {
        let scale = if ni.scale > 0.0 { ni.scale } else { 2.0 };
        (scale, ((ni.notch_left + ni.notch_right) / 2.0 * scale).round() as i32, 0)
    } else if let Some(m) = win.primary_monitor().ok().flatten() {
        (m.scale_factor(), m.position().x + m.size().width as i32 / 2, m.position().y)
    } else {
        return;
    };
    let w = (width * scale).round() as i32;
    let h = (height * scale).round() as i32;
    let x = center - w / 2;
    let _ = win.set_size(tauri::PhysicalSize::new(w.max(1) as u32, h.max(1) as u32));
    let _ = win.set_position(tauri::PhysicalPosition::new(x, top));
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::ManagerExt as _;
        if let Ok(panel) = app.get_webview_panel(LABEL) {
            // visible without activating Lavox: the app you dictate into keeps the focus
            panel.order_front_regardless();
            return;
        }
    }
    let _ = win.show();
}

#[tauri::command]
pub(crate) fn bar_fx_hide(app: AppHandle) {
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

#[cfg(test)]
mod tests {
    use super::BarStyle;

    #[test]
    fn missing_fields_get_the_defaults() {
        let s: BarStyle = serde_json::from_str("{}").unwrap();
        assert_eq!((s.style.as_str(), s.color.as_str(), s.fx), ("melyviz", "menta", true));
        let s: BarStyle = serde_json::from_str(r#"{"style":"sarki","fx":false}"#).unwrap();
        assert_eq!((s.style.as_str(), s.color.as_str(), s.fx), ("sarki", "menta", false));
    }
}
