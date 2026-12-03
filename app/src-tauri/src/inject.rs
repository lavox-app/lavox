//! M2.2: inserting the transcript at the active app's cursor (Wispr-like system-wide dictation).
//!
//! Method:
//!   1. When dictation STARTS, we save which app was active (bundle ID), `lib.rs`.
//!   2. On insertion we RE-ACTIVATE the target app (`open -b <bundleID>`) → focus is guaranteed there.
//!   3. The text is published as a pasteboard *promise* (`inject/paste_tx.rs`) and a
//!      synthetic Cmd+V (CGEvent) is sent.
//!   4. When the target app demonstrably reads the text, the user's previous
//!      clipboard is restored. If no read is seen (the paste failed), the
//!      transcript stays on the clipboard so the user can still paste manually (⌘V),
//!      exactly like the original behaviour.
//!   5. If the promise path cannot start, the legacy path runs: plain clipboard
//!      write + Cmd+V, clipboard not restored.
//!
//! ⚠️ Requires the macOS Accessibility permission to post CGEvents.

#[cfg(target_os = "macos")]
mod paste_tx;

#[cfg(target_os = "macos")]
pub fn insert_text(app: &tauri::AppHandle, text: &str, target_app: Option<&str>) -> Result<(), String> {
    if text.trim().is_empty() {
        return Ok(());
    }

    // 1) Re-activate the target app (Wispr: "performing paste after app activation").
    //    This way Cmd+V goes to the right place even if focus drifted in the
    //    meantime (e.g. the pill expanded). `open -b` = activate by bundle ID.
    //    Done BEFORE publishing, so the clipboard promise is exposed as briefly
    //    as possible.
    if let Some(app_id) = target_app {
        if !app_id.is_empty() {
            let _ = std::process::Command::new("open")
                .args(["-b", app_id])
                .output();
            // Give the target app time to come to the front.
            std::thread::sleep(std::time::Duration::from_millis(120));
        }
    } else {
        std::thread::sleep(std::time::Duration::from_millis(90));
    }

    // 2) Receipt-sequenced paste; legacy clipboard paste if it cannot start.
    match paste_tx::run(app, text, send_cmd_v) {
        Ok(()) => Ok(()),
        Err(e) => {
            crate::dbg(&format!("PASTE_TX unavailable ({e}), legacy paste"));
            legacy_paste(text)
        }
    }
}

/// Original path: text onto the clipboard (not restored) + Cmd+V.
#[cfg(target_os = "macos")]
fn legacy_paste(text: &str) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard
        .set_text(text.to_owned())
        .map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(30));
    send_cmd_v()
}

/// Synthetic Cmd+V via CGEvent (HID level).
#[cfg(target_os = "macos")]
fn send_cmd_v() -> Result<(), String> {
    use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .map_err(|_| "failed to create CGEventSource (Accessibility permission?)".to_string())?;
    const V_KEYCODE: core_graphics::event::CGKeyCode = 9; // 'v'

    let down = CGEvent::new_keyboard_event(source.clone(), V_KEYCODE, true)
        .map_err(|_| "keydown event failed".to_string())?;
    down.set_flags(CGEventFlags::CGEventFlagCommand);
    down.post(CGEventTapLocation::HID);

    let up = CGEvent::new_keyboard_event(source, V_KEYCODE, false)
        .map_err(|_| "keyup event failed".to_string())?;
    up.set_flags(CGEventFlags::CGEventFlagCommand);
    up.post(CGEventTapLocation::HID);

    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn insert_text(_app: &tauri::AppHandle, _text: &str, _target_app: Option<&str>) -> Result<(), String> {
    Err("Inserting at the cursor is currently only supported on macOS.".to_string())
}
