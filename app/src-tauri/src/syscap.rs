//! System-audio capture supervisor (the `syscap` Swift helper).
//!
//! A meeting recording has two tracks: the microphone (cpal, in-process) and
//! the system audio (the OTHER participants), captured by the ScreenCaptureKit
//! helper. macOS can end that capture stream mid-recording (display sleep,
//! screen lock, the menu-bar "stop sharing" indicator, a media-server reset...).
//! Before this module, the helper then exited silently: the mic kept going, the
//! system track stopped after a few minutes, its WAV header was never
//! finalized (0-second file), and nobody noticed until the transcript came back
//! without the other side.
//!
//! What this module does:
//!   * writes the helper's stderr to `<rec_dir>/syscap.log` (the stop reason);
//!   * watches the helper and, if it dies while the recording is running,
//!     starts a new audio-only segment (`system_partNN.wav`) with backoff;
//!   * tells the UI (`syscap-status` event: lost / restored / failed);
//!   * at stop, repairs unfinalized WAV headers and stitches the segments into
//!     one `system.wav`, padding the gaps with silence so the track stays
//!     time-aligned with the mic (two-track diarization depends on that);
//!   * reports how much of the recording the system track actually covers.

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Hard cap on restarts per recording (a permanently broken capture must not
/// spawn helpers forever).
const MAX_RESTARTS: u32 = 60;
/// First retry delay; doubles on consecutive quick failures, capped below.
const BASE_RETRY_MS: i64 = 1_500;
const MAX_RETRY_MS: i64 = 30_000;
/// A segment that ran at least this long counts as healthy (resets the backoff).
const HEALTHY_SEGMENT_MS: i64 = 30_000;

fn now_ms() -> i64 {
    chrono::Local::now().timestamp_millis()
}

struct Running {
    child: Child,
    path: PathBuf,
    index: u32,
    spawn_ms: i64,
    /// Unix ms of the helper's "READY" line (= first audio buffer written).
    ready_ms: Arc<AtomicI64>,
}

/// A finished system-audio segment, placed on the recording's timeline.
#[derive(Debug, Clone)]
pub(crate) struct Segment {
    pub path: PathBuf,
    /// Position of the segment's first sample, relative to recording start.
    pub offset_ms: i64,
}

struct Session {
    rec_id: String,
    rec_dir: PathBuf,
    helper: PathBuf,
    display: usize,
    started_ms: i64,
    running: Option<Running>,
    segments: Vec<Segment>,
    restarts: u32,
    consecutive_failures: u32,
    lost_at_ms: Option<i64>,
    gave_up: bool,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

/// What `stop` saved.
pub(crate) struct StopResult {
    /// The (stitched) system track, None if nothing usable was captured.
    pub system_path: Option<String>,
    pub restarts: u32,
    /// Seconds of real system audio (gaps excluded).
    pub covered_sec: f64,
}

fn segment_path(rec_dir: &Path, index: u32) -> PathBuf {
    if index == 0 {
        rec_dir.join("system.wav")
    } else {
        rec_dir.join(format!("system_part{index:02}.wav"))
    }
}

fn log_line(rec_dir: &Path, msg: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(rec_dir.join("syscap.log"))
    {
        let _ = writeln!(f, "{} {msg}", chrono::Local::now().format("%H:%M:%S%.3f"));
    }
}

fn spawn_helper(
    helper: &Path,
    rec_dir: &Path,
    index: u32,
    display: usize,
    with_video: bool,
) -> Result<Running, String> {
    let path = segment_path(rec_dir, index);
    log_line(rec_dir, &format!("--- segment {index} start ({})", path.display()));
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(rec_dir.join("syscap.log"))
        .map_err(|e| format!("syscap.log: {e}"))?;
    let mut cmd = Command::new(helper);
    cmd.arg(&path);
    if with_video {
        cmd.arg("--video").arg(rec_dir.join("screen.mov"));
    }
    cmd.arg("--display")
        .arg(display.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log));
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;

    // stdout: "READY" (first audio buffer) gives the segment's real start time;
    // the other lines (DONE / STOPPED) just go to the log.
    let ready_ms = Arc::new(AtomicI64::new(0));
    if let Some(out) = child.stdout.take() {
        let ready = ready_ms.clone();
        let dir = rec_dir.to_path_buf();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if line.trim() == "READY" {
                    ready.store(now_ms(), Ordering::SeqCst);
                }
                log_line(&dir, &format!("[stdout seg {index}] {line}"));
            }
        });
    }
    Ok(Running { child, path, index, spawn_ms: now_ms(), ready_ms })
}

fn finish_segment(r: &Running, started_ms: i64) -> Segment {
    // Segment 0 keeps the historical alignment (placed at 0), restarted
    // segments are placed where their first audio buffer actually arrived.
    let offset_ms = if r.index == 0 {
        0
    } else {
        let ready = r.ready_ms.load(Ordering::SeqCst);
        let at = if ready > 0 { ready } else { r.spawn_ms };
        (at - started_ms).max(0)
    };
    Segment { path: r.path.clone(), offset_ms }
}

fn emit(app: &Option<tauri::AppHandle>, state: &str, restarts: u32, detail: &str) {
    use tauri::Emitter;
    if let Some(app) = app {
        let _ = app.emit(
            "syscap-status",
            serde_json::json!({ "state": state, "restarts": restarts, "detail": detail }),
        );
    }
}

/// Starts system-audio capture for a recording and its supervisor thread.
/// Without the helper, the recording simply continues mic-only (as before).
/// `with_video`: also record the screen into screen.mov (first segment only;
/// restarted segments are always audio-only).
pub(crate) fn start(
    app: Option<tauri::AppHandle>,
    helper: PathBuf,
    rec_id: String,
    rec_dir: PathBuf,
    display: usize,
    started_ms: i64,
    with_video: bool,
) {
    let running = match spawn_helper(&helper, &rec_dir, 0, display, with_video) {
        Ok(r) => {
            crate::dbg("SYSCAP_STARTED");
            Some(r)
        }
        Err(e) => {
            crate::dbg(&format!("SYSCAP_SPAWN_FAIL {e}"));
            None
        }
    };
    let failed_to_spawn = running.is_none();
    if let Ok(mut g) = SESSION.lock() {
        *g = Some(Session {
            rec_id: rec_id.clone(),
            rec_dir,
            helper,
            display,
            started_ms,
            running,
            segments: Vec::new(),
            restarts: 0,
            consecutive_failures: 0,
            lost_at_ms: None,
            gave_up: failed_to_spawn,
        });
    }
    if !failed_to_spawn {
        std::thread::spawn(move || supervise(app, rec_id));
    }
}

fn supervise(app: Option<tauri::AppHandle>, rec_id: String) {
    loop {
        std::thread::sleep(Duration::from_millis(1_000));
        let Ok(mut g) = SESSION.lock() else { return };
        // stop() took the session (or a new recording replaced it): done.
        let Some(s) = g.as_mut() else { return };
        if s.rec_id != rec_id {
            return;
        }
        let now = now_ms();

        if let Some(r) = s.running.as_mut() {
            let Ok(Some(status)) = r.child.try_wait() else { continue };
            let r = s.running.take().expect("running checked above");
            let lived_ms = now - r.spawn_ms;
            let audio_started = r.ready_ms.load(Ordering::SeqCst) > 0;
            s.segments.push(finish_segment(&r, s.started_ms));
            let code = status.code().map(|c| c.to_string()).unwrap_or_else(|| "signal".into());
            crate::dbg(&format!("SYSCAP_EXITED seg={} code={code} lived_ms={lived_ms}", r.index));
            log_line(&s.rec_dir, &format!("segment {} exited code={code} after {lived_ms} ms", r.index));

            // First segment, exit 2, no audio ever: permission/startup failure,
            // the long-standing mic-only fallback applies (no restart loop).
            if r.index == 0 && status.code() == Some(2) && !audio_started {
                s.gave_up = true;
                emit(&app, "failed", s.restarts, "no-permission");
                return;
            }
            if lived_ms >= HEALTHY_SEGMENT_MS {
                s.consecutive_failures = 0;
            } else {
                s.consecutive_failures += 1;
            }
            s.lost_at_ms = Some(now);
            emit(&app, "lost", s.restarts, &code);
            continue;
        }

        if s.gave_up {
            return;
        }
        let Some(lost_at) = s.lost_at_ms else { continue };
        let shift = s.consecutive_failures.saturating_sub(1).min(8);
        let delay = (BASE_RETRY_MS << shift).min(MAX_RETRY_MS);
        if now - lost_at < delay {
            continue;
        }
        if s.restarts >= MAX_RESTARTS {
            s.gave_up = true;
            log_line(&s.rec_dir, "giving up: restart limit reached");
            emit(&app, "failed", s.restarts, "restart-limit");
            return;
        }
        s.restarts += 1;
        // Restarted segments are audio-only: screen.mov from segment 0 is kept
        // as is (it cannot be appended to), and a lighter stream is less
        // likely to be dropped again.
        match spawn_helper(&s.helper, &s.rec_dir, s.restarts, s.display, false) {
            Ok(r) => {
                crate::dbg(&format!("SYSCAP_RESTARTED seg={}", r.index));
                s.running = Some(r);
                s.lost_at_ms = None;
                emit(&app, "restored", s.restarts, "");
            }
            Err(e) => {
                crate::dbg(&format!("SYSCAP_RESTART_FAIL {e}"));
                s.consecutive_failures += 1;
                s.lost_at_ms = Some(now);
            }
        }
    }
}

fn graceful_stop(mut child: Child) {
    drop(child.stdin.take()); // EOF → the helper finalizes the WAV (+ .mov)
    // In video mode finalizing the .mov takes +1.2s, allow plenty.
    let deadline = std::time::Instant::now() + Duration::from_secs(6);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(100));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
}

/// Stops the capture of the active recording and assembles its system track.
pub(crate) fn stop() -> StopResult {
    let session = SESSION.lock().ok().and_then(|mut g| g.take());
    let Some(mut s) = session else {
        return StopResult { system_path: None, restarts: 0, covered_sec: 0.0 };
    };
    if let Some(r) = s.running.take() {
        let seg = finish_segment(&r, s.started_ms);
        graceful_stop(r.child);
        s.segments.push(seg);
    }
    log_line(&s.rec_dir, &format!("recording stopped, segments={} restarts={}", s.segments.len(), s.restarts));

    let final_path = s.rec_dir.join("system.wav");
    let result = assemble(&s.segments, &final_path);
    match result {
        Ok(Some(covered_sec)) => {
            crate::dbg(&format!(
                "SYSCAP_SAVED segments={} restarts={} covered_sec={covered_sec:.1}",
                s.segments.len(),
                s.restarts
            ));
            StopResult {
                system_path: Some(final_path.to_string_lossy().to_string()),
                restarts: s.restarts,
                covered_sec,
            }
        }
        Ok(None) => {
            for seg in &s.segments {
                let _ = std::fs::remove_file(&seg.path);
            }
            crate::dbg("SYSCAP_NO_AUDIO (missing permission?)");
            StopResult { system_path: None, restarts: s.restarts, covered_sec: 0.0 }
        }
        Err(e) => {
            // Keep the raw segments on disk, never delete audio we failed to merge.
            crate::dbg(&format!("SYSCAP_ASSEMBLE_FAIL {e}"));
            log_line(&s.rec_dir, &format!("assemble failed: {e}"));
            let first = s.segments.first().map(|g| g.path.clone());
            let covered = first.as_deref().map(wav_duration_sec).unwrap_or(0.0);
            StopResult {
                system_path: first.filter(|_| covered > 0.0).map(|p| p.to_string_lossy().to_string()),
                restarts: s.restarts,
                covered_sec: covered,
            }
        }
    }
}

pub(crate) fn wav_duration_sec(path: &Path) -> f64 {
    hound::WavReader::open(path)
        .map(|r| r.duration() as f64 / r.spec().sample_rate.max(1) as f64)
        .unwrap_or(0.0)
}

/// Fixes the RIFF and data chunk sizes of a WAV whose writer never finalized
/// it (crash / kill / exit without close): AVAudioFile leaves them at 0, so
/// readers see an empty file although the samples are all there. Returns
/// whether the header was rewritten. Files that are already consistent are
/// left untouched.
pub(crate) fn repair_wav_header(path: &Path) -> std::io::Result<bool> {
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(path)?;
    let len = f.metadata()?.len();
    if len < 12 {
        return Ok(false);
    }
    let mut head = vec![0_u8; len.min(65_536) as usize];
    f.read_exact(&mut head)?;
    if &head[0..4] != b"RIFF" || &head[8..12] != b"WAVE" {
        return Ok(false);
    }
    let le32 = |b: &[u8]| u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let mut pos = 12_usize;
    let mut block_align: u64 = 1;
    let mut data: Option<(usize, u32)> = None;
    while pos + 8 <= head.len() {
        let id = &head[pos..pos + 4];
        let size = le32(&head[pos + 4..pos + 8]);
        if id == b"fmt " && pos + 8 + 14 <= head.len() {
            block_align = u16::from_le_bytes([head[pos + 20], head[pos + 21]]).max(1) as u64;
        }
        if id == b"data" {
            data = Some((pos, size));
            break;
        }
        pos += 8 + size as usize + (size as usize & 1);
    }
    let Some((data_pos, data_size)) = data else { return Ok(false) };
    let data_start = data_pos as u64 + 8;
    let available = len.saturating_sub(data_start);
    let available = available - available % block_align;
    let riff_size = len - 8;
    let riff_ok = le32(&head[4..8]) as u64 == riff_size;
    if data_size as u64 == available && riff_ok {
        return Ok(false);
    }
    if available > u32::MAX as u64 || riff_size > u32::MAX as u64 {
        return Ok(false); // > 4 GB: not representable in a RIFF header
    }
    f.seek(SeekFrom::Start(4))?;
    f.write_all(&(riff_size as u32).to_le_bytes())?;
    f.seek(SeekFrom::Start(data_pos as u64 + 4))?;
    f.write_all(&(available as u32).to_le_bytes())?;
    f.flush()?;
    Ok(true)
}

/// Repairs every segment and stitches them into `out` on the recording's
/// timeline (silence in the gaps). Returns the seconds of real audio, or None
/// if no segment holds usable audio.
pub(crate) fn assemble(segments: &[Segment], out: &Path) -> Result<Option<f64>, String> {
    let mut usable: Vec<(Segment, hound::WavSpec, f64)> = Vec::new();
    for seg in segments {
        if !seg.path.exists() {
            continue;
        }
        match repair_wav_header(&seg.path) {
            Ok(true) => crate::dbg(&format!("SYSCAP_HEADER_REPAIRED {}", seg.path.display())),
            Ok(false) => {}
            Err(e) => crate::dbg(&format!("SYSCAP_HEADER_REPAIR_FAIL {}: {e}", seg.path.display())),
        }
        let Ok(reader) = hound::WavReader::open(&seg.path) else { continue };
        let spec = reader.spec();
        let dur = reader.duration() as f64 / spec.sample_rate.max(1) as f64;
        if dur >= 0.5 {
            usable.push((seg.clone(), spec, dur));
        }
    }
    if usable.is_empty() {
        return Ok(None);
    }
    let covered: f64 = usable.iter().map(|(_, _, d)| d).sum();

    // A single segment that already sits at the start in place: nothing to do.
    if usable.len() == 1 && usable[0].0.offset_ms == 0 && usable[0].0.path == out {
        for seg in segments {
            if seg.path != out {
                let _ = std::fs::remove_file(&seg.path);
            }
        }
        return Ok(Some(covered));
    }

    usable.sort_by_key(|(s, _, _)| s.offset_ms);
    let spec = usable[0].1;
    if spec.sample_format != hound::SampleFormat::Int || spec.bits_per_sample != 16 {
        return Err(format!("unexpected system.wav format: {spec:?}"));
    }
    let channels = spec.channels as u64;
    let tmp = out.with_extension("assembling.wav");
    let mut writer = hound::WavWriter::create(&tmp, spec).map_err(|e| e.to_string())?;
    let mut written_frames: u64 = 0;
    let mut covered_written = 0.0;
    for (seg, seg_spec, dur) in &usable {
        if *seg_spec != spec {
            crate::dbg(&format!("SYSCAP_SEGMENT_SKIPPED format mismatch {}", seg.path.display()));
            continue;
        }
        let start_frame = seg.offset_ms.max(0) as u64 * spec.sample_rate as u64 / 1000;
        // Gap → silence; overlap (clock jitter) → drop the overlapping head.
        let skip_frames = written_frames.saturating_sub(start_frame);
        for _ in written_frames..start_frame {
            for _ in 0..channels {
                writer.write_sample(0_i16).map_err(|e| e.to_string())?;
            }
        }
        written_frames = written_frames.max(start_frame);
        let mut reader = hound::WavReader::open(&seg.path).map_err(|e| e.to_string())?;
        let mut n: u64 = 0;
        for sample in reader.samples::<i16>() {
            let Ok(v) = sample else { break }; // truncated tail: keep what we have
            if n / channels >= skip_frames {
                writer.write_sample(v).map_err(|e| e.to_string())?;
            }
            n += 1;
        }
        let frames = n / channels;
        written_frames += frames.saturating_sub(skip_frames);
        covered_written += dur;
    }
    writer.finalize().map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, out).map_err(|e| e.to_string())?;
    for seg in segments {
        if seg.path != out {
            let _ = std::fs::remove_file(&seg.path);
        }
    }
    Ok(Some(covered_written.min(covered)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lavox-syscap-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write_wav(path: &Path, seconds: f64, value: i16) {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 48_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(path, spec).unwrap();
        for _ in 0..(seconds * 48_000.0) as usize {
            w.write_sample(value).unwrap();
            w.write_sample(value).unwrap();
        }
        w.finalize().unwrap();
    }

    /// Simulates an unfinalized file: zero RIFF + data sizes.
    fn break_header(path: &Path) {
        let mut bytes = std::fs::read(path).unwrap();
        bytes[4..8].copy_from_slice(&[0, 0, 0, 0]);
        let data = bytes.windows(4).position(|w| w == b"data").unwrap();
        bytes[data + 4..data + 8].copy_from_slice(&[0, 0, 0, 0]);
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn repairs_unfinalized_header() {
        let d = tmp_dir("repair");
        let p = d.join("system.wav");
        write_wav(&p, 2.0, 100);
        break_header(&p);
        assert_eq!(wav_duration_sec(&p), 0.0);
        assert!(repair_wav_header(&p).unwrap());
        assert!((wav_duration_sec(&p) - 2.0).abs() < 0.01);
        // Second run: already consistent, untouched.
        assert!(!repair_wav_header(&p).unwrap());
    }

    #[test]
    fn single_segment_stays_in_place() {
        let d = tmp_dir("single");
        let p = d.join("system.wav");
        write_wav(&p, 1.0, 5);
        let segs = vec![Segment { path: p.clone(), offset_ms: 0 }];
        let covered = assemble(&segs, &p).unwrap().unwrap();
        assert!((covered - 1.0).abs() < 0.01);
        assert!((wav_duration_sec(&p) - 1.0).abs() < 0.01);
    }

    #[test]
    fn stitches_segments_with_silence_gap() {
        let d = tmp_dir("stitch");
        let p0 = d.join("system.wav");
        let p1 = d.join("system_part01.wav");
        write_wav(&p0, 1.0, 7);
        break_header(&p0); // the first segment died without finalizing
        write_wav(&p1, 1.0, 9);
        let segs = vec![
            Segment { path: p0.clone(), offset_ms: 0 },
            Segment { path: p1.clone(), offset_ms: 3_000 },
        ];
        let covered = assemble(&segs, &p0).unwrap().unwrap();
        assert!((covered - 2.0).abs() < 0.01);
        // 0-1 s audio, 1-3 s silence, 3-4 s audio.
        assert!((wav_duration_sec(&p0) - 4.0).abs() < 0.01);
        assert!(!p1.exists());
        let mut r = hound::WavReader::open(&p0).unwrap();
        let s: Vec<i16> = r.samples::<i16>().map(|x| x.unwrap()).collect();
        let at = |sec: f64| s[(sec * 48_000.0) as usize * 2];
        assert_eq!(at(0.5), 7);
        assert_eq!(at(2.0), 0);
        assert_eq!(at(3.5), 9);
    }

    #[test]
    fn overlapping_segment_drops_head() {
        let d = tmp_dir("overlap");
        let p0 = d.join("system.wav");
        let p1 = d.join("system_part01.wav");
        write_wav(&p0, 2.0, 1);
        write_wav(&p1, 2.0, 2);
        let segs = vec![
            Segment { path: p0.clone(), offset_ms: 0 },
            Segment { path: p1.clone(), offset_ms: 1_500 },
        ];
        assemble(&segs, &p0).unwrap().unwrap();
        // The track never gets longer than the timeline: 1.5 s + 2 s.
        assert!((wav_duration_sec(&p0) - 3.5).abs() < 0.01);
    }

    /// Real-world check on a WAV left behind by the old helper:
    /// LAVOX_REPAIR_SAMPLE=/path/copy.wav cargo test --lib real_sample -- --ignored
    #[test]
    #[ignore]
    fn real_sample() {
        let p = PathBuf::from(std::env::var("LAVOX_REPAIR_SAMPLE").unwrap());
        let before = wav_duration_sec(&p);
        let repaired = repair_wav_header(&p).unwrap();
        let after = wav_duration_sec(&p);
        eprintln!("before={before:.2}s repaired={repaired} after={after:.2}s");
        assert!(after > 1.0);
    }

    #[test]
    fn no_usable_audio_returns_none() {
        let d = tmp_dir("empty");
        let p = d.join("system.wav");
        std::fs::write(&p, b"RIFF\0\0\0\0WAVE").unwrap();
        let segs = vec![Segment { path: p.clone(), offset_ms: 0 }];
        assert!(assemble(&segs, &p).unwrap().is_none());
    }
}

/// Diagnostics without creating a meeting: creating the flag file
/// `~/Library/Application Support/live.plansmart.hangar/syscap_selftest`
/// makes the app run the helper for 8 s into `$TMPDIR/lavox-syscap-selftest.wav`
/// (stderr + stdout in `lavox-syscap-selftest.log` next to it). The helper runs
/// as the app's child, so it is tested with the app's own permissions.
/// Nothing is transcribed or stored in the memory.
pub(crate) fn start_selftest_watcher(helper: PathBuf) {
    std::thread::spawn(move || {
        let home = std::env::var("HOME").unwrap_or_default();
        let flag = PathBuf::from(home)
            .join("Library/Application Support/live.plansmart.hangar/syscap_selftest");
        loop {
            std::thread::sleep(Duration::from_secs(3));
            if !flag.exists() {
                continue;
            }
            let args = std::fs::read_to_string(&flag).unwrap_or_default();
            let _ = std::fs::remove_file(&flag);
            let out = std::env::temp_dir().join("lavox-syscap-selftest.wav");
            let log = std::env::temp_dir().join("lavox-syscap-selftest.log");
            let _ = std::fs::remove_file(&out);
            let Ok(log_file) = std::fs::File::create(&log) else { continue };
            let mut cmd = Command::new(&helper);
            cmd.arg(&out);
            for a in args.split_whitespace() {
                cmd.arg(a); // e.g. "--engine sck" to compare engines
            }
            let child = cmd
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::from(log_file))
                .spawn();
            let Ok(mut child) = child else { continue };
            let stdout = child.stdout.take();
            std::thread::sleep(Duration::from_secs(8));
            drop(child.stdin.take()); // stdin EOF = stop
            let _ = child.wait();
            if let Some(o) = stdout {
                let lines: Vec<String> = BufReader::new(o).lines().map_while(Result::ok).collect();
                if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(&log) {
                    use std::io::Write;
                    let _ = writeln!(f, "STDOUT: {}", lines.join(" | "));
                }
            }
            crate::dbg("SYSCAP_SELFTEST done");
        }
    });
}
