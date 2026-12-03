//! Meeting detection by microphone use (platform independent).
//!
//! `syscap --watch-mic` reports which processes run an input (microphone) or
//! output audio stream. When a known meeting app (Teams, Zoom, Webex, Slack,
//! FaceTime...) or a browser (Teams web, Meet, Zoom web) keeps the microphone
//! open, the bar gets the same `meet-joined` event the Meet extension sends:
//! with auto-record on it starts recording, otherwise it offers to. When that
//! app has let go of the call for LEAVE_AFTER, the bar gets `meet-left` and
//! saves the recording.
//!
//! "Let go of the call": a native app counts as still in the call while it
//! runs a microphone OR an audio output stream (a muted participant keeps
//! hearing the others). A browser counts only by its microphone, since any
//! tab playing audio keeps its output open; Meet/Teams web keep the mic open
//! while muted (that's how they warn "you're muted").
//!
//! The calendar poller opens a session too (see calendar.rs); such a session
//! adopts the first meeting app seen while the recording runs, so leaving the
//! call also saves a calendar-started recording. An in-person meeting (no app
//! ever seen) is never stopped automatically.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::Emitter;

const NATIVE_AFTER: Duration = Duration::from_secs(4);
/// Browsers also open the mic for dictation / voice chat, hence the longer wait.
const BROWSER_AFTER: Duration = Duration::from_secs(30);
const BROWSER_AFTER_IN_EVENT: Duration = Duration::from_secs(5);
const LEAVE_AFTER: Duration = Duration::from_secs(45);
/// A calendar-started session without any meeting app seen is dropped after this.
const CALENDAR_ADOPT_WINDOW: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Native,
    Browser,
}

/// (bundle id prefix, display name, kind). The prefix match also covers the
/// helper processes that actually own the audio stream
/// (com.google.Chrome.helper, com.apple.WebKit.GPU, us.zoom.CptHost...).
const APPS: &[(&str, &str, Kind)] = &[
    ("com.microsoft.teams", "Teams", Kind::Native), // teams + teams2
    ("us.zoom", "Zoom", Kind::Native),
    ("com.cisco.webex", "Webex", Kind::Native),
    ("Cisco-Systems.Spark", "Webex", Kind::Native),
    ("com.webex", "Webex", Kind::Native),
    ("com.tinyspeck.slackmacgap", "Slack", Kind::Native),
    ("com.apple.FaceTime", "FaceTime", Kind::Native),
    ("com.hnc.Discord", "Discord", Kind::Native),
    ("net.whatsapp.WhatsApp", "WhatsApp", Kind::Native),
    ("desktop.WhatsApp", "WhatsApp", Kind::Native),
    ("ru.keepcoder.Telegram", "Telegram", Kind::Native),
    ("com.skype", "Skype", Kind::Native),
    ("com.google.Chrome", "Chrome", Kind::Browser),
    ("com.microsoft.edgemac", "Edge", Kind::Browser),
    ("com.apple.Safari", "Safari", Kind::Browser),
    ("com.apple.WebKit", "Safari", Kind::Browser),
    ("org.mozilla.firefox", "Firefox", Kind::Browser),
    ("company.thebrowser", "Arc", Kind::Browser),
    ("com.brave.Browser", "Brave", Kind::Browser),
    ("com.operasoftware", "Opera", Kind::Browser),
    ("com.vivaldi.Vivaldi", "Vivaldi", Kind::Browser),
    ("ai.perplexity.comet", "Comet", Kind::Browser),
];

fn classify(bundle: &str) -> Option<(&'static str, &'static str, Kind)> {
    APPS.iter()
        .find(|(prefix, _, _)| bundle.starts_with(prefix))
        .map(|(p, n, k)| (*p, *n, *k))
}

#[derive(serde::Deserialize, Clone, Debug)]
struct Proc {
    pid: i32,
    bundle: String,
    #[serde(rename = "in")]
    inp: bool,
    out: bool,
}

#[derive(Debug)]
struct Session {
    /// APPS prefix of the meeting app; None = calendar session, not adopted yet.
    app: Option<&'static str>,
    started: Instant,
}

static PROCS: Mutex<Vec<Proc>> = Mutex::new(Vec::new());
static SESSION: Mutex<Option<Session>> = Mutex::new(None);
/// The calendar event running now: (title, end as unix seconds).
static CURRENT_EVENT: Mutex<Option<(String, i64)>> = Mutex::new(None);

/// The calendar poller reports the event that is running now (names the
/// recording of a mic-detected meeting, and shortens the browser wait).
pub fn set_current_event(title: &str, end_unix: i64) {
    if let Ok(mut g) = CURRENT_EVENT.lock() {
        *g = Some((title.to_string(), end_unix));
    }
}

fn current_event_title() -> Option<String> {
    let now = chrono::Utc::now().timestamp();
    CURRENT_EVENT
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .filter(|(_, end)| *end > now)
        .map(|(t, _)| t)
}

/// The calendar poller opened a meeting: the session adopts the meeting app.
pub fn calendar_session_started() {
    if let Ok(mut s) = SESSION.lock() {
        if s.is_none() {
            *s = Some(Session { app: None, started: Instant::now() });
        }
    }
}

fn log(msg: &str) {
    eprintln!("[meetwatch] {msg}");
}

/// Starts the helper reader and the decision loop (both background threads).
pub fn start(app: tauri::AppHandle, helper: PathBuf) {
    std::thread::spawn(move || loop {
        match Command::new(&helper)
            .arg("--watch-mic")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(mut child) => {
                if let Some(out) = child.stdout.take() {
                    for line in BufReader::new(out).lines().map_while(Result::ok) {
                        if let Some(js) = line.strip_prefix("MIC ") {
                            if let Ok(v) = serde_json::from_str::<Vec<Proc>>(js) {
                                if let Ok(mut p) = PROCS.lock() {
                                    *p = v;
                                }
                            }
                        }
                    }
                }
                let _ = child.wait();
                log("watcher exited, restarting in 5 s");
            }
            Err(e) => log(&format!("watcher spawn failed: {e}")),
        }
        if let Ok(mut p) = PROCS.lock() {
            p.clear();
        }
        std::thread::sleep(Duration::from_secs(5));
    });

    std::thread::spawn(move || {
        let own = std::process::id() as i32;
        let mut mic_since: HashMap<&'static str, Instant> = HashMap::new();
        let mut alive_at: HashMap<&'static str, Instant> = HashMap::new();
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let now = Instant::now();
            let procs = PROCS.lock().map(|p| p.clone()).unwrap_or_default();

            let mut on_mic: HashMap<&'static str, (&'static str, Kind)> = HashMap::new();
            for p in procs.iter().filter(|p| p.pid != own) {
                let Some((key, name, kind)) = classify(&p.bundle) else { continue };
                let in_call = match kind {
                    Kind::Native => p.inp || p.out,
                    Kind::Browser => p.inp,
                };
                if in_call {
                    alive_at.insert(key, now);
                }
                if p.inp {
                    on_mic.insert(key, (name, kind));
                }
            }
            mic_since.retain(|k, _| on_mic.contains_key(k));
            for k in on_mic.keys() {
                mic_since.entry(*k).or_insert(now);
            }

            let recording = crate::recording_active();
            let mut joined: Option<serde_json::Value> = None;
            let mut left = false;
            {
                let Ok(mut sess) = SESSION.lock() else { continue };
                match sess.as_mut() {
                    None => {
                        if recording || !crate::get_meeting_detect() {
                            continue;
                        }
                        let in_event = current_event_title().is_some();
                        let mut best: Option<(&'static str, &'static str, Kind, Duration)> = None;
                        for (key, (name, kind)) in &on_mic {
                            let held = now.duration_since(mic_since[key]);
                            let need = match kind {
                                Kind::Native => NATIVE_AFTER,
                                Kind::Browser if in_event => BROWSER_AFTER_IN_EVENT,
                                Kind::Browser => BROWSER_AFTER,
                            };
                            if held >= need && best.map_or(true, |b| held > b.3) {
                                best = Some((*key, *name, *kind, held));
                            }
                        }
                        if let Some((key, name, kind, _)) = best {
                            let title = current_event_title().unwrap_or_else(|| match kind {
                                Kind::Native => format!("{name} meeting"),
                                Kind::Browser => format!("Meeting ({name})"),
                            });
                            *sess = Some(Session { app: Some(key), started: now });
                            log(&format!("meeting detected: {name} ({key}) -> \"{title}\""));
                            joined = Some(serde_json::json!({
                                "meetCode": "",
                                "title": title,
                                "participants": [],
                                "source": "mic",
                                "app": name,
                            }));
                        }
                    }
                    Some(s) => match s.app {
                        None => {
                            // Calendar session: adopt the meeting app once the recording runs.
                            if recording {
                                if let Some(key) = on_mic.keys().next() {
                                    s.app = Some(*key);
                                    log(&format!("calendar meeting adopted app {key}"));
                                }
                            }
                            if s.app.is_none() && now.duration_since(s.started) > CALENDAR_ADOPT_WINDOW {
                                *sess = None;
                            }
                        }
                        Some(key) => {
                            let gone = alive_at
                                .get(key)
                                .map_or(true, |t| now.duration_since(*t) >= LEAVE_AFTER);
                            if gone {
                                log(&format!("meeting app {key} left the call"));
                                *sess = None;
                                // Also when not recording: the bar then just
                                // closes an unanswered "record?" offer.
                                left = true;
                            }
                        }
                    },
                }
            }
            if let Some(payload) = joined {
                let _ = app.emit("meet-joined", payload);
            }
            if left {
                let _ = app.emit(
                    "meet-left",
                    serde_json::json!({ "meetCode": "", "title": "", "participants": [], "source": "mic" }),
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_helpers_and_ignores_system_listeners() {
        assert_eq!(classify("com.microsoft.teams2").map(|c| c.1), Some("Teams"));
        assert_eq!(classify("com.google.Chrome.helper").map(|c| c.2), Some(Kind::Browser));
        assert_eq!(classify("com.apple.WebKit.GPU").map(|c| c.1), Some("Safari"));
        assert_eq!(classify("us.zoom.xos").map(|c| c.2), Some(Kind::Native));
        assert!(classify("com.apple.CoreSpeech").is_none()); // "Hey Siri"
        assert!(classify("live.plansmart.hangar").is_none());
        assert!(classify("").is_none());
    }

    #[test]
    fn parses_helper_line() {
        let v: Vec<Proc> = serde_json::from_str(
            r#"[{"pid":784,"bundle":"com.apple.CoreSpeech","in":true,"out":false}]"#,
        )
        .unwrap();
        assert_eq!(v[0].pid, 784);
        assert!(v[0].inp && !v[0].out);
    }
}
