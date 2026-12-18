// syscap: system-audio (and optionally screen) capture helper.
//
// Audio engine (2026-12): a Core Audio process tap (macOS 14.2+). It does not
// depend on ScreenCaptureKit, so an SCK stream that macOS stops mid-meeting no
// longer cuts the other participants' audio (this happened in 37 of 68 real
// meetings). SCK is still used for the optional screen video, and as the
// fallback audio engine (older macOS, tap creation failure, permission denied).
//
// Usage:       syscap <out.wav> [--video <out.mov>] [--display N]
//                     [--engine tap|sck] [--exclude-pid PID]
//              syscap --watch-mic     meeting detection: one "MIC [...]" JSON
//                                     line whenever the set of processes using
//                                     the microphone changes
//              syscap --tcc-status    prints the audio-capture permission state
//              syscap --tcc-request   asks for it if undetermined (app start)
// Shutdown:    SIGTERM/SIGINT OR closing stdin (that's what the Rust side does).
// Output:      "ENGINE tap|sck", then "READY" once the first audio buffer is
//              written, "DONE <path>" on successful finalization.
// Exit code:   0 = ok · 2 = no permission / startup error
//              3 = capture stopped by the system mid-recording (the WAV is
//                  finalized first; the parent starts a new segment)
//
// IMPORTANT (TCC): permissions are bound to the PARENT app (Lavox Hub), thanks
// to the stable codesign cert they survive across builds. The tap needs the
// "System Audio Recording" permission (NSAudioCaptureUsageDescription in the
// app's Info.plist); SCK needs Screen Recording.
//
// Compilation: handled automatically by src-tauri/build.rs (mtime-based rebuild).

import Foundation
import ScreenCaptureKit
import AVFoundation
import CoreMedia
import CoreAudio
import AudioToolbox

// MARK: - small utilities

func logErr(_ s: String) {
    FileHandle.standardError.write((s + "\n").data(using: .utf8)!)
}

func say(_ s: String) {
    print(s)
    fflush(stdout)
}

struct CAError: Error, CustomStringConvertible {
    let what: String
    let status: OSStatus
    var description: String { "\(what) failed (OSStatus \(status) '\(fourCC(status))')" }
}

func fourCC(_ v: OSStatus) -> String {
    let n = UInt32(bitPattern: v)
    let bytes = [24, 16, 8, 0].map { UInt8((n >> UInt32($0)) & 0xFF) }
    if bytes.allSatisfy({ $0 >= 32 && $0 < 127 }) {
        return String(bytes: bytes, encoding: .ascii) ?? "\(v)"
    }
    return "\(v)"
}

func propAddr(_ sel: AudioObjectPropertySelector,
              _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func caGet<T>(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ initial: T) throws -> T {
    var addr = propAddr(sel)
    var size = UInt32(MemoryLayout<T>.size)
    var value = initial
    let st = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, $0) }
    guard st == noErr else { throw CAError(what: "get '\(fourCC(OSStatus(bitPattern: sel)))'", status: st) }
    return value
}

func caGetString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) throws -> String {
    var addr = propAddr(sel)
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var cf: Unmanaged<CFString>? = nil
    let st = withUnsafeMutablePointer(to: &cf) { AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, $0) }
    guard st == noErr, let s = cf?.takeRetainedValue() else {
        throw CAError(what: "get string '\(fourCC(OSStatus(bitPattern: sel)))'", status: st)
    }
    return s as String
}

let systemObject = AudioObjectID(kAudioObjectSystemObject)

func defaultOutputDevice() throws -> AudioObjectID {
    try caGet(systemObject, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(kAudioObjectUnknown))
}

func deviceIsAlive(_ dev: AudioObjectID) -> Bool {
    ((try? caGet(dev, kAudioDevicePropertyDeviceIsAlive, UInt32(0))) ?? 0) != 0
}

/// Core Audio's process object for a PID (nil if that process has no audio client yet).
func processObject(pid: pid_t) -> AudioObjectID? {
    var addr = propAddr(kAudioHardwarePropertyTranslatePIDToProcessObject)
    var p = pid
    var obj = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    let st = AudioObjectGetPropertyData(systemObject, &addr, UInt32(MemoryLayout<pid_t>.size), &p, &size, &obj)
    return (st == noErr && obj != kAudioObjectUnknown) ? obj : nil
}

func audioProcessList() -> [AudioObjectID] {
    var addr = propAddr(kAudioHardwarePropertyProcessObjectList)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(systemObject, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    let st = ids.withUnsafeMutableBufferPointer { AudioObjectGetPropertyData(systemObject, &addr, 0, nil, &size, $0.baseAddress!) }
    guard st == noErr else { return [] }
    return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
}

func hostTicksToSeconds(_ ticks: UInt64) -> Double {
    var tb = mach_timebase_info_data_t()
    mach_timebase_info(&tb)
    return Double(ticks) * Double(tb.numer) / Double(tb.denom) / 1_000_000_000
}

// MARK: - TCC (private SPI, the same one AudioCap uses; a personal tool, not App Store)

enum AudioCaptureTCC {
    private static let handle = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)
    private static let service = "kTCCServiceAudioCapture" as CFString

    /// 0 = authorized, 1 = denied, 2 = not determined, -1 = SPI unavailable.
    static func preflight() -> Int {
        typealias Fn = @convention(c) (CFString, CFDictionary?) -> Int
        guard let handle, let sym = dlsym(handle, "TCCAccessPreflight") else { return -1 }
        return unsafeBitCast(sym, to: Fn.self)(service, nil)
    }

    /// Shows the system prompt (attributed to the responsible app, Lavox Hub).
    static func request(_ done: @escaping (Bool) -> Void) {
        typealias Fn = @convention(c) (CFString, CFDictionary?, @escaping @convention(block) (Bool) -> Void) -> Void
        guard let handle, let sym = dlsym(handle, "TCCAccessRequest") else { done(false); return }
        unsafeBitCast(sym, to: Fn.self)(service, nil, done)
    }
}

// MARK: - WAV sink (fixed 48 kHz stereo 16-bit file, any input format)

/// Writes audio into one WAV with a FIXED format, whatever the source does
/// (AirPods in headset mode switch the output to 16/24 kHz mid-meeting).
/// Discontinuities (engine rebuild, IO stall) are filled with silence based on
/// host time, so the track stays time-aligned with the microphone.
final class WavSink {
    let url: URL
    static let rate = 48000.0
    let procFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: WavSink.rate,
                                   channels: 2, interleaved: false)!
    private var file: AVAudioFile?
    private var converter: AVAudioConverter?
    private var converterSource: AVAudioFormat?
    private var lastEndHost: Double = 0   // seconds, end of the last written buffer
    private(set) var framesWritten: Int64 = 0
    private(set) var gapFrames: Int64 = 0
    private var closed = false

    init(url: URL) { self.url = url }

    /// Tap engine: the file's time zero is the moment capture started, not the
    /// first buffer. Prints READY (the parent aligns the segment to it).
    func begin(atHostSeconds h: Double) {
        guard file == nil else { return }
        do {
            try openFile()
            lastEndHost = h
        } catch {
            logErr("ERR open: \(error)")
        }
    }

    private func openFile() throws {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: WavSink.rate,
            AVNumberOfChannelsKey: 2,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]
        file = try AVAudioFile(forWriting: url, settings: settings,
                               commonFormat: .pcmFormatFloat32, interleaved: false)
        say("READY")
    }

    /// Must be called on one serial queue.
    func append(_ buf: AVAudioPCMBuffer, hostSeconds: Double?) {
        guard !closed, buf.frameLength > 0 else { return }
        do {
            if file == nil {
                try openFile()
            }
            let srcRate = buf.format.sampleRate
            if let h = hostSeconds {
                if lastEndHost > 0 {
                    let gap = h - lastEndHost
                    if gap > 0.25 && gap < 6 * 3600 {
                        try writeSilence(seconds: gap)
                        logErr("GAP filled \(String(format: "%.2f", gap)) s")
                    }
                }
                lastEndHost = h + Double(buf.frameLength) / srcRate
            }
            try write(convert(buf))
        } catch {
            logErr("ERR write: \(error)")
        }
    }

    /// Silence for a stretch where no audio arrived at all (rebuild, stall).
    func padSilence(untilHostSeconds h: Double) {
        guard !closed, file != nil, lastEndHost > 0 else { return }
        let gap = h - lastEndHost
        guard gap > 0.25 else { return }
        do {
            try writeSilence(seconds: gap)
            lastEndHost = h
            logErr("GAP padded \(String(format: "%.2f", gap)) s")
        } catch {
            logErr("ERR pad: \(error)")
        }
    }

    private func convert(_ buf: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer {
        if buf.format == procFormat { return buf }
        if converter == nil || converterSource != buf.format {
            converter = AVAudioConverter(from: buf.format, to: procFormat)
            converterSource = buf.format
            logErr("FORMAT \(buf.format.sampleRate) Hz \(buf.format.channelCount) ch interleaved=\(buf.format.isInterleaved) -> 48000 Hz 2 ch")
        }
        guard let converter else { throw CAError(what: "AVAudioConverter", status: -1) }
        let cap = AVAudioFrameCount(Double(buf.frameLength) * WavSink.rate / buf.format.sampleRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: procFormat, frameCapacity: cap) else {
            throw CAError(what: "out buffer", status: -1)
        }
        var fed = false
        var err: NSError?
        let st = converter.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buf
        }
        if st == .error { throw err ?? CAError(what: "convert", status: -1) }
        return out
    }

    private func write(_ buf: AVAudioPCMBuffer) throws {
        guard let file, buf.frameLength > 0 else { return }
        try file.write(from: buf)
        framesWritten += Int64(buf.frameLength)
    }

    private func writeSilence(seconds: Double) throws {
        var remaining = Int64(seconds * WavSink.rate)
        gapFrames += remaining
        let chunk: AVAudioFrameCount = 48000
        guard let z = AVAudioPCMBuffer(pcmFormat: procFormat, frameCapacity: chunk) else { return }
        while remaining > 0 {
            let n = AVAudioFrameCount(min(Int64(chunk), remaining))
            z.frameLength = n
            for ch in 0..<Int(procFormat.channelCount) {
                memset(z.floatChannelData![ch], 0, Int(n) * MemoryLayout<Float>.size)
            }
            try write(z)
            remaining -= Int64(n)
        }
    }

    func close() {
        closed = true
        file = nil // AVAudioFile dealloc = finalize the RIFF header
    }
}

// MARK: - Core Audio tap engine

@available(macOS 14.2, *)
final class TapEngine {
    private let sink: WavSink
    private let exclude: [AudioObjectID]
    private let io = DispatchQueue(label: "syscap.tap.io", qos: .userInitiated)
    private let ctl = DispatchQueue(label: "syscap.tap.ctl")
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var tapUID = ""
    private var aggID = AudioObjectID(kAudioObjectUnknown)
    private var clockDevice = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private var srcFormat: AVAudioFormat?
    /// Rate the clock device really runs at. Bluetooth headphones in call mode
    /// (AirPods + mic) drop to 24/16 kHz while the tap format still says 48 kHz;
    /// trusting the tap format wrote double-speed audio. (2026-12-18)
    private var clockRate: Double = 0
    /// Set on `io` when the delivered frame rate disagrees with srcFormat.
    private var measuredRate: Double = 0
    private var measStartHost: Double = 0
    private var measFrames: Double = 0
    private var measExpectHost: Double = 0   // where the next buffer should start
    private var measSuspect: Double = 0      // mismatch seen once, waiting for a second
    private var rateOverride: Double = 0
    private var lastIO = Date.distantPast
    private var running = false
    private var failures = 0
    private var rebuilds = 0
    private var timer: DispatchSourceTimer?

    init(sink: WavSink, exclude: [AudioObjectID]) {
        self.sink = sink
        self.exclude = exclude
    }

    func start() throws {
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: exclude)
        desc.uuid = UUID()
        desc.name = "Lavox system audio"
        desc.isPrivate = true
        desc.muteBehavior = .unmuted
        var tap = AudioObjectID(kAudioObjectUnknown)
        let st = AudioHardwareCreateProcessTap(desc, &tap)
        guard st == noErr, tap != kAudioObjectUnknown else { throw CAError(what: "AudioHardwareCreateProcessTap", status: st) }
        tapID = tap
        tapUID = desc.uuid.uuidString
        try ctl.sync { try buildAggregate() }
        let t0 = hostTicksToSeconds(mach_absolute_time())
        io.sync { sink.begin(atHostSeconds: t0) }
        running = true
        let t = DispatchSource.makeTimerSource(queue: ctl)
        t.schedule(deadline: .now() + 2, repeating: 1)
        t.setEventHandler { [weak self] in self?.watchdog() }
        t.resume()
        timer = t
    }

    /// Aggregate device = tap + the current default output as clock source.
    /// Called on `ctl`.
    private func buildAggregate() throws {
        let out = try defaultOutputDevice()
        let outUID = try caGetString(out, kAudioDevicePropertyDeviceUID)
        let dict: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Lavox system audio tap",
            kAudioAggregateDeviceUIDKey: "live.plansmart.lavox.tap.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: outUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            // false: run continuously on the output's clock, silence included.
            // (true = IO starts only once a tapped process plays audio, so the
            // file would begin at the first sound, misaligned with the mic.)
            kAudioAggregateDeviceTapAutoStartKey: false,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: tapUID]],
        ]
        var agg = AudioObjectID(kAudioObjectUnknown)
        var st = AudioHardwareCreateAggregateDevice(dict as CFDictionary, &agg)
        guard st == noErr, agg != kAudioObjectUnknown else { throw CAError(what: "AudioHardwareCreateAggregateDevice", status: st) }

        var asbd = try caGet(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())
        let outRate = (try? caGet(out, kAudioDevicePropertyNominalSampleRate, Float64(0))) ?? 0
        let tapRate = asbd.mSampleRate
        if rateOverride > 0 {
            asbd.mSampleRate = rateOverride
        } else if outRate > 0 && abs(outRate - asbd.mSampleRate) > 1 {
            asbd.mSampleRate = outRate
        }
        if asbd.mSampleRate != tapRate {
            logErr("RATE tap format says \(tapRate) Hz, clock \(outRate) Hz, measured \(rateOverride) Hz -> using \(asbd.mSampleRate) Hz")
        }
        clockRate = outRate
        io.sync { measuredRate = 0; measStartHost = 0; measFrames = 0; measExpectHost = 0; measSuspect = 0 }
        guard let fmt = AVAudioFormat(streamDescription: &asbd) else {
            AudioHardwareDestroyAggregateDevice(agg)
            throw CAError(what: "tap format", status: -1)
        }
        srcFormat = fmt

        var pid: AudioDeviceIOProcID?
        st = AudioDeviceCreateIOProcIDWithBlock(&pid, agg, io) { [weak self] _, inInput, inTime, _, _ in
            self?.handle(inInput, inTime)
        }
        guard st == noErr, let pid else {
            AudioHardwareDestroyAggregateDevice(agg)
            throw CAError(what: "AudioDeviceCreateIOProcIDWithBlock", status: st)
        }
        st = AudioDeviceStart(agg, pid)
        guard st == noErr else {
            AudioDeviceDestroyIOProcID(agg, pid)
            AudioHardwareDestroyAggregateDevice(agg)
            throw CAError(what: "AudioDeviceStart", status: st)
        }
        aggID = agg
        procID = pid
        clockDevice = out
        lastIO = Date()
        let name = (try? caGetString(out, kAudioObjectPropertyName)) ?? "?"
        logErr("TAP aggregate up: clock=\(name) format=\(fmt.sampleRate) Hz \(fmt.channelCount) ch")
    }

    /// Called on `ctl`.
    private func teardownAggregate() {
        if aggID != kAudioObjectUnknown {
            if let procID {
                AudioDeviceStop(aggID, procID)
                AudioDeviceDestroyIOProcID(aggID, procID)
            }
            AudioHardwareDestroyAggregateDevice(aggID)
        }
        procID = nil
        aggID = AudioObjectID(kAudioObjectUnknown)
        clockDevice = AudioObjectID(kAudioObjectUnknown)
    }

    private func handle(_ inInput: UnsafePointer<AudioBufferList>, _ inTime: UnsafePointer<AudioTimeStamp>) {
        guard let fmt = srcFormat,
              let buf = AVAudioPCMBuffer(pcmFormat: fmt, bufferListNoCopy: inInput, deallocator: nil),
              buf.frameLength > 0 else { return }
        let t = inTime.pointee
        let host: Double? = (t.mFlags.contains(.hostTimeValid)) ? hostTicksToSeconds(t.mHostTime) : nil
        if let h = host { checkRate(fmt.sampleRate, frames: Double(buf.frameLength), host: h) }
        sink.append(buf, hostSeconds: host)
        lastIO = Date()
    }

    /// On `io`: compare delivered frames against the host clock (backstop for
    /// devices whose nominal rate does not reveal the real one).
    /// A stall (no buffers for a while) is NOT a rate change: a window with a
    /// gap is thrown away, and a mismatch must show up in two windows in a row
    /// (2026-12-18: a 2 s stall at start read as 22050 Hz and forced 2 rebuilds).
    private func checkRate(_ rate: Double, frames: Double, host: Double) {
        let gap = measExpectHost > 0 && abs(host - measExpectHost) > 0.1
        measExpectHost = host + frames / rate
        if measStartHost == 0 || gap {
            measStartHost = host; measFrames = frames
            return
        }
        // frames counted up to the START of this buffer
        let dt = host - measStartHost
        if dt >= 4 {
            let measured = measFrames / dt
            if abs(measured - rate) / rate > 0.15 {
                let std: [Double] = [8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000]
                let snapped = std.min(by: { abs($0 - measured) < abs($1 - measured) }) ?? measured
                if measSuspect == snapped { measuredRate = snapped } else { measSuspect = snapped }
            } else {
                measSuspect = 0
            }
            measStartHost = host
            measFrames = 0
        }
        measFrames += frames
    }

    /// Called on `ctl` every second: rebuild when the clock device vanished
    /// (AirPods disconnected) or the default output moved, or IO stalled.
    private func watchdog() {
        guard running else { return }
        let current = (try? defaultOutputDevice()) ?? AudioObjectID(kAudioObjectUnknown)
        let stalled = Date().timeIntervalSince(lastIO) > 2.0
        let clockGone = clockDevice == kAudioObjectUnknown || !deviceIsAlive(clockDevice)
        let moved = current != kAudioObjectUnknown && current != clockDevice
        let nowRate = clockGone ? 0 : ((try? caGet(clockDevice, kAudioDevicePropertyNominalSampleRate, Float64(0))) ?? 0)
        let rateMoved = nowRate > 0 && clockRate > 0 && abs(nowRate - clockRate) > 1
        let measured = io.sync { measuredRate }
        let rateWrong = measured > 0
        guard stalled || clockGone || moved || rateMoved || rateWrong else { failures = 0; return }
        if moved || clockGone || rateMoved { rateOverride = 0 }
        if rateWrong && !moved && !clockGone && !rateMoved { rateOverride = measured }
        let why = stalled ? "io stalled" : (clockGone ? "clock device gone" : (moved ? "default output changed"
            : (rateMoved ? "clock rate \(clockRate) -> \(nowRate) Hz" : "delivered rate \(measured) Hz")))
        teardownAggregate()
        io.sync { sink.padSilence(untilHostSeconds: hostTicksToSeconds(mach_absolute_time())) }
        do {
            try buildAggregate()
            rebuilds += 1
            failures = 0
            logErr("TAP rebuilt (\(why)), rebuild #\(rebuilds)")
        } catch {
            failures += 1
            logErr("ERR tap rebuild (\(why)) #\(failures): \(error)")
            if failures >= 10 {
                // Give up in-process; the parent supervisor starts a new segment.
                stopAll()
                say("STOPPED tap")
                exit(3)
            }
        }
    }

    /// Stops IO, finalizes the WAV. Safe from any queue except `ctl`/`io`.
    func stop() {
        ctl.sync { stopAll() }
    }

    private func stopAll() {
        running = false
        timer?.cancel()
        timer = nil
        teardownAggregate()
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
        }
        io.sync {
            sink.padSilence(untilHostSeconds: hostTicksToSeconds(mach_absolute_time()))
            sink.close()
            logErr("TAP closed: \(sink.framesWritten) frames (\(String(format: "%.1f", Double(sink.framesWritten) / WavSink.rate)) s), silence-filled \(String(format: "%.1f", Double(sink.gapFrames) / WavSink.rate)) s, rebuilds \(rebuilds)")
        }
    }
}

// MARK: - ScreenCaptureKit (video; fallback audio engine)

final class SCKOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    /// nil = this stream only feeds the .mov (the tap writes the WAV).
    let sink: WavSink?
    private let lock = NSLock()
    private var videoCount = 0
    private var audioCount = 0

    init(sink: WavSink?) { self.sink = sink }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        // Video frames are dropped here; the .mov is written by SCRecordingOutput.
        if type == .screen {
            videoCount += 1
            return
        }
        audioCount += 1
        guard let sink, type == .audio, sb.isValid, sb.numSamples > 0,
              let fmtDesc = sb.formatDescription else { return }
        let fmt = AVAudioFormat(cmAudioFormatDescription: fmtDesc)
        let frames = AVAudioFrameCount(sb.numSamples)
        guard let pcm = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: frames) else { return }
        pcm.frameLength = frames
        do {
            try sb.copyPCMData(fromRange: 0..<Int(frames), into: pcm.mutableAudioBufferList)
        } catch {
            logErr("ERR sck copy: \(error)")
            return
        }
        lock.lock()
        sink.append(pcm, hostSeconds: nil)
        lock.unlock()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        // The system ended the capture (display sleep, screen lock, the user
        // stopping it from the menu bar indicator, a media-server reset...).
        let ns = error as NSError
        logErr("ERR stream stopped: domain=\(ns.domain) code=\(ns.code) \(ns.localizedDescription) audioBuffers=\(audioCount) videoFrames=\(videoCount)")
        if let sink {
            // SCK is the audio engine: finalize the WAV and let the parent
            // restart a new segment (exit 3, distinct from 2 = startup failure).
            lock.lock()
            sink.close()
            lock.unlock()
            say("STOPPED \(ns.code)")
            exit(3)
        } else {
            // Only the video died; the tap keeps recording the audio.
            say("VIDEO_STOPPED \(ns.code)")
        }
    }

    func close() {
        lock.lock()
        sink?.close()
        lock.unlock()
    }
}

/// Starts SCK. `sink` nil = video only (the audio comes from the tap).
func startSCK(output: SCKOutput, displayIndex: Int, videoURL: URL?) async throws -> SCStream {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    let display: SCDisplay
    if displayIndex >= 0 && displayIndex < content.displays.count {
        display = content.displays[displayIndex]
    } else if let first = content.displays.first {
        display = first
    } else {
        logErr("NO_DISPLAY")
        exit(2)
    }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let cfg = SCStreamConfiguration()
    cfg.capturesAudio = true
    cfg.excludesCurrentProcessAudio = true
    // CRITICAL: sampleRate/channelCount must be explicit, the default 0
    // silently disables audio.
    cfg.sampleRate = 48000
    cfg.channelCount = 2
    if videoURL != nil {
        // VIDEO MODE: real resolution (max 1920 wide), 20 fps, with cursor.
        let scale = 2.0
        let pw = Double(display.width) * scale
        let ph = Double(display.height) * scale
        let downscale = min(1.0, 1920.0 / pw)
        cfg.width = Int(pw * downscale)
        cfg.height = Int(ph * downscale)
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 20)
        cfg.showsCursor = true
        cfg.queueDepth = 6
    } else {
        // AUDIO-ONLY MODE: minimal video config, the audio pipeline needs a
        // live video output to work (an SCK quirk).
        cfg.width = 64
        cfg.height = 36
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        cfg.queueDepth = 5
    }
    let stream = SCStream(filter: filter, configuration: cfg, delegate: output)
    try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: DispatchQueue(label: "syscap.audio"))
    try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue(label: "syscap.video"))
    if let videoURL {
        guard #available(macOS 15.0, *) else {
            logErr("VIDEO_NEEDS_MACOS15")
            exit(2)
        }
        let recCfg = SCRecordingOutputConfiguration()
        recCfg.outputURL = videoURL
        recCfg.outputFileType = .mov
        recCfg.videoCodecType = .h264
        let recOut = SCRecordingOutput(configuration: recCfg, delegate: RecordingDelegate.shared)
        try stream.addRecordingOutput(recOut)
    }
    try await stream.startCapture()
    return stream
}

/// SCRecordingOutput delegate, error reporting (finalization happens at stopCapture).
@available(macOS 15.0, *)
final class RecordingDelegate: NSObject, SCRecordingOutputDelegate {
    static let shared = RecordingDelegate()
    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
        logErr("ERR recording: \(error)")
    }
}

// MARK: - microphone watch (meeting detection)

/// Prints `MIC [{"pid":..,"bundle":"..","in":true,"out":true}]` whenever the
/// set of processes with a running input (microphone) or output stream changes.
/// Platform independent: Teams (app or web), Zoom, Meet, Slack huddles all open
/// the microphone; the output flag keeps a muted participant "in the call".
@available(macOS 14.2, *)
func watchMic() -> Never {
    var last = ""
    while true {
        var entries: [(pid: Int32, bundle: String, inp: Bool, out: Bool)] = []
        for obj in audioProcessList() {
            let inp = ((try? caGet(obj, kAudioProcessPropertyIsRunningInput, UInt32(0))) ?? 0) != 0
            let out = ((try? caGet(obj, kAudioProcessPropertyIsRunningOutput, UInt32(0))) ?? 0) != 0
            guard inp || out else { continue }
            let pid = (try? caGet(obj, kAudioProcessPropertyPID, pid_t(-1))) ?? -1
            let bundle = (try? caGetString(obj, kAudioProcessPropertyBundleID)) ?? ""
            entries.append((pid, bundle, inp, out))
        }
        entries.sort { $0.pid < $1.pid }
        let json = "[" + entries.map { e in
            let b = e.bundle.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
            return "{\"pid\":\(e.pid),\"bundle\":\"\(b)\",\"in\":\(e.inp),\"out\":\(e.out)}"
        }.joined(separator: ",") + "]"
        if json != last {
            say("MIC \(json)")
            last = json
        }
        Thread.sleep(forTimeInterval: 1.5)
        // Parent gone (reparented to launchd) → stop.
        if getppid() == 1 { exit(0) }
    }
}

// MARK: - main

/// Guarantees single execution (for the signal + stdin EOF race).
final class OnceFlag: @unchecked Sendable {
    private var done = false
    private let lock = NSLock()
    func take() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

func argValue(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

@main
struct SysCap {
    static func main() async {
        let args = CommandLine.arguments
        if args.contains("--tcc-status") {
            say("TCC \(AudioCaptureTCC.preflight())")
            exit(0)
        }
        if args.contains("--tcc-request") {
            // Asked once at app start, so the prompt never lands mid-meeting.
            let st = AudioCaptureTCC.preflight()
            guard st == 2 else { say("TCC \(st)"); exit(0) }
            let granted: Bool = await withCheckedContinuation { cont in
                AudioCaptureTCC.request { cont.resume(returning: $0) }
            }
            say("TCC \(granted ? 0 : 1)")
            exit(0)
        }
        if args.contains("--watch-mic") {
            if #available(macOS 14.2, *) { watchMic() }
            logErr("MIC_WATCH_NEEDS_MACOS14_2")
            exit(2)
        }
        guard args.count >= 2, !args[1].hasPrefix("--") else {
            logErr("usage: syscap <out.wav> [--video <out.mov>] [--display N] [--engine tap|sck] [--exclude-pid PID]")
            exit(1)
        }
        let url = URL(fileURLWithPath: args[1])
        let videoURL = argValue("--video").map { URL(fileURLWithPath: $0) }
        let displayIndex = argValue("--display").flatMap { Int($0) } ?? 0
        let wantEngine = argValue("--engine") ?? "tap"
        // Exclude the parent app's own sounds (and this helper) from the tap.
        var excludePIDs: [pid_t] = [getpid(), getppid()]
        if let p = argValue("--exclude-pid").flatMap({ pid_t($0) }) { excludePIDs.append(p) }

        let sink = WavSink(url: url)
        var tap: AnyObject? = nil
        var engine = "sck"

        if wantEngine == "tap", #available(macOS 14.2, *) {
            let tcc = AudioCaptureTCC.preflight()
            logErr("TCC audio-capture preflight = \(tcc)")
            if tcc == 1 || tcc == 2 {
                // Not granted (yet): an unauthorized tap records silence, so this
                // segment uses SCK. The app asks for the permission at startup
                // (--tcc-request); the next segment / meeting uses the tap.
                logErr("TAP skipped: System Audio Recording permission \(tcc == 1 ? "denied" : "not granted yet"), using SCK")
            } else {
                let excl = excludePIDs.compactMap { processObject(pid: $0) }
                let e = TapEngine(sink: sink, exclude: excl)
                do {
                    try e.start()
                    tap = e
                    engine = "tap"
                } catch {
                    logErr("TAP start failed, falling back to SCK: \(error)")
                }
            }
        }
        say("ENGINE \(engine)")

        // SCK: always for video; for audio only when the tap is not running.
        let sckOut = SCKOutput(sink: engine == "tap" ? nil : sink)
        var stream: SCStream? = nil
        if videoURL != nil || engine == "sck" {
            do {
                stream = try await startSCK(output: sckOut, displayIndex: displayIndex, videoURL: videoURL)
            } catch {
                logErr("TCC_OR_START_ERR: \(error)")
                if engine == "sck" { exit(2) }
                // The tap records the audio; only the video is missing.
                say("VIDEO_FAILED")
            }
        }

        let stopOnce = OnceFlag()
        let hasVideo = stream != nil && videoURL != nil
        let tapRef = tap
        let streamRef = stream
        let shutdown: @Sendable () -> Void = {
            guard stopOnce.take() else { return }
            Task {
                if let streamRef { try? await streamRef.stopCapture() }
                if #available(macOS 14.2, *), let e = tapRef as? TapEngine { e.stop() }
                sckOut.close()
                // The .mov moov-atom finalization needs some time, otherwise a
                // truncated file (with a wrong duration) is left behind.
                if hasVideo { try? await Task.sleep(nanoseconds: 1_200_000_000) }
                say("DONE \(url.path)")
                exit(0)
            }
        }

        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global())
        sigTerm.setEventHandler(handler: shutdown)
        sigTerm.resume()
        let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: DispatchQueue.global())
        sigInt.setEventHandler(handler: shutdown)
        sigInt.resume()

        DispatchQueue.global().async {
            // Blocking read: if the parent closes stdin (or dies), EOF arrives.
            _ = FileHandle.standardInput.readDataToEndOfFile()
            shutdown()
        }

        while true {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
    }
}
