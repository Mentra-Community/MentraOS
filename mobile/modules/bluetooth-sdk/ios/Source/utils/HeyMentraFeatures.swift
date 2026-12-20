import Foundation

/// The three models of the "Hey Mentra" verifier, as `HeyMentraFeatures` runs them. `HeyMentraModel` (stt/) runs them
/// on ONNX Runtime; tests pass their own.
protocol HeyMentraModels: AnyObject {
    /// `melspectrogram.onnx` on 1760 int16-valued samples: rows of 32 mel bins, flattened.
    func melspectrogram(_ samples: [Float]) throws -> [Float]
    /// `embedding_model.onnx` on 76 rows of 32 scaled mel bins: one 96-value embedding.
    func embedding(_ melRows: [Float]) throws -> [Float]
    /// `hey_mentra.onnx` on the last 16 embeddings: the score.
    func score(_ features: [Float]) throws -> Float
}

/// The verifier's streaming front end, as Android's `HeyMentraModel` runs it (and `scratchpad/wake/eval/oww_stream.py`,
/// which the model was evaluated with): every 80 ms (1280 samples at 16 kHz), the melspectrogram of the last 1760
/// samples gives 8 mel rows (scaled `x / 10 + 2`), the embedding of the last 76 rows gives one 96-value embedding, and
/// the classifier scores the last 16 embeddings (1.28 s).
///
/// Not thread-safe: one worker queue owns an instance (WakeWordDetector's).
final class HeyMentraFeatures {
    static let chunk = 1280
    static let melInput = 1760
    static let melBins = 32
    static let melWindow = 76
    static let embeddingSize = 96
    static let featureCount = 16

    let models: HeyMentraModels
    private var raw = [Float](repeating: 0, count: HeyMentraFeatures.melInput)
    private var pending = [Float](repeating: 0, count: HeyMentraFeatures.chunk)
    private var pendingCount = 0
    private var melRows = [Float](repeating: 1, count: HeyMentraFeatures.melWindow * HeyMentraFeatures.melBins)
    private var features = [Float](repeating: 0, count: HeyMentraFeatures.featureCount * HeyMentraFeatures.embeddingSize)
    private var seenFeatures = 0

    init(models: HeyMentraModels) {
        self.models = models
    }

    func reset() {
        for i in raw.indices { raw[i] = 0 }
        pendingCount = 0
        for i in melRows.indices { melRows[i] = 1 }
        seenFeatures = 0
    }

    /// Feed int16-valued samples. Calls `onScore` with each new score (one per 80 ms once 1.28 s of audio has been
    /// seen) and how many of `samples` had been consumed when it was scored.
    func accept(_ samples: [Float], onScore: (_ score: Float, _ consumed: Int) -> Void) throws {
        var i = 0
        while i < samples.count {
            let n = min(Self.chunk - pendingCount, samples.count - i)
            pending.replaceSubrange(pendingCount ..< pendingCount + n, with: samples[i ..< i + n])
            pendingCount += n
            i += n
            if pendingCount == Self.chunk {
                pendingCount = 0
                if let score = try step() { onScore(score, i) }
            }
        }
    }

    private func step() throws -> Float? {
        let chunk = Self.chunk, bins = Self.melBins, window = Self.melWindow, size = Self.embeddingSize
        // raw keeps the last 1760 samples: the new chunk plus 480 of context.
        raw.replaceSubrange(0 ..< Self.melInput - chunk, with: raw[chunk ..< Self.melInput])
        raw.replaceSubrange(Self.melInput - chunk ..< Self.melInput, with: pending)

        let newRows = try models.melspectrogram(raw)
        let rows = min(newRows.count / bins, window)
        if rows > 0 {
            let keep = window - rows
            melRows.replaceSubrange(0 ..< keep * bins, with: melRows[(window - keep) * bins ..< window * bins])
            let from = (newRows.count / bins - rows) * bins
            for k in 0 ..< rows * bins {
                melRows[keep * bins + k] = newRows[from + k] / 10 + 2
            }
        }

        let embedding = try models.embedding(melRows)
        guard embedding.count >= size else { return nil }
        features.replaceSubrange(0 ..< (Self.featureCount - 1) * size, with: features[size ..< Self.featureCount * size])
        features.replaceSubrange((Self.featureCount - 1) * size ..< Self.featureCount * size, with: embedding[0 ..< size])
        if seenFeatures < Self.featureCount { seenFeatures += 1 }
        if seenFeatures < Self.featureCount { return nil }
        return try models.score(features)
    }
}

/// The verifier's recent scores and its own wake path, as the `Verifier` inside Android's `WakeWordDetector`: a spotter
/// proposal counts when a score from `verifyBeforeSamples` before it to `verifyAfterSamples` after it reaches the
/// threshold, and `strongFrames` scores in a row of at least `strongScore` wake without one.
final class WakeWordVerifier {
    /// 24 scores: 1.92 s, more than a proposal's window.
    static let history = 24
    /// Detections this close (1.5 s) to the previous one are the same utterance heard by the other path.
    static let sameUtteranceSamples: Int64 = 24000
    /// Scores that count for a proposal: those ending from 0.6 s before it to 0.48 s after it.
    static let verifyBeforeSamples: Int64 = 9600
    static let verifyAfterSamples: Int64 = 7680

    /// A spotter proposal waiting for a score, at `position` samples into the stream; its phrase began at
    /// `phraseStart` on the microphone timeline (`PhraseStart`).
    struct Proposal {
        let position: Int64
        let detail: String
        let generation: UInt64
        let peakDb: Float
        var phraseStart: Int64? = nil
    }

    /// What `resolve` decided for one proposal.
    enum Decision {
        case accepted(Proposal, score: Float)
        case sameUtterance(Proposal, score: Float)
        case rejected(Proposal, score: Float?)
    }

    let features: HeyMentraFeatures
    private(set) var samples: Int64 = 0
    private var ends = [Int64](repeating: 0, count: WakeWordVerifier.history)
    private var scores = [Float](repeating: 0, count: WakeWordVerifier.history)
    private var count = 0
    var pending = [Proposal]()

    /// Settings of the strong path (frames 0 turns it off), and its current run.
    var strongScore = WakeWordDefaults.strongScore
    var strongFrames = WakeWordDefaults.strongFrames
    private var strongRun = 0
    /// Where the last strong run completed (and its lowest score), until `takeStrong` collects it.
    private var strongAt: Int64 = -1
    private var strongMin: Float = 0
    private var runMin: Float = 1

    /// Position of the last detection (either path), for `sameUtteranceSamples`.
    var lastDetectedAt = Int64.min / 2

    init(features: HeyMentraFeatures) {
        self.features = features
    }

    func reset() {
        features.reset()
        samples = 0
        count = 0
        pending.removeAll()
        strongRun = 0
        strongAt = -1
        lastDetectedAt = Int64.min / 2
    }

    func accept(_ pcm: [Float]) throws {
        let base = samples
        try features.accept(pcm) { score, consumed in
            record(score, at: base + Int64(consumed))
        }
        samples = base + Int64(pcm.count)
    }

    /// One score, ending at `end` samples (also for tests).
    func record(_ score: Float, at end: Int64) {
        let slot = count % Self.history
        ends[slot] = end
        scores[slot] = score
        count += 1
        if strongFrames > 0, score >= strongScore {
            runMin = strongRun == 0 ? score : min(runMin, score)
            strongRun += 1
            if strongRun >= strongFrames {
                strongAt = end
                strongMin = runMin
                strongRun = 0
            }
        } else {
            strongRun = 0
        }
    }

    /// Sets the position the next `accept` starts from (for tests).
    func advance(to position: Int64) {
        samples = position
    }

    /// The best score ending within `from...to`, or nil when there is none.
    func best(from: Int64, to: Int64) -> Float? {
        var best: Float?
        for k in max(0, count - Self.history) ..< count {
            let slot = k % Self.history
            if ends[slot] >= from, ends[slot] <= to, best == nil || scores[slot] > best! { best = scores[slot] }
        }
        return best
    }

    /// The longest run of consecutive scores at least `threshold` ending within `from...to`.
    func longestRun(from: Int64, to: Int64, threshold: Float) -> Int {
        var longest = 0, run = 0
        for k in max(0, count - Self.history) ..< count {
            let slot = k % Self.history
            guard ends[slot] >= from, ends[slot] <= to else { continue }
            run = scores[slot] >= threshold ? run + 1 : 0
            longest = max(longest, run)
        }
        return longest
    }

    /// The position of a completed strong run and its lowest score, once; nil when there is none.
    func takeStrong() -> (position: Int64, min: Float)? {
        guard strongAt >= 0 else { return nil }
        defer { strongAt = -1 }
        return (strongAt, strongMin)
    }

    /// Confirm each pending proposal as soon as `run` consecutive scores in its window pass its threshold; reject it
    /// once the window is over. `threshold` picks the threshold for a proposal (by its input level); `run` is 1 but over
    /// the app's own speech (`WakeWordDefaults.ownSpeechRun`).
    func resolve(run: Int = 1, threshold: (Proposal) -> Float) -> [Decision] {
        var decisions = [Decision]()
        while let proposal = pending.first {
            let windowStart = proposal.position - Self.verifyBeforeSamples
            let windowEnd = proposal.position + Self.verifyAfterSamples
            let score = best(from: windowStart, to: windowEnd)
            let limit = threshold(proposal)
            if let score, score >= limit, longestRun(from: windowStart, to: windowEnd, threshold: limit) >= run {
                pending.removeFirst()
                if proposal.position - lastDetectedAt < Self.sameUtteranceSamples {
                    decisions.append(.sameUtterance(proposal, score: score))
                } else {
                    lastDetectedAt = proposal.position
                    decisions.append(.accepted(proposal, score: score))
                }
            } else if samples >= windowEnd {
                pending.removeFirst()
                decisions.append(.rejected(proposal, score: score))
            } else {
                break
            }
        }
        return decisions
    }

    /// The verifier alone: a completed strong run, unless the spotter's path already took this utterance (nil). Heard
    /// at `peakDb`, the input's peak over the last 1.5 s, below `quietDb` it is no wake (`quiet`: `strongRunIsQuiet`),
    /// and the spotter's proposals are left to their own verdict.
    func resolveStrong(peakDb: Float, quietDb: Float) -> (position: Int64, min: Float, quiet: Bool)? {
        guard let strong = takeStrong() else { return nil }
        if strong.position - lastDetectedAt < Self.sameUtteranceSamples { return nil }
        if strongRunIsQuiet(peakDb: peakDb, quietDb: quietDb) { return (strong.position, strong.min, true) }
        lastDetectedAt = strong.position
        // A proposal still waiting for this utterance would only repeat it.
        pending.removeAll { abs(strong.position - $0.position) <= Self.sameUtteranceSamples }
        return (strong.position, strong.min, false)
    }
}

/// Whether the verifier must not wake alone on a strong run heard at `peakDb` (the input's peak over the last 1.5 s):
/// below `quietDb` it is the microphone's noise, not a voice. The spotter's path still hears a quiet "Hey Mentra".
func strongRunIsQuiet(peakDb: Float, quietDb: Float) -> Bool {
    peakDb < quietDb
}
