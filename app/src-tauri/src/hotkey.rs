//! Reliable push-to-talk key listener: the Discord / Wispr approach.
//!
//! The "Global Shortcut" plugin is meant for one-shot hotkeys, and for a
//! hold-to-talk chord it reports the RELEASE unreliably (which is why the
//! recording "never stops"). Instead, a **CGEventTap** lets us see EVERY key's
//! down/up directly, and we track the ⌘⇧Space state ourselves → reliable start+stop.
//!
//! ⚠️ Requires the macOS **Input Monitoring** permission.

use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;
    use crate::hotkey::{combo_active, Act, Gesture, HotkeyCombo, KeyState, DOUBLE};

    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    static CTRL: AtomicBool = AtomicBool::new(false);
    static SHIFT: AtomicBool = AtomicBool::new(false);
    static ALT: AtomicBool = AtomicBool::new(false);
    static CMD: AtomicBool = AtomicBool::new(false);
    static FNKEY: AtomicBool = AtomicBool::new(false);
    static SPACE: AtomicBool = AtomicBool::new(false);
    /// The trigger combo is down.
    static DOWN: AtomicBool = AtomicBool::new(false);
    static GESTURE: Mutex<Gesture> = Mutex::new(Gesture::new());
    // The active trigger combo watched by the CGEventTap (set via lib.rs
    // set_hotkey/get_hotkey; on startup the persisted value is loaded, Fn default).
    pub(crate) static ACTIVE_COMBO: Mutex<Option<HotkeyCombo>> = Mutex::new(None);

    const SPACE_KEY: i64 = 49;

    fn emit(event: &str) {
        use tauri::{Emitter, Manager};
        if let Some(app) = APP.get() {
            if let Some(overlay) = app.get_webview_window("overlay") {
                let res = overlay.emit(event, ());
                crate::dbg(&format!("RUST_EMIT {event} ok={}", res.is_ok()));
            } else {
                crate::dbg(&format!("RUST_EMIT {event} NO_OVERLAY_WINDOW"));
            }
        } else {
            crate::dbg(&format!("RUST_EMIT {event} NO_APP"));
        }
    }

    /// Feeds the gesture and sends what came out of it.
    fn gesture(f: impl FnOnce(&mut Gesture) -> Option<Act>) {
        send(GESTURE.lock().ok().and_then(|mut g| f(&mut g)));
    }
    fn send(act: Option<Act>) {
        match act {
            Some(Act::Start) => emit("dictation-start"),
            Some(Act::Stop) => emit("dictation-stop"),
            Some(Act::Cancel) => emit("dictation-cancel"),
            Some(Act::HandsFree) => crate::dbg("PTT hands-free"),
            Some(Act::Wait(n)) => {
                std::thread::spawn(move || {
                    std::thread::sleep(DOUBLE);
                    gesture(|g| g.expire(n));
                });
            }
            None => {}
        }
    }

    /// The recording ended without the key (the button on the bar).
    pub fn ended() {
        if let Ok(mut g) = GESTURE.lock() {
            g.ended();
        }
    }

    /// Measures the current key state against the CONFIGURED combo (combo_active).
    /// Hold → dictation until release; two quick presses → dictation until the next press.
    /// The watched combo is ACTIVE_COMBO (Fn default); swappable live via set_active_combo.
    fn update() {
        let state = KeyState {
            fn_: FNKEY.load(Ordering::Relaxed),
            ctrl: CTRL.load(Ordering::Relaxed),
            shift: SHIFT.load(Ordering::Relaxed),
            alt: ALT.load(Ordering::Relaxed),
            cmd: CMD.load(Ordering::Relaxed),
            space: SPACE.load(Ordering::Relaxed),
        };
        let combo = ACTIVE_COMBO
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_default();
        let all = combo_active(&combo, &state);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open("/tmp/lavox-ptt.log")
        {
            use std::io::Write;
            let _ = writeln!(
                f,
                "PTT_STATE fn={} ctrl={} shift={} alt={} cmd={} space={} all={all}",
                state.fn_, state.ctrl, state.shift, state.alt, state.cmd, state.space
            );
        }
        // Fn+Space belongs to the agent: the dictation Fn has just begun is dropped.
        if state.fn_ && state.space && !(state.ctrl || state.shift || state.alt || state.cmd) {
            gesture(|g| g.chord());
        }
        let was = DOWN.swap(all, Ordering::Relaxed);
        if all && !was {
            gesture(|g| g.press(Instant::now()));
        } else if !all && was {
            gesture(|g| g.release(Instant::now()));
        }
    }

    pub fn start(app: tauri::AppHandle) {
        let _ = APP.set(app);
        // Load the persisted trigger combo (Fn default) if not set yet.
        if let Ok(mut g) = ACTIVE_COMBO.lock() {
            if g.is_none() {
                *g = Some(crate::hotkey_load_for_tap());
            }
        }
        std::thread::spawn(|| {
            use core_foundation::runloop::CFRunLoop;
            use core_graphics::event::{
                CGEventFlags, CGEventTap, CGEventTapLocation, CGEventTapOptions,
                CGEventTapPlacement, CGEventType, CallbackResult, EventField,
            };

            // with_enabled: creates the tap, adds a runloop source, enables it, then
            // runs the given function (the run loop blocks, keeping the tap alive).
            let result = CGEventTap::with_enabled(
                CGEventTapLocation::HID,
                CGEventTapPlacement::HeadInsertEventTap,
                CGEventTapOptions::ListenOnly,
                vec![
                    CGEventType::KeyDown,
                    CGEventType::KeyUp,
                    CGEventType::FlagsChanged,
                ],
                |_proxy, etype, event| {
                    match etype {
                        CGEventType::KeyDown => {
                            let kc =
                                event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE);
                            if kc == SPACE_KEY {
                                SPACE.store(true, Ordering::Relaxed);
                                update();
                            }
                        }
                        CGEventType::KeyUp => {
                            let kc =
                                event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE);
                            if kc == SPACE_KEY {
                                SPACE.store(false, Ordering::Relaxed);
                                update();
                            }
                        }
                        CGEventType::FlagsChanged => {
                            let f = event.get_flags();
                            crate::dbg(&format!("RAW_FLAGS bits=0x{:x}", f.bits()));
                            CTRL.store(
                                f.contains(CGEventFlags::CGEventFlagControl),
                                Ordering::Relaxed,
                            );
                            SHIFT.store(
                                f.contains(CGEventFlags::CGEventFlagShift),
                                Ordering::Relaxed,
                            );
                            ALT.store(
                                f.contains(CGEventFlags::CGEventFlagAlternate),
                                Ordering::Relaxed,
                            );
                            CMD.store(
                                f.contains(CGEventFlags::CGEventFlagCommand),
                                Ordering::Relaxed,
                            );
                            // Fn (🌐) is the SecondaryFn flag (bit 0x800000).
                            FNKEY.store(
                                f.contains(CGEventFlags::CGEventFlagSecondaryFn),
                                Ordering::Relaxed,
                            );
                            update();
                        }
                        _ => {}
                    }
                    CallbackResult::Keep
                },
                || CFRunLoop::run_current(),
            );

            if result.is_err() {
                eprintln!(
                    "Lavox Hub: the key listener (CGEventTap) did not start. Enable Input Monitoring."
                );
            }
        });
    }
}

#[cfg(target_os = "macos")]
pub use imp::{ended, start};

#[cfg(not(target_os = "macos"))]
pub fn ended() {}

#[cfg(not(target_os = "macos"))]
pub fn start(_app: tauri::AppHandle) {}

/// A press shorter than this is a tap, not push-to-talk.
const TAP: Duration = Duration::from_millis(250);
/// The second tap has to come within this time.
const DOUBLE: Duration = Duration::from_millis(400);

#[derive(Debug, PartialEq)]
enum Act {
    Start,
    Stop,
    /// Throw the recording away: it was a single tap.
    Cancel,
    /// The running recording goes on until the next press.
    HandsFree,
    /// Call `expire` with this number after `DOUBLE`.
    Wait(u32),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    Idle,
    Held(Instant),
    /// Tapped once; the recording already runs, so no word is lost.
    Tapped,
    HandsFree,
}

/// Hold = dictation while held. Two taps = dictation until the next press.
struct Gesture {
    phase: Phase,
    n: u32,
}

impl Gesture {
    const fn new() -> Self {
        Gesture { phase: Phase::Idle, n: 0 }
    }
    fn press(&mut self, now: Instant) -> Option<Act> {
        let (next, act) = match self.phase {
            Phase::Idle => (Phase::Held(now), Act::Start),
            Phase::Tapped => (Phase::HandsFree, Act::HandsFree),
            Phase::HandsFree => (Phase::Idle, Act::Stop),
            Phase::Held(_) => return None,
        };
        self.phase = next;
        Some(act)
    }
    fn release(&mut self, now: Instant) -> Option<Act> {
        let Phase::Held(since) = self.phase else { return None };
        if now.duration_since(since) >= TAP {
            self.phase = Phase::Idle;
            return Some(Act::Stop);
        }
        self.phase = Phase::Tapped;
        self.n = self.n.wrapping_add(1);
        Some(Act::Wait(self.n))
    }
    fn expire(&mut self, n: u32) -> Option<Act> {
        (self.phase == Phase::Tapped && self.n == n).then(|| {
            self.phase = Phase::Idle;
            Act::Cancel
        })
    }
    /// The trigger turned out to be part of another shortcut.
    fn chord(&mut self) -> Option<Act> {
        matches!(self.phase, Phase::Held(_) | Phase::Tapped).then(|| {
            self.phase = Phase::Idle;
            Act::Cancel
        })
    }
    fn ended(&mut self) {
        if self.phase == Phase::HandsFree {
            self.phase = Phase::Idle;
        }
    }
}

/// A dictation-trigger combo: modifiers + optional main key (keycode).
/// For an Fn-only trigger, `key == None`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HotkeyCombo {
    /// The required modifiers, by lowercase canonical name: "fn","ctrl","shift","alt","cmd".
    pub mods: Vec<String>,
    /// Optional main key name (currently only "Space" is supported), or None.
    pub key: Option<String>,
}

impl Default for HotkeyCombo {
    fn default() -> Self {
        // Default: hold Fn (Wispr style).
        HotkeyCombo { mods: vec!["fn".to_string()], key: None }
    }
}

/// Sets the active combo watched by the CGEventTap (live reconfiguration,
/// called by the set_hotkey command, no app restart needed).
pub fn set_active_combo(combo: HotkeyCombo) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut g) = imp::ACTIVE_COMBO.lock() {
            *g = Some(combo);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = combo;
}

/// The keyboard's current state, evaluated by the matcher.
#[derive(Debug, Clone, Copy, Default)]
pub struct KeyState {
    pub fn_: bool,
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub cmd: bool,
    pub space: bool,
}

/// True if `state` SATISFIES `combo`: every required modifier is down, every
/// NON-required modifier is up (no overshoot, Ctrl+Shift must not activate
/// on Ctrl+Shift+Alt), and the main key (if any) is down.
pub fn combo_active(combo: &HotkeyCombo, state: &KeyState) -> bool {
    let want = |name: &str| combo.mods.iter().any(|m| m == name);
    let (wf, wc, ws, wa, wm) = (want("fn"), want("ctrl"), want("shift"), want("alt"), want("cmd"));
    if state.fn_ != wf || state.ctrl != wc || state.shift != ws || state.alt != wa || state.cmd != wm {
        return false;
    }
    match combo.key.as_deref() {
        Some("Space") => state.space,
        Some(_) => false, // unknown main key → never active (safety)
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: fn(u64) -> Duration = Duration::from_millis;

    #[test]
    fn hold_is_push_to_talk() {
        let (mut g, t) = (Gesture::new(), Instant::now());
        assert_eq!(g.press(t), Some(Act::Start));
        assert_eq!(g.release(t + MS(900)), Some(Act::Stop));
        assert_eq!(g.press(t + MS(1000)), Some(Act::Start)); // right after it, too
    }

    #[test]
    fn two_taps_run_until_the_next_press() {
        let (mut g, t) = (Gesture::new(), Instant::now());
        assert_eq!(g.press(t), Some(Act::Start));
        assert_eq!(g.release(t + MS(90)), Some(Act::Wait(1)));
        assert_eq!(g.press(t + MS(250)), Some(Act::HandsFree));
        assert_eq!(g.expire(1), None); // the timer of the first tap is late
        assert_eq!(g.release(t + MS(340)), None);
        assert_eq!(g.press(t + MS(9000)), Some(Act::Stop));
        assert_eq!(g.release(t + MS(9080)), None);
        assert_eq!(g.press(t + MS(9300)), Some(Act::Start));
    }

    #[test]
    fn a_single_tap_is_thrown_away() {
        let (mut g, t) = (Gesture::new(), Instant::now());
        g.press(t);
        g.release(t + MS(90));
        assert_eq!(g.expire(1), Some(Act::Cancel));
        assert_eq!(g.press(t + MS(700)), Some(Act::Start));
    }

    #[test]
    fn fn_space_drops_the_dictation() {
        let (mut g, t) = (Gesture::new(), Instant::now());
        g.press(t);
        assert_eq!(g.chord(), Some(Act::Cancel));
        assert_eq!(g.chord(), None); // key repeat
        assert_eq!(g.release(t + MS(900)), None);
    }

    #[test]
    fn stopped_on_the_bar_the_next_press_starts_again() {
        let (mut g, t) = (Gesture::new(), Instant::now());
        g.press(t);
        g.release(t + MS(90));
        g.press(t + MS(200));
        g.ended();
        assert_eq!(g.press(t + MS(5000)), Some(Act::Start));
    }

    fn st(fn_: bool, ctrl: bool, shift: bool, alt: bool, cmd: bool, space: bool) -> KeyState {
        KeyState { fn_, ctrl, shift, alt, cmd, space }
    }

    #[test]
    fn fn_only_active_when_fn_down_and_nothing_else() {
        let c = HotkeyCombo::default(); // fn-only
        assert!(combo_active(&c, &st(true, false, false, false, false, false)));
    }

    #[test]
    fn fn_only_inactive_when_fn_up() {
        let c = HotkeyCombo::default();
        assert!(!combo_active(&c, &st(false, false, false, false, false, false)));
    }

    #[test]
    fn fn_only_inactive_when_extra_modifier_held() {
        // Overshoot protection: Fn+Ctrl must not activate the plain Fn combo.
        let c = HotkeyCombo::default();
        assert!(!combo_active(&c, &st(true, true, false, false, false, false)));
    }

    #[test]
    fn ctrl_shift_space_active_only_with_all_three() {
        let c = HotkeyCombo { mods: vec!["ctrl".into(), "shift".into()], key: Some("Space".into()) };
        assert!(combo_active(&c, &st(false, true, true, false, false, true)));
        assert!(!combo_active(&c, &st(false, true, true, false, false, false))); // without space
        assert!(!combo_active(&c, &st(false, true, false, false, false, true)));  // without shift
    }

    #[test]
    fn ctrl_shift_space_inactive_with_extra_cmd() {
        let c = HotkeyCombo { mods: vec!["ctrl".into(), "shift".into()], key: Some("Space".into()) };
        assert!(!combo_active(&c, &st(false, true, true, false, true, true)));
    }

    #[test]
    fn alt_cmd_required_and_active_only_when_both_down() {
        // wa/wm (alt/cmd) only appeared as "extras" in the tests so far, here
        // we cover them as REQUIRED modifiers too, so an accidental wa/wm swap
        // (a transcription slip) would fail the test.
        let c = HotkeyCombo { mods: vec!["alt".into(), "cmd".into()], key: None };
        assert!(combo_active(&c, &st(false, false, false, true, true, false)));
        assert!(!combo_active(&c, &st(false, false, false, true, false, false))); // without cmd
        assert!(!combo_active(&c, &st(false, false, false, false, true, false))); // without alt
    }

    #[test]
    fn unknown_key_never_active() {
        // The `Some(_) => false` fallback arm, an unknown main key is never
        // active, even when all modifiers match.
        let c = HotkeyCombo { mods: vec!["ctrl".into()], key: Some("Tab".into()) };
        assert!(!combo_active(&c, &st(false, true, false, false, false, false)));
    }
}
