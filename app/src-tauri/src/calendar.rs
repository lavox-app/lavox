use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::Mutex;

const CALENDAR_API: &str = "https://www.googleapis.com/calendar/v3";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalendarToken {
    pub access_token: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpcomingMeeting {
    pub id: String,
    pub title: String,
    pub start: String,
    pub end: String,
    pub seconds_until: i64,
    pub duration_minutes: i64,
    /// Video-call link (Meet / Teams / Zoom / Webex) on the event.
    #[serde(default)]
    pub online: bool,
    /// Number of attendees (0 = a personal block without guests).
    #[serde(default)]
    pub attendees: usize,
    #[serde(default)]
    pub end_unix: i64,
}

impl UpcomingMeeting {
    /// Only events that look like meetings may start a recording: a video-call
    /// link, or at least one other attendee. Personal blocks ("Focus",
    /// "Lunch") never do.
    pub fn looks_like_meeting(&self) -> bool {
        self.online || self.attendees >= 2
    }
}

fn has_call_link(item: &serde_json::Value) -> bool {
    if item.get("hangoutLink").and_then(|v| v.as_str()).is_some() || item.get("conferenceData").is_some() {
        return true;
    }
    let text = format!(
        "{} {}",
        item["location"].as_str().unwrap_or(""),
        item["description"].as_str().unwrap_or("")
    )
    .to_lowercase();
    ["teams.microsoft.com", "teams.live.com", "zoom.us/", "meet.google.com", "webex.com"]
        .iter()
        .any(|d| text.contains(d))
}

pub struct CalendarState {
    pub token: Option<CalendarToken>,
    pub auto_record: bool,
    pub notified_ids: Vec<String>,
}

impl Default for CalendarState {
    fn default() -> Self {
        Self {
            token: None,
            auto_record: false,
            notified_ids: Vec::new(),
        }
    }
}

pub type SharedCalendarState = Arc<Mutex<CalendarState>>;

pub fn new_state() -> SharedCalendarState {
    Arc::new(Mutex::new(CalendarState::default()))
}

pub async fn check_upcoming(token: &str) -> Result<Vec<UpcomingMeeting>, String> {
    let now = Utc::now();
    let time_min = now.to_rfc3339();
    let time_max = (now + chrono::Duration::minutes(3)).to_rfc3339();

    let client = reqwest::Client::new();
    let res = client
        .get(format!("{CALENDAR_API}/calendars/primary/events"))
        .bearer_auth(token)
        .query(&[
            ("timeMin", time_min.as_str()),
            ("timeMax", time_max.as_str()),
            ("singleEvents", "true"),
            ("orderBy", "startTime"),
            ("maxResults", "5"),
        ])
        .send()
        .await
        .map_err(|e| format!("HTTP error: {e}"))?;

    if !res.status().is_success() {
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Google API {status}: {body}"));
    }

    let data: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
    let empty = vec![];
    let items = data["items"].as_array().unwrap_or(&empty);

    let meetings: Vec<UpcomingMeeting> = items
        .iter()
        .filter_map(|item| {
            let start_str = item["start"]["dateTime"].as_str()?;
            let end_str = item["end"]["dateTime"].as_str()?;
            let start = DateTime::parse_from_rfc3339(start_str).ok()?;
            let end = DateTime::parse_from_rfc3339(end_str).ok()?;
            let diff = start.signed_duration_since(now);
            let dur = end.signed_duration_since(start);

            Some(UpcomingMeeting {
                id: item["id"].as_str()?.to_string(),
                title: item["summary"]
                    .as_str()
                    .unwrap_or("(No title)")
                    .to_string(),
                start: start_str.to_string(),
                end: end_str.to_string(),
                seconds_until: diff.num_seconds(),
                duration_minutes: dur.num_minutes(),
                online: has_call_link(item),
                attendees: item["attendees"].as_array().map_or(0, |a| a.len()),
                end_unix: end.timestamp(),
            })
        })
        .collect();

    Ok(meetings)
}

/// ATTENDEE NAMES of the calendar event overlapping the recording's time
/// window, the candidate pool for speaker identification. NOTE: invited ≠
/// present; the server may only use this list for name assignment together
/// with confirming evidence (self-introduction, being addressed by name).
pub async fn attendees_for_window(
    token: &str,
    start_rfc3339: &str,
    end_rfc3339: &str,
) -> Result<Vec<String>, String> {
    let client = reqwest::Client::new();
    let res = client
        .get(format!("{CALENDAR_API}/calendars/primary/events"))
        .bearer_auth(token)
        .query(&[
            ("timeMin", start_rfc3339),
            ("timeMax", end_rfc3339),
            ("singleEvents", "true"),
            ("orderBy", "startTime"),
            ("maxResults", "3"),
        ])
        .send()
        .await
        .map_err(|e| format!("HTTP error: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Google API {}", res.status()));
    }
    let data: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
    let empty = vec![];
    let mut names: Vec<String> = Vec::new();
    for item in data["items"].as_array().unwrap_or(&empty) {
        for a in item["attendees"].as_array().unwrap_or(&empty) {
            // displayName if present; the email's local part as fallback.
            let name = a["displayName"]
                .as_str()
                .map(String::from)
                .or_else(|| {
                    a["email"].as_str().map(|e| {
                        e.split('@').next().unwrap_or(e).replace(['.', '_'], " ")
                    })
                });
            if let Some(n) = name {
                let n = n.trim().to_string();
                if !n.is_empty() && !names.contains(&n) {
                    names.push(n);
                }
            }
        }
    }
    Ok(names)
}

pub fn start_polling(app: tauri::AppHandle, state: SharedCalendarState) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(30));
        loop {
            interval.tick().await;

            // The token comes from gauth: if expired, it refreshes ITSELF with
            // the refresh token. (Previously only the in-memory, 1-hour GIS
            // token lived here, after expiry the poller stopped silently.)
            let token = match crate::gauth::valid_access_token().await {
                Some(t) => {
                    // Keep the shared state in sync so the UI stays consistent.
                    let mut s = state.lock().await;
                    s.token = Some(CalendarToken {
                        access_token: t.clone(),
                        expires_at: Utc::now().timestamp_millis() + 55 * 60 * 1000,
                    });
                    t
                }
                None => continue,
            };

            match check_upcoming(&token).await {
                Ok(meetings) => {
                    // The event running now names a mic-detected meeting.
                    let now_unix = Utc::now().timestamp();
                    if let Some(cur) = meetings
                        .iter()
                        .find(|m| m.seconds_until <= 90 && m.end_unix > now_unix && m.looks_like_meeting())
                    {
                        crate::meetwatch::set_current_event(&cur.title, cur.end_unix);
                    }
                    for meeting in meetings {
                        if meeting.seconds_until > 90 || meeting.seconds_until < -60 {
                            continue;
                        }

                        let already = {
                            let s = state.lock().await;
                            s.notified_ids.contains(&meeting.id)
                        };
                        if already {
                            continue;
                        }

                        {
                            let mut s = state.lock().await;
                            s.notified_ids.push(meeting.id.clone());
                            if s.notified_ids.len() > 50 {
                                s.notified_ids.drain(0..25);
                            }
                        }

                        use tauri::Emitter;
                        let _ = app.emit("meeting-starting", &meeting);

                        // Recording goes through the bar (always running), the
                        // same path as the Meet extension: auto-record on →
                        // starts, off → offers to. (Previously "auto-record-start"
                        // was only heard while the Settings view was open, and
                        // the backend's auto_record flag stayed false until then.)
                        if meeting.looks_like_meeting() {
                            crate::meetwatch::calendar_session_started();
                            let _ = app.emit(
                                "meet-joined",
                                serde_json::json!({
                                    "meetCode": "",
                                    "title": meeting.title,
                                    "participants": [],
                                    "source": "calendar",
                                }),
                            );
                        }
                    }
                }
                Err(e) => {
                    eprintln!("[calendar] polling error: {e}");
                }
            }
        }
    });
}
