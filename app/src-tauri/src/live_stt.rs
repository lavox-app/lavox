//! Dictation through ElevenLabs Scribe v3 Live: the audio is streamed while it
//! is being spoken, so only the last moments are left to process on release.
//!
//! Any failure (no network, no key, quota, timeout) makes the caller fall back
//! to the local whisper model, which still gets the complete recording.
//! The API key is kept in the macOS Keychain. `lavox-hub --store-stt-key`
//! copies it there from the environment, so it can come from Infisical.

use crate::recorder::Feed;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const URL: &str = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const RATE: usize = 16_000;
const CONNECT: Duration = Duration::from_secs(5);
/// The longest wait for the final text once the key is released.
const FINISH: Duration = Duration::from_secs(4);
/// A long dictation is closed into segments at a pause. The server does this by
/// itself after about 36 s, at any point of a word.
const SEGMENT_SOFT: usize = 20 * RATE;
const SEGMENT_HARD: usize = 30 * RATE;
const QUIET_RMS: f32 = 0.006;

// ── Setting ────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SttEngine {
    Scribe,
    Local,
}

#[derive(Clone, Default, Serialize)]
pub struct LastRun {
    pub engine: String,
    pub wait_ms: u64,
    /// Why the local model had to step in.
    pub fallback: Option<String>,
}

#[derive(Serialize)]
pub struct SttStatus {
    engine: SttEngine,
    has_key: bool,
    last: Option<LastRun>,
}

static LAST: Mutex<Option<LastRun>> = Mutex::new(None);

fn setting_file() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    std::path::PathBuf::from(home).join("Library/Application Support/live.plansmart.hangar/stt_engine.json")
}

/// The local model unless the cloud was chosen: without a saved choice no
/// dictation audio may leave the Mac, not even when a key is present.
pub fn engine() -> SttEngine {
    engine_from(std::fs::read_to_string(setting_file()).ok().as_deref())
}

fn engine_from(saved: Option<&str>) -> SttEngine {
    saved.and_then(|s| serde_json::from_str(s).ok()).unwrap_or(SttEngine::Local)
}

#[tauri::command]
pub fn stt_status() -> SttStatus {
    SttStatus {
        engine: engine(),
        has_key: api_key().is_some(),
        last: LAST.lock().ok().and_then(|l| l.clone()),
    }
}

#[tauri::command]
pub fn stt_engine_set(engine: SttEngine) -> Result<(), String> {
    let path = setting_file();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, serde_json::to_string(&engine).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

pub fn remember(run: LastRun) {
    if let Ok(mut l) = LAST.lock() {
        *l = Some(run);
    }
}

// ── Key ────────────────────────────────────────────────────────────────────

const SERVICE: &str = "live.plansmart.hangar";
const ACCOUNT: &str = "elevenlabs-api-key";
static KEY: Mutex<Option<String>> = Mutex::new(None);

#[cfg(target_os = "macos")]
fn api_key() -> Option<String> {
    let mut cached = KEY.lock().ok()?;
    if cached.is_none() {
        *cached = security_framework::passwords::get_generic_password(SERVICE, ACCOUNT)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
            .filter(|k| !k.is_empty());
    }
    cached.clone()
}
#[cfg(not(target_os = "macos"))]
fn api_key() -> Option<String> {
    None
}

/// `--store-stt-key`: copies the key from the environment into the Keychain.
/// The app stores it itself, so reading it back never asks for a password.
#[cfg(target_os = "macos")]
pub fn store_key_from_env() -> Result<(), String> {
    let key = ["ELEVENLABS_API_KEY", "ELEVENLABS_KEY", "ELEVEN_API_KEY"]
        .iter()
        .find_map(|n| std::env::var(n).ok())
        .filter(|k| !k.trim().is_empty())
        .ok_or("ELEVENLABS_API_KEY is not in the environment")?;
    security_framework::passwords::set_generic_password(SERVICE, ACCOUNT, key.trim().as_bytes())
        .map_err(|e| e.to_string())
}

/// Settings: saves the user's own key in the Keychain, an empty one removes it.
#[tauri::command]
pub fn stt_key_set(key: String) -> Result<(), String> {
    let key = key.trim();
    #[cfg(target_os = "macos")]
    if key.is_empty() {
        let _ = security_framework::passwords::delete_generic_password(SERVICE, ACCOUNT);
    } else {
        security_framework::passwords::set_generic_password(SERVICE, ACCOUNT, key.as_bytes())
            .map_err(|e| e.to_string())?;
    }
    if let Ok(mut cached) = KEY.lock() {
        *cached = (!key.is_empty()).then(|| key.to_string());
    }
    Ok(())
}

// ── Session ────────────────────────────────────────────────────────────────

pub struct Session {
    stop: oneshot::Sender<()>,
    task: tauri::async_runtime::JoinHandle<Result<String, String>>,
}

/// Starts streaming a recording, or `None` when the local model is chosen or
/// there is no key.
pub fn start(feed: Feed, langs: Vec<String>) -> Option<Session> {
    if engine() != SttEngine::Scribe {
        return None;
    }
    let key = api_key()?;
    Some(start_at(URL, feed, langs, key))
}

fn start_at(url: &str, feed: Feed, langs: Vec<String>, key: String) -> Session {
    let (stop, stopped) = oneshot::channel();
    let url = query(url, &langs);
    let task = tauri::async_runtime::spawn(stream(url, key, feed, stopped));
    Session { stop, task }
}

/// The language codes come from a file on disk, so only plain codes pass.
fn query(url: &str, langs: &[String]) -> String {
    let langs: Vec<&String> = langs
        .iter()
        .filter(|l| !l.is_empty() && l.len() <= 3 && l.bytes().all(|b| b.is_ascii_lowercase()))
        .collect();
    // no_verbatim: without it every "ööö" and false start is written down
    let mut q = format!("{url}?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=manual&no_verbatim=true");
    if let [only] = langs[..] {
        q.push_str(&format!("&language_code={only}"));
    } else {
        for l in langs {
            q.push_str(&format!("&secondary_languages={l}"));
        }
    }
    q
}

impl Session {
    /// Call after the recorder has stopped: what is in the feed is then final.
    pub async fn finish(self) -> Result<String, String> {
        let Session { stop, task } = self;
        let _ = stop.send(());
        task.await.map_err(|e| e.to_string())?
    }
    pub fn cancel(self) {
        self.task.abort();
    }
}

fn chunk(samples: &[f32], commit: bool) -> Message {
    let pcm: Vec<u8> = samples
        .iter()
        .flat_map(|s| ((s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16).to_le_bytes())
        .collect();
    Message::text(
        serde_json::json!({
            "message_type": "input_audio_chunk",
            "audio_base_64": base64::engine::general_purpose::STANDARD.encode(pcm),
            "commit": commit,
            "sample_rate": RATE,
        })
        .to_string(),
    )
}

async fn stream(url: String, key: String, mut feed: Feed, mut stopped: oneshot::Receiver<()>) -> Result<String, String> {
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let mut value: tokio_tungstenite::tungstenite::http::HeaderValue = key.parse().map_err(|_| "invalid key")?;
    value.set_sensitive(true);
    req.headers_mut().insert("xi-api-key", value);
    // The microphone already runs: what is said until the connection is up
    // waits in the recording.
    let (ws, _) = tokio::time::timeout(CONNECT, tokio_tungstenite::connect_async(req))
        .await
        .map_err(|_| "connection timed out".to_string())?
        .map_err(|e| format!("connection: {e}"))?;
    let (mut tx, mut rx) = ws.split();

    let mut resampler = Resampler::new(feed.sample_rate as usize);
    let mut text: Vec<String> = Vec::new();
    let (mut sent, mut got) = (0usize, 0usize); // closed segments
    let mut open = 0usize; // samples in the open segment
    let mut finishing = false;
    let mut tick = tokio::time::interval(Duration::from_millis(60));
    let deadline = tokio::time::sleep(Duration::from_secs(60 * 60));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            _ = tick.tick(), if !finishing => {
                let audio = resampler.push(&feed.next());
                if audio.is_empty() { continue }
                open += audio.len();
                let quiet = (audio.iter().map(|s| s * s).sum::<f32>() / audio.len() as f32).sqrt() < QUIET_RMS;
                let close = open >= SEGMENT_HARD || (open >= SEGMENT_SOFT && quiet);
                // a message holds at most one second
                let mut parts = audio.chunks(RATE).peekable();
                while let Some(p) = parts.next() {
                    tx.send(chunk(p, close && parts.peek().is_none())).await.map_err(|e| e.to_string())?;
                }
                if close { sent += 1; open = 0; }
            }
            r = &mut stopped, if !finishing => {
                if r.is_err() { return Err("cancelled".into()) }
                let mut audio = resampler.push(&feed.next());
                // Closing needs some audio, and a cut-off last sound is misheard.
                audio.extend(std::iter::repeat(0.0).take(RATE * 2 / 5));
                let mut parts = audio.chunks(RATE).peekable();
                while let Some(p) = parts.next() {
                    tx.send(chunk(p, parts.peek().is_none())).await.map_err(|e| e.to_string())?;
                }
                sent += 1;
                finishing = true;
                deadline.as_mut().reset(tokio::time::Instant::now() + FINISH);
            }
            m = rx.next() => {
                let m = m.ok_or("connection closed")?.map_err(|e| e.to_string())?;
                let Message::Text(m) = m else {
                    if m.is_close() { return Err("connection closed".into()) }
                    continue
                };
                let v: serde_json::Value = serde_json::from_str(&m).map_err(|e| e.to_string())?;
                match v["message_type"].as_str().unwrap_or("") {
                    "committed_transcript" => {
                        got += 1;
                        let t = v["text"].as_str().unwrap_or("").trim();
                        if !t.is_empty() { text.push(t.to_string()) }
                    }
                    // Only silence was left after the last closed segment.
                    "commit_throttled" | "insufficient_audio_activity" => got += 1,
                    "session_started" | "partial_transcript" => {}
                    other if v.get("error").is_some() => return Err(format!("{other}: {}", v["error"].as_str().unwrap_or(""))),
                    _ => {}
                }
                if finishing && got >= sent {
                    let _ = tx.send(Message::Close(None)).await;
                    return Ok(text.join(" "));
                }
            }
            _ = &mut deadline => return Err("no final text in time".into()),
        }
    }
}

// ── Resampling ─────────────────────────────────────────────────────────────

/// Streaming windowed-sinc conversion to 16 kHz.
struct Resampler {
    step: f64,
    cutoff: f64,
    half: usize,
    buf: Vec<f32>,
    /// Position of the next output sample in `buf`.
    pos: f64,
}

impl Resampler {
    fn new(from: usize) -> Self {
        let step = from as f64 / RATE as f64;
        let half = (16.0 * step.max(1.0)).ceil() as usize;
        // the lead-in of silence makes the first sample land on time
        Self { step, cutoff: (1.0 / step).min(1.0) * 0.95, half, buf: vec![0.0; half], pos: half as f64 }
    }

    fn push(&mut self, input: &[f32]) -> Vec<f32> {
        if self.step == 1.0 {
            return input.to_vec();
        }
        self.buf.extend_from_slice(input);
        let mut out = Vec::with_capacity((input.len() as f64 / self.step) as usize + 1);
        while (self.pos as usize) + self.half + 1 < self.buf.len() {
            let mid = self.pos as usize;
            let (mut sum, mut norm) = (0.0, 0.0);
            for i in mid + 1 - self.half.min(mid + 1)..=mid + self.half {
                let d = i as f64 - self.pos;
                let x = std::f64::consts::PI * d;
                let sinc = if d.abs() < 1e-9 { 1.0 } else { (x * self.cutoff).sin() / (x * self.cutoff) };
                let w = sinc * (0.5 + 0.5 * (x / (self.half as f64 + 1.0)).cos());
                sum += w * self.buf[i] as f64;
                norm += w;
            }
            out.push((sum / norm) as f32);
            self.pos += self.step;
        }
        let drop = (self.pos as usize).saturating_sub(self.half + 1);
        self.buf.drain(..drop);
        self.pos -= drop as f64;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn resampling_keeps_speech_and_removes_aliases() {
        for (hz, want) in [(440.0, 0.707), (12_000.0, 0.0)] {
            let mut r = Resampler::new(48_000);
            let sine: Vec<f32> =
                (0..48_000).map(|i| (i as f64 * hz * std::f64::consts::TAU / 48_000.0).sin() as f32).collect();
            let out: Vec<f32> = sine.chunks(777).flat_map(|c| r.push(c)).collect();
            assert!((15_950..=16_000).contains(&out.len()), "{}", out.len());
            let mid = &out[1000..15_000];
            let rms = (mid.iter().map(|s| s * s).sum::<f32>() / mid.len() as f32).sqrt();
            assert!((rms - want).abs() < 0.02, "{hz} Hz: {rms}");
        }
    }

    #[test]
    fn audio_stays_on_the_mac_until_the_cloud_is_chosen() {
        assert!(engine_from(None) == SttEngine::Local);
        assert!(engine_from(Some("garbage")) == SttEngine::Local);
        assert!(engine_from(Some("\"scribe\"")) == SttEngine::Scribe);
    }

    #[test]
    fn query_takes_only_language_codes() {
        let q = |l: &[&str]| query("u", &l.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert!(q(&["hu"]).ends_with("&language_code=hu"));
        assert!(q(&["hu", "en"]).ends_with("&secondary_languages=hu&secondary_languages=en"));
        assert!(q(&["h&x=1"]).ends_with("no_verbatim=true"));
    }

    /// A stand-in server: answers every commit with how much audio it got.
    async fn server(reply: fn(usize, usize) -> Option<String>) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(s).await.unwrap();
            let _ = ws.send(Message::text(r#"{"message_type":"session_started"}"#)).await;
            let (mut samples, mut n) = (0, 0);
            while let Some(Ok(Message::Text(m))) = ws.next().await {
                let v: serde_json::Value = serde_json::from_str(&m).unwrap();
                let b = base64::engine::general_purpose::STANDARD.decode(v["audio_base_64"].as_str().unwrap()).unwrap();
                samples += b.len() / 2;
                if v["commit"] == true {
                    if let Some(r) = reply(n, samples) {
                        let _ = ws.send(Message::text(r)).await;
                    }
                    n += 1;
                }
            }
        });
        format!("ws://{addr}/")
    }

    fn run(secs: usize, reply: fn(usize, usize) -> Option<String>) -> Result<String, String> {
        tauri::async_runtime::block_on(async move {
            let url = server(reply).await;
            let audio = Arc::new(Mutex::new(vec![0.1f32; secs * RATE]));
            let s = start_at(&url, Feed::of(audio.clone(), RATE as u32), vec!["hu".into()], "k".into());
            tokio::time::sleep(Duration::from_millis(250)).await;
            audio.lock().unwrap().extend(vec![0.1f32; RATE / 2]); // the last words
            s.finish().await
        })
    }

    #[test]
    fn all_audio_arrives_before_the_final_text() {
        let r = run(3, |_, n| Some(format!(r#"{{"message_type":"committed_transcript","text":" {n} "}}"#)));
        assert_eq!(r.unwrap(), (3 * RATE + RATE / 2 + RATE * 2 / 5).to_string());
    }

    #[test]
    fn long_dictation_is_joined_from_segments() {
        let r = run(31, |i, _| Some(format!(r#"{{"message_type":"committed_transcript","text":"s{i}"}}"#)));
        assert_eq!(r.unwrap(), "s0 s1");
    }

    #[test]
    fn errors_and_silence_lead_to_the_local_model() {
        let r = run(1, |_, _| Some(r#"{"message_type":"quota_exceeded","error":"no credits"}"#.into()));
        assert_eq!(r.unwrap_err(), "quota_exceeded: no credits");
        assert_eq!(run(1, |_, _| None).unwrap_err(), "no final text in time");
        let off = tauri::async_runtime::block_on(async {
            let feed = Feed::of(Arc::new(Mutex::new(vec![])), RATE as u32);
            start_at("ws://127.0.0.1:9/", feed, vec![], "k".into()).finish().await
        });
        assert!(off.unwrap_err().starts_with("connection"));
    }

    #[test]
    fn nothing_left_to_close_keeps_the_earlier_text() {
        let r = run(31, |i, _| {
            Some(if i == 0 {
                r#"{"message_type":"committed_transcript","text":"megvan"}"#.into()
            } else {
                r#"{"message_type":"commit_throttled","error":"too little audio"}"#.into()
            })
        });
        assert_eq!(r.unwrap(), "megvan");
    }

    /// The real service, at speaking pace:
    /// LAVOX_CLIPS=dir infisical run … -- cargo test live_trial -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live_trial() {
        let key = std::env::var("ELEVENLABS_API_KEY").or_else(|_| std::env::var("ELEVENLABS_KEY")).expect("ELEVENLABS_KEY");
        let mut clips: Vec<_> = std::fs::read_dir(std::env::var("LAVOX_CLIPS").expect("LAVOX_CLIPS"))
            .unwrap()
            .map(|f| f.unwrap().path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with('c') && p.extension().is_some_and(|e| e == "wav"))
            .collect();
        clips.sort();
        for clip in clips {
            let mut wav = hound::WavReader::open(&clip).unwrap();
            let rate = wav.spec().sample_rate;
            let pcm: Vec<f32> = wav.samples::<i16>().map(|s| s.unwrap() as f32 / 32768.0).collect();
            let audio = Arc::new(Mutex::new(Vec::new()));
            let s = start_at(URL, Feed::of(audio.clone(), rate), vec!["hu".into()], key.clone());
            for part in pcm.chunks(rate as usize / 20) {
                std::thread::sleep(Duration::from_millis(50));
                audio.lock().unwrap().extend_from_slice(part);
            }
            let released = std::time::Instant::now();
            let text = tauri::async_runtime::block_on(s.finish());
            println!("{:.1}s +{}ms {text:?}", pcm.len() as f32 / rate as f32, released.elapsed().as_millis());
        }
    }
}
