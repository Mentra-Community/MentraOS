import AVFoundation
import AzureCommunicationCalling
import Foundation
import GlassesMedia

/// What the microphone producers read off the session queue: the BLE LC3 push on the JavaScript
/// thread, the WebRTC audio thread, the phone microphone's tap. The session queue can be blocked
/// for seconds by an ACS mute round trip, so PCM never waits on it; these few flags are the whole
/// of what PCM needs to know, behind one lock. Mirrors Android's atomics in `AcsMeetingSession`.
final class UplinkGate {
    private let lock = NSLock()
    private var chain: PcmUplinkChain?
    private var generation: UInt64?
    private var diagnostics: AcsAudioDiagnostics?
    private var outgoingReady = false
    private var externalPcm = false
    private var callLive = false
    private var muted = false

    /// Publish this call's chain. A call that starts muted starts with a muted chain.
    func attach(chain: PcmUplinkChain, generation: UInt64, diagnostics: AcsAudioDiagnostics) {
        lock.lock()
        self.chain?.reset()
        self.chain = chain
        self.generation = generation
        self.diagnostics = diagnostics
        let muted = muted
        lock.unlock()
        if muted { chain.mute() }
    }

    /// Drop buffered voice and stop accepting any, until the next call attaches.
    func detach() {
        lock.lock()
        let chain = chain
        self.chain = nil
        generation = nil
        diagnostics = nil
        outgoingReady = false
        externalPcm = false
        lock.unlock()
        chain?.reset()
    }

    /// Mute every stage at once, from the caller's thread. The chain's own lock serializes this
    /// against an ingest already in progress, so no word said after the mute reaches the pacer.
    func setMuted(_ next: Bool) {
        lock.lock()
        muted = next
        let chain = chain
        lock.unlock()
        if next { chain?.mute() } else { chain?.unmute() }
    }

    var isMuted: Bool {
        lock.lock()
        defer { lock.unlock() }
        return muted
    }

    func setOutgoingReady(_ ready: Bool) {
        lock.lock()
        outgoingReady = ready
        lock.unlock()
    }

    /// Whether the host is feeding this call's outgoing audio (BLE LC3), rather than the decoded
    /// glasses track. Also a drop gate: a host pushing PCM at a call that takes the relay's audio
    /// would put the same room on the call twice.
    func setExternalPcmEnabled(_ enabled: Bool) {
        lock.lock()
        externalPcm = enabled
        lock.unlock()
    }

    func setCallLive(_ live: Bool) {
        lock.lock()
        callLive = live
        lock.unlock()
    }

    /// The generation a host push may feed, or nil when this call is not taking host PCM.
    func acceptingExternalPcm() -> UInt64? {
        lock.lock()
        defer { lock.unlock() }
        guard externalPcm, callLive else { return nil }
        return generation
    }

    func ingest(_ pcm: Data, sampleRate: Int, channels: Int, generation: UInt64) {
        lock.lock()
        guard self.generation == generation, let chain else {
            lock.unlock()
            return
        }
        let ready = outgoingReady
        let muted = muted
        let diagnostics = diagnostics
        lock.unlock()
        diagnostics?.record("source_pcm", pcm: pcm)
        guard !muted else { diagnostics?.record("user_muted"); return }
        guard ready else { diagnostics?.record("outgoing_not_ready"); return }
        chain.ingest(pcm, sampleRate: sampleRate, channels: channels)
    }
}

/// `UplinkTransport` over ACS's raw outgoing audio stream. Mirrors Android's `AcsUplinkTransport`.
///
/// Every buffer is stamped on the phone's monotonic clock in ACS's 100 ns ticks, because that is
/// the only reference the audio (BLE) and the video (SoftAP) share: submission order says nothing
/// about capture order. `RawOutgoingAudioStream` offers no stream clock to prefer. Whether ACS uses
/// these ticks to lip-sync raw audio at the receiver only a receiver recording answers; a run of
/// zero timestamps is what makes the Teams jitter buffer hold.
final class AcsUplinkTransport: UplinkTransport {
    private let stream: RawOutgoingAudioStream
    private let diagnostics: AcsAudioDiagnostics?
    /// Only the sender's pacing thread calls `send`.
    private var lastTicks: Int64 = 0

    init(stream: RawOutgoingAudioStream, diagnostics: AcsAudioDiagnostics?) {
        self.stream = stream
        self.diagnostics = diagnostics
    }

    func send(_ frame: [Int16], onComplete: @escaping (Error?) -> Void) {
        guard let pcm = Self.monoBuffer(frame, sampleRate: UplinkPacer.rate) else {
            onComplete(AcsMeetingError("could not create outgoing AVAudioPCMBuffer"))
            return
        }
        let buffer = RawAudioBuffer()
        buffer.buffer = pcm
        let ticks = AcsTimestamp.resolve(streamTicks: 0, captureNanos: MonotonicClock.nanos(), lastTicks: lastTicks)
        lastTicks = ticks
        buffer.timestampInTicks = ticks
        let diagnostics = diagnostics
        diagnostics?.record("submitted_pcm", pcm: frame.withUnsafeBufferPointer { Data(buffer: $0) })
        stream.send(buffer: buffer) { error in
            diagnostics?.record(error == nil ? "send_completed" : "send_failed")
            buffer.dispose()
            onComplete(error)
        }
    }

    /// A fresh buffer per submission: ACS reads it after `send` returns.
    static func monoBuffer(_ samples: [Int16], sampleRate: Int) -> AVAudioPCMBuffer? {
        guard !samples.isEmpty,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(sampleRate), channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let destination = buffer.int16ChannelData?[0] else { return nil }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            destination.update(from: source.baseAddress!, count: samples.count)
        }
        return buffer
    }
}
