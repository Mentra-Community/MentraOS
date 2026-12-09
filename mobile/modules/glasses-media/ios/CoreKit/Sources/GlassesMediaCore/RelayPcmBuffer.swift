import Foundation

/// What the managed relay's WebRTC capture clock reads 10 ms at a time. Always fills the buffer:
/// an underrun is silence, never stale microphone data.
public protocol RelayPcmSource: AnyObject {
    func read(into output: UnsafeMutableBufferPointer<Int16>)
}

/// Bounded decoded audio queue for the glasses' WHIP audio track. Converts PCM16 to 48 kHz mono
/// with the shared `PcmResampler`, without touching phone capture. BLE LC3 uses `PacedPcmReader`
/// instead, because it arrives in bursts this queue has no headroom for.
public final class RelayPcmBuffer: RelayPcmSource {
    private let lock = NSLock()
    private let resampler = PcmResampler(targetRate: UplinkPacer.rate)
    private var samples: [Int16]
    private var head = 0
    private var count = 0

    public init(capacity: Int = 9600) {
        samples = Array(repeating: 0, count: capacity)
    }

    public func push(_ data: Data, sampleRate: Int, channels channelCount: Int) {
        guard (8000 ... 192_000).contains(sampleRate), (1 ... 8).contains(channelCount) else { return }
        lock.lock(); defer { lock.unlock() }
        for value in resampler.process(data, sampleRate: sampleRate, channels: channelCount) {
            if count == samples.count { head = (head + 1) % samples.count; count -= 1 }
            samples[(head + count) % samples.count] = value
            count += 1
        }
    }

    /// Pads underruns with silence. Drops oldest samples on overrun to bound live latency.
    public func read(into output: UnsafeMutableBufferPointer<Int16>) {
        lock.lock(); defer { lock.unlock() }
        for i in output.indices {
            if count > 0 {
                output[i] = samples[head]; head = (head + 1) % samples.count; count -= 1
            } else { output[i] = 0 }
        }
    }
}

extension PacedPcmReader: RelayPcmSource {}
