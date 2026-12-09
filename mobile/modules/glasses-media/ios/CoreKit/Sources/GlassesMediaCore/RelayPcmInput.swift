import Foundation

/// Gates the host's microphone pushes by relay attempt, without queueing audio behind network
/// operations. Mirrors Android's `RelayPcmInput.kt`: a late push can reach neither a replacement
/// publisher nor a stopped one.
public final class RelayPcmInput {
    public typealias Sink = (Data, Int, Int) -> Void

    private let lock = NSLock()
    private var attemptId: String?
    private var sink: Sink?

    public init() {}

    public func attach(_ id: String, sink: @escaping Sink) {
        lock.lock()
        defer { lock.unlock() }
        attemptId = id
        self.sink = sink
    }

    /// - Returns: true when the buffer reached this attempt's publisher
    public func push(_ id: String, pcm: Data, sampleRate: Int, channels: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard id == attemptId, !pcm.isEmpty, (8000 ... 192_000).contains(sampleRate), (1 ... 8).contains(channels),
              let sink else { return false }
        sink(pcm, sampleRate, channels)
        return true
    }

    /// Waits for any in-flight push before the owner closes the publisher.
    public func detach() {
        lock.lock()
        defer { lock.unlock() }
        attemptId = nil
        sink = nil
    }
}

/// The audio the managed relay publishes, by where the wearer's voice comes from.
public enum RelayAudioTransport: String, Sendable {
    /// The glasses' own WHIP audio track, decoded on the phone. Arrives at the decoder's pace.
    case whip
    /// BLE LC3 decoded by the Bluetooth SDK and pushed by the host, in 90–130 ms bursts.
    case bleLc3 = "ble-lc3"

    /// Unknown or absent values keep the glasses' WHIP audio, so an older host still streams sound.
    public static func parse(_ raw: String?) -> RelayAudioTransport {
        raw.flatMap(RelayAudioTransport.init(rawValue:)) ?? .whip
    }
}

/// The relay's microphone input and what its capture clock reads, for one transport.
///
/// WHIP audio keeps the bounded `RelayPcmBuffer`. BLE LC3 goes through the same chain and pacer as
/// a Mentra Call's uplink, with the LC3 headroom and no alignment delay: the relay publishes to
/// Cloudflare, not a Teams receiver that the call's 170 ms was measured against.
public final class RelayAudioPipeline {
    public let transport: RelayAudioTransport
    public let source: RelayPcmSource
    private let push: (Data, Int, Int) -> Void

    public init(
        transport: RelayAudioTransport,
        clock: @escaping () -> Int64 = MonotonicClock.nanos,
        log: ((String) -> Void)? = nil
    ) {
        self.transport = transport
        switch transport {
        case .whip:
            let buffer = RelayPcmBuffer()
            source = buffer
            push = { buffer.push($0, sampleRate: $1, channels: $2) }
        case .bleLc3:
            let pacer = UplinkPacer(targetMs: UplinkPacer.lc3TargetMs, log: log)
            let chain = PcmUplinkChain(pacer: pacer)
            source = PacedPcmReader(pacer: pacer, clock: clock)
            push = { chain.ingest($0, sampleRate: $1, channels: $2) }
        }
    }

    public func ingest(_ pcm: Data, sampleRate: Int, channels: Int) {
        push(pcm, sampleRate, channels)
    }
}
