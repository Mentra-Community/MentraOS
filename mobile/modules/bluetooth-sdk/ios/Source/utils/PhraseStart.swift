import Foundation

/// Where a "Hey Mentra" began on the microphone timeline: the sample positions `mic_pcm` buffers carry
/// (`DeviceManager.handlePcm` counts them), so a consumer finds the phrase in the audio it kept. Android's
/// `PhraseStart` is the same.
///
/// The keyword spotter times each token of the phrase, in 40 ms encoder frames since its hypotheses were last reset:
/// after every detection, and by sherpa-onnx itself after 1.5 s without a token, which the caller can't see. Resets
/// fall between decodes, and every decode adds the same number of frames (`framesPerDecode`), so the reset point
/// follows from the decode the keyword was reported after: sherpa reports it `trailingBlanks` + 1 frames after its last
/// token. On recorded "Hey Mentra"s this gives the phrase's first sound to within 80 ms, across resets and buffer
/// sizes. Outside `stt/` so the Swift package's tests build it.
enum PhraseStart {
    /// One encoder frame: 40 ms at 16 kHz.
    static let frameSamples: Int64 = 640

    /// Decodes `framesPerDecode` needs to have seen before it answers.
    static let measureDecodes: Int64 = 25

    /// The spotter's encoder frames per decode, from the samples it had been given at its first decode and at its
    /// `decodes`th, or nil before `measureDecodes` (a buffer larger than a decode makes a few decodes run together).
    static func framesPerDecode(samplesAtFirstDecode: Int64, samples: Int64, decodes: Int64) -> Int64? {
        guard decodes >= measureDecodes else { return nil }
        let frames = Int64((Double(samples - samplesAtFirstDecode) / Double(frameSamples) / Double(decodes - 1)).rounded())
        return frames > 0 ? frames : nil
    }

    /// The sample on the spotter's stream (counted from its creation) where a keyword's first token began.
    /// `tokenTimes` are sherpa-onnx's, in seconds; `decodes` counts the decodes since the stream was created, the last
    /// of them the one after which the keyword was reported.
    static func spotterSample(tokenTimes: [Float], decodes: Int64, framesPerDecode: Int64, trailingBlanks: Int64) -> Int64? {
        guard let firstTime = tokenTimes.first, let lastTime = tokenTimes.last, decodes >= 1, framesPerDecode >= 1 else {
            return nil
        }
        let first = Int64((firstTime / 0.04).rounded())
        let reported = Int64((lastTime / 0.04).rounded()) + trailingBlanks + 1
        let resetAt = (decodes - 1) * framesPerDecode - framesPerDecode * (reported / framesPerDecode)
        let sample = (resetAt + first) * frameSamples
        return sample >= 0 ? sample : nil
    }

    /// The spotter's stream against the microphone timeline: buffers the detector dropped while behind are missing
    /// from the stream but not from the timeline. Keeps the last `keepSamples` of the stream.
    final class Timeline {
        private struct Span {
            let start: Int64
            let mic: Int64
            var length: Int64
        }

        private let keepSamples: Int64
        private var spans: [Span] = []

        init(keepSamples: Int64 = 160_000) {
            self.keepSamples = keepSamples
        }

        /// The stream's next `length` samples are the microphone's from `micPosition` (nil: unknown).
        func add(streamStart: Int64, micPosition: Int64?, length: Int64) {
            guard let micPosition else {
                spans.removeAll()
                return
            }
            if let last = spans.last, last.start + last.length == streamStart, last.mic + last.length == micPosition {
                spans[spans.count - 1].length += length
            } else {
                spans.append(Span(start: streamStart, mic: micPosition, length: length))
            }
            while spans.count > 1, spans[0].start + spans[0].length <= streamStart + length - keepSamples {
                spans.removeFirst()
            }
        }

        /// The microphone position of `streamSample`, or nil when it isn't kept (or came with no position).
        func micPosition(_ streamSample: Int64) -> Int64? {
            guard let span = spans.last(where: { $0.start <= streamSample }),
                  streamSample < span.start + span.length else { return nil }
            return span.mic + (streamSample - span.start)
        }
    }
}
