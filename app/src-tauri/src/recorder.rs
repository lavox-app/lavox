//! Microphone recorder: both timed (M1) and streaming start/stop (M4).

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Names of available input (microphone) devices.
pub fn list_input_devices() -> Result<Vec<String>, String> {
    let host = cpal::default_host();
    let devices = host.input_devices().map_err(|e| e.to_string())?;
    let mut names = Vec::new();
    for d in devices {
        if let Ok(name) = d.name() {
            names.push(name);
        }
    }
    Ok(names)
}

/// Record the default input device for `seconds` and write a 16-bit mono-or-multi
/// WAV to `path`. Returns once recording + encoding finishes.
pub fn record_mic_to_wav(path: &str, seconds: u32) -> Result<(), String> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| "No default input device".to_string())?;
    let supported = device.default_input_config().map_err(|e| e.to_string())?;

    let sample_rate = supported.sample_rate().0;
    let channels = supported.channels();
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();

    let buffer = Arc::new(Mutex::new(Vec::<f32>::new()));
    let buf_cb = buffer.clone();
    let err_fn = |err| eprintln!("input stream error: {err}");

    let stream = match sample_format {
        cpal::SampleFormat::F32 => device.build_input_stream(
            &config,
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                if let Ok(mut b) = buf_cb.lock() {
                    b.extend_from_slice(data);
                }
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::I16 => device.build_input_stream(
            &config,
            move |data: &[i16], _: &cpal::InputCallbackInfo| {
                if let Ok(mut b) = buf_cb.lock() {
                    b.extend(data.iter().map(|&s| s as f32 / i16::MAX as f32));
                }
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::U16 => device.build_input_stream(
            &config,
            move |data: &[u16], _: &cpal::InputCallbackInfo| {
                if let Ok(mut b) = buf_cb.lock() {
                    b.extend(data.iter().map(|&s| (s as f32 / u16::MAX as f32) * 2.0 - 1.0));
                }
            },
            err_fn,
            None,
        ),
        other => return Err(format!("Unsupported sample format: {other:?}")),
    }
    .map_err(|e| e.to_string())?;

    stream.play().map_err(|e| e.to_string())?;
    std::thread::sleep(Duration::from_secs(seconds.max(1) as u64));
    drop(stream);

    let spec = hound::WavSpec {
        channels,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(path, spec).map_err(|e| e.to_string())?;
    let b = buffer.lock().map_err(|e| e.to_string())?;
    for &s in b.iter() {
        let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        writer.write_sample(v).map_err(|e| e.to_string())?;
    }
    writer.finalize().map_err(|e| e.to_string())?;
    Ok(())
}

/// Read access to a running recording, for transcribing while it is spoken.
pub struct Feed {
    buffer: Arc<Mutex<Vec<f32>>>,
    channels: usize,
    pub sample_rate: u32,
    read: usize,
}

impl Feed {
    /// The audio since the previous call, mixed down to mono.
    pub fn next(&mut self) -> Vec<f32> {
        let Ok(b) = self.buffer.lock() else { return Vec::new() };
        let end = b.len() - b.len() % self.channels;
        let out = b[self.read.min(end)..end]
            .chunks_exact(self.channels)
            .map(|f| f.iter().sum::<f32>() / self.channels as f32)
            .collect();
        self.read = end;
        out
    }

    #[cfg(test)]
    pub fn of(samples: Arc<Mutex<Vec<f32>>>, sample_rate: u32) -> Self {
        Self { buffer: samples, channels: 1, sample_rate, read: 0 }
    }
}

pub struct StreamingRecorder {
    stop_flag: Arc<AtomicBool>,
    buffer: Arc<Mutex<Vec<f32>>>,
    sample_rate: u32,
    channels: u16,
    /// Current microphone level (RMS) as f32::to_bits, for the real-time
    /// waveform. The recording callback updates it on every audio chunk.
    level: Arc<AtomicU32>,
    thread: Option<std::thread::JoinHandle<()>>,
}

/// A recording that is thrown away must let go of the microphone as well.
impl Drop for StreamingRecorder {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

impl StreamingRecorder {
    /// Starts recording. If `mic_name` = Some(name), that input device is used
    /// (supplied by the bar's mic picker); otherwise the default one.
    pub fn start(mic_name: Option<String>) -> Result<Self, String> {
        let host = cpal::default_host();
        let device = match mic_name.as_deref() {
            Some(name) if !name.is_empty() => host
                .input_devices()
                .ok()
                .and_then(|mut ds| ds.find(|d| d.name().map(|n| n == name).unwrap_or(false)))
                .or_else(|| host.default_input_device())
                .ok_or_else(|| "No microphone".to_string())?,
            _ => host
                .default_input_device()
                .ok_or_else(|| "No microphone".to_string())?,
        };
        let supported = device.default_input_config().map_err(|e| e.to_string())?;

        let sample_rate = supported.sample_rate().0;
        let channels = supported.channels();
        let config: cpal::StreamConfig = supported.into();

        let buffer = Arc::new(Mutex::new(Vec::<f32>::new()));
        let buf_cb = buffer.clone();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = stop_flag.clone();
        let level = Arc::new(AtomicU32::new(0));
        let level_cb = level.clone();

        let thread = std::thread::spawn(move || {
            let stream = device
                .build_input_stream(
                    &config,
                    move |data: &[f32], _: &cpal::InputCallbackInfo| {
                        if let Ok(mut b) = buf_cb.lock() {
                            b.extend_from_slice(data);
                        }
                        // Current RMS level for the real-time waveform.
                        if !data.is_empty() {
                            let sum: f32 = data.iter().map(|s| s * s).sum();
                            let rms = (sum / data.len() as f32).sqrt();
                            level_cb.store(rms.to_bits(), Ordering::Relaxed);
                        }
                    },
                    |err| eprintln!("stream error: {err}"),
                    None,
                )
                .expect("failed to build input stream");
            stream.play().expect("failed to start stream");

            // a short nap: its length is added to the wait after every dictation
            while !stop_clone.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(10));
            }
            drop(stream);
        });

        Ok(Self {
            stop_flag,
            buffer,
            sample_rate,
            channels,
            level,
            thread: Some(thread),
        })
    }

    /// Shared level-meter handle for the real-time waveform (RMS, 0.0–~1.0).
    pub fn level_handle(&self) -> Arc<AtomicU32> {
        self.level.clone()
    }

    pub fn feed(&self) -> Feed {
        Feed {
            buffer: self.buffer.clone(),
            channels: self.channels.max(1) as usize,
            sample_rate: self.sample_rate,
            read: 0,
        }
    }

    pub fn stop_and_save(mut self, path: &str) -> Result<String, String> {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }

        let spec = hound::WavSpec {
            channels: self.channels,
            sample_rate: self.sample_rate,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).map_err(|e| e.to_string())?;
        let b = self.buffer.lock().map_err(|e| e.to_string())?;
        for &s in b.iter() {
            let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            writer.write_sample(v).map_err(|e| e.to_string())?;
        }
        writer.finalize().map_err(|e| e.to_string())?;
        Ok(path.to_string())
    }
}
