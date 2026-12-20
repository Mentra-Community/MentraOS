@testable import MentraBluetoothSDK
import XCTest

final class WakeWordSensitivityTests: XCTestCase {
    private typealias S = WakeWordSensitivity

    func testAnythingUnknownIsNormal() {
        XCTAssertEqual(S.normalize(nil), S.normal)
        XCTAssertEqual(S.normalize("medium"), S.normal)
        XCTAssertEqual(S.normalize(3), S.normal)
        XCTAssertEqual(S.normalize(" Low"), S.low)
        XCTAssertEqual(S.normalize("HIGH"), S.high)
    }

    func testPresetsAreAndroidsMeasuredValues() {
        XCTAssertEqual(S.preset(S.normal), .init(verify: 0.99, verifyQuiet: 0.99, strong: 0.995, strongFrames: 4, cooldownMs: 250))
        XCTAssertEqual(S.preset(S.high), .init(verify: 0.8, verifyQuiet: 0.8, strong: 0.995, strongFrames: 4, cooldownMs: 250))
        XCTAssertEqual(S.preset(S.low), .init(verify: 0.99, verifyQuiet: 0.99, strong: 0.998, strongFrames: 4, cooldownMs: 250))
    }

    func testNormalIsTheDetectorsDefault() {
        let normal = S.tuning(S.normal)
        XCTAssertEqual(normal, WakeWordTuning())
    }

    func testOverridesReplaceThePresetWithinTheirRanges() {
        let t = S.thresholds(S.normal, score: NSNumber(value: 0.999), frames: NSNumber(value: 6), cooldownMs: NSNumber(value: 1000))
        XCTAssertEqual(t.strong, 0.999)
        XCTAssertEqual(t.strongFrames, 6)
        XCTAssertEqual(t.cooldownMs, 1000)
        XCTAssertEqual(t.verify, 0.99)
        let clamped = S.thresholds(S.high, score: 0.5, frames: 20, cooldownMs: -3)
        XCTAssertEqual(clamped.strong, 0.90)
        XCTAssertEqual(clamped.strongFrames, 8)
        XCTAssertEqual(clamped.cooldownMs, 0)
        XCTAssertEqual(S.thresholds(S.high, cooldownMs: 9999).cooldownMs, 5000)
        // Nil, or not a number: the preset's. The runtime writes "" to clear an override.
        XCTAssertEqual(S.thresholds(S.low, frames: "6", cooldownMs: Double.nan), S.preset(S.low))
        XCTAssertEqual(S.thresholds(S.low, score: "", frames: "", cooldownMs: ""), S.preset(S.low))
        XCTAssertEqual(S.describe(S.low, S.thresholds(S.low, score: 0.999, frames: 6)), "low strong=0.999 frames=6")
        XCTAssertEqual(S.describe(S.normal, S.preset(S.normal)), "normal")
    }

    func testTheTuningFileStillOverridesTheSetting() {
        let tuned = WakeWordTuning.parse("verify=0.7\nstrong_frames=0 # off\ncooldown_ms=900\nkw HH EY1 :4.0 #0.01 @HEY", base: S.tuning(S.low))
        XCTAssertEqual(tuned.verify, 0.7)
        XCTAssertEqual(tuned.strongFrames, 0)
        XCTAssertEqual(tuned.cooldownMs, 900)
        XCTAssertEqual(tuned.keywords, "HH EY1 :4.0 #0.01 @HEY")
        XCTAssertEqual(tuned.verifyQuiet, 0.99)
        XCTAssertEqual(tuned.strong, 0.998)
        XCTAssertEqual(WakeWordTuning.parse(nil, base: S.tuning("high")).verify, 0.8)
    }
}

final class InputGainTests: XCTestCase {
    func testRaisesQuietSpeechAndLeavesNormalSpeech() {
        let gain = InputGain()
        var quiet = [Float](repeating: 0, count: 16000)
        for i in quiet.indices { quiet[i] = i.isMultiple(of: 2) ? 1500 : -1500 }
        gain.process(&quiet, enabled: true)
        XCTAssertGreaterThan(gain.currentGain, 1)
        XCTAssertGreaterThan(quiet.last.map(abs) ?? 0, 1500)

        let loud = InputGain()
        var normal = [Float](repeating: 15000, count: 1600)
        loud.process(&normal, enabled: true)
        XCTAssertEqual(loud.currentGain, 1)
        XCTAssertEqual(normal.last, 15000)
    }

    func testSilenceKeepsTheGainAndReportsNoLevel() {
        let gain = InputGain()
        var silence = [Float](repeating: 0, count: 3200)
        gain.process(&silence, enabled: true)
        XCTAssertEqual(gain.currentGain, 1)
        XCTAssertEqual(gain.recentPeakDb(), -120)
    }
}

final class OwnSpeechPlaybackTests: XCTestCase {
    override func setUp() {
        OwnSpeechPlayback.reset()
    }

    func testAudibleSpeechCountsForItsLengthAndLatency() {
        var chunk = Data()
        for _ in 0 ..< 1600 { chunk.append(contentsOf: [0x00, 0x10]) } // 4096, 100 ms at 16 kHz
        OwnSpeechPlayback.noteWritten(chunk, sampleRate: 16000, latencyMs: 200, now: 1000)
        XCTAssertTrue(OwnSpeechPlayback.audible(tailMs: 0, now: 1299))
        XCTAssertFalse(OwnSpeechPlayback.audible(tailMs: 0, now: 1300))
        XCTAssertTrue(OwnSpeechPlayback.audible(tailMs: 400, now: 1699))
    }

    func testSilenceDoesNotCount() {
        OwnSpeechPlayback.noteWritten(Data(count: 3200), sampleRate: 16000, latencyMs: 200, now: 1000)
        XCTAssertFalse(OwnSpeechPlayback.audible(tailMs: 400, now: 1000))
    }
}

final class WakeWordDetectionEventTests: XCTestCase {
    func testADetectionSaysItsPathScoreAndWhetherItWasHeardOverTheAppsSpeech() {
        let body = WakeWordEvents.body(
            kind: "detected", phrase: "Hey Mentra", timestamp: 2, message: "path=verifier-alone score=0.995x4",
            path: "verifier-alone", score: 0.995, duringOwnSpeech: true
        )
        XCTAssertEqual(body["path"] as? String, "verifier-alone")
        // Not 0.99500000476: the miniapp compares it with its own thresholds.
        XCTAssertEqual(body["score"] as? Double, 0.995)
        XCTAssertEqual(body["duringOwnSpeech"] as? Bool, true)
    }

    func testTheSpotterAloneHasNoScore() {
        let body = WakeWordEvents.body(kind: "detected", phrase: "Hey Mentra", timestamp: 2, path: "spotter", duringOwnSpeech: false)
        XCTAssertNil(body["score"])
        XCTAssertEqual(body["duringOwnSpeech"] as? Bool, false)
    }

    func testStateEventsCarryOnlyTheirKindAndMessage() {
        let body = WakeWordEvents.body(kind: "error", phrase: "Hey Mentra", timestamp: 2, message: "no model")
        XCTAssertEqual(Set(body.keys), ["kind", "phrase", "timestamp", "message"])
    }
}

/// Models that record what they were given and score the newest embedding's first value.
private final class FakeModels: HeyMentraModels {
    var melCalls = 0
    var lastMelInput = [Float]()
    var lastMelRows = [Float]()

    func melspectrogram(_ samples: [Float]) throws -> [Float] {
        melCalls += 1
        lastMelInput = samples
        return [Float](repeating: Float(melCalls), count: 8 * HeyMentraFeatures.melBins)
    }

    func embedding(_ melRows: [Float]) throws -> [Float] {
        lastMelRows = melRows
        return [Float](repeating: Float(melCalls) / 100, count: HeyMentraFeatures.embeddingSize)
    }

    func score(_ features: [Float]) throws -> Float {
        XCTAssertEqual(features.count, HeyMentraFeatures.featureCount * HeyMentraFeatures.embeddingSize)
        return features[features.count - 1]
    }
}

final class HeyMentraFeaturesTests: XCTestCase {
    func testScoresEvery80MsOnce16EmbeddingsAreSeen() throws {
        let models = FakeModels()
        let features = HeyMentraFeatures(models: models)
        var scores = [(Float, Int)]()
        // 20 chunks, fed in uneven pieces.
        let audio = (0 ..< 20 * HeyMentraFeatures.chunk).map { Float($0 % 1000) }
        var offset = 0
        for size in [1000, 3000, 777, 20823] {
            let piece = Array(audio[offset ..< offset + size])
            try features.accept(piece) { score, consumed in scores.append((score, offset + consumed)) }
            offset += size
        }
        XCTAssertEqual(models.melCalls, 20)
        // The first score once 16 embeddings are in, then one per chunk.
        XCTAssertEqual(scores.count, 5)
        XCTAssertEqual(scores.first?.1, 16 * HeyMentraFeatures.chunk)
        XCTAssertEqual(scores.first?.0 ?? 0, 0.16, accuracy: 1e-6)
        XCTAssertEqual(scores.last?.1, 20 * HeyMentraFeatures.chunk)
        // The mel input is the newest chunk with 480 samples of context, and the rows are scaled x / 10 + 2.
        XCTAssertEqual(models.lastMelInput.count, HeyMentraFeatures.melInput)
        XCTAssertEqual(Array(models.lastMelInput.suffix(HeyMentraFeatures.chunk)), Array(audio.suffix(HeyMentraFeatures.chunk)))
        XCTAssertEqual(models.lastMelRows.last ?? 0, 20 / 10 + 2, accuracy: 1e-6)
    }

    func testResetStartsOver() throws {
        let models = FakeModels()
        let features = HeyMentraFeatures(models: models)
        var count = 0
        try features.accept([Float](repeating: 1, count: 16 * HeyMentraFeatures.chunk)) { _, _ in count += 1 }
        XCTAssertEqual(count, 1)
        features.reset()
        try features.accept([Float](repeating: 1, count: 15 * HeyMentraFeatures.chunk)) { _, _ in count += 1 }
        XCTAssertEqual(count, 1)
    }
}

final class WakeWordVerifierTests: XCTestCase {
    private func verifier() -> WakeWordVerifier {
        WakeWordVerifier(features: HeyMentraFeatures(models: FakeModels()))
    }

    private func proposal(at position: Int64) -> WakeWordVerifier.Proposal {
        .init(position: position, detail: "", generation: 1, peakDb: -20)
    }

    func testAProposalPassesOnAScoreInItsWindowAndOnlyOnce() {
        let v = verifier()
        v.pending.append(proposal(at: 48000))
        v.record(0.5, at: 40000) // before the window
        v.record(0.995, at: 50000)
        v.advance(to: 50000)
        let decisions = v.resolve { _ in 0.99 }
        guard case let .accepted(_, score)? = decisions.first else { return XCTFail("not accepted: \(decisions)") }
        XCTAssertEqual(score, 0.995)
        // The same utterance proposed again a moment later is not a second wake.
        v.pending.append(proposal(at: 52000))
        guard case .sameUtterance? = v.resolve(threshold: { _ in 0.99 }).first else { return XCTFail() }
    }

    func testAProposalWaitsForItsWindowThenIsRejected() {
        let v = verifier()
        v.pending.append(proposal(at: 48000))
        v.record(0.9, at: 49000)
        v.advance(to: 49000)
        XCTAssertTrue(v.resolve { _ in 0.99 }.isEmpty)
        XCTAssertEqual(v.pending.count, 1)
        v.advance(to: 48000 + WakeWordVerifier.verifyAfterSamples)
        guard case let .rejected(_, score)? = v.resolve(threshold: { _ in 0.99 }).first else { return XCTFail() }
        XCTAssertEqual(score, 0.9)
    }

    func testOverOwnSpeechAProposalNeedsARunOfScores() {
        // The echo of the app's own speech: one high score in the window is not enough.
        let v = verifier()
        v.pending.append(proposal(at: 48000))
        v.record(0.999, at: 47000)
        v.record(0.5, at: 48280)
        v.record(0.999, at: 49560)
        v.advance(to: 48000 + WakeWordVerifier.verifyAfterSamples)
        let run = WakeWordDefaults.ownSpeechRun
        guard case .rejected? = v.resolve(run: run, threshold: { _ in 0.99 }).first else { return XCTFail() }
        // "Hey Mentra" said over it: a run of high scores.
        v.pending.append(proposal(at: 96000))
        for k in 0 ..< run { v.record(0.995, at: 95000 + Int64(k) * 1280) }
        v.advance(to: 95000 + Int64(run) * 1280)
        guard case let .accepted(_, score)? = v.resolve(run: run, threshold: { _ in 0.99 }).first else { return XCTFail() }
        XCTAssertEqual(score, 0.995)
    }

    func testTheVerifierWakesAloneOnAStrongRun() {
        let v = verifier()
        v.strongScore = 0.995
        v.strongFrames = 4
        for k in 0 ..< 3 { v.record(0.999, at: Int64(k) * 1280) }
        XCTAssertNil(v.resolveStrong(peakDb: -8, quietDb: WakeWordDefaults.quietDb))
        v.record(0.996, at: 3 * 1280)
        let strong = v.resolveStrong(peakDb: -8, quietDb: WakeWordDefaults.quietDb)
        XCTAssertEqual(strong?.position, 3 * 1280)
        XCTAssertEqual(strong?.min, 0.996)
        XCTAssertEqual(strong?.quiet, false)
        // A run broken by a low score does not count, and frames 0 turns the path off.
        v.lastDetectedAt = Int64.min / 2
        v.strongFrames = 0
        for k in 0 ..< 8 { v.record(0.999, at: 100_000 + Int64(k) * 1280) }
        XCTAssertNil(v.resolveStrong(peakDb: -8, quietDb: WakeWordDefaults.quietDb))
    }

    func testTheVerifierDoesNotWakeAloneOnQuietInput() {
        // rep_01MA8GSCE8Z02GW5098AX3PPFM: strong runs in a silent room at -36.4 and -33.2 dBFS, and the real
        // "Hey Mentra"s of the same log at -5.2 to -14.2 dBFS.
        XCTAssertTrue(strongRunIsQuiet(peakDb: -36.4, quietDb: WakeWordDefaults.quietDb))
        XCTAssertTrue(strongRunIsQuiet(peakDb: -33.2, quietDb: WakeWordDefaults.quietDb))
        XCTAssertFalse(strongRunIsQuiet(peakDb: -5.2, quietDb: WakeWordDefaults.quietDb))
        XCTAssertFalse(strongRunIsQuiet(peakDb: -14.2, quietDb: WakeWordDefaults.quietDb))
        let v = verifier()
        v.strongScore = 0.995
        v.strongFrames = 4
        v.pending.append(proposal(at: 4 * 1280))
        for k in 0 ..< 4 { v.record(0.999, at: Int64(k) * 1280) }
        let quiet = v.resolveStrong(peakDb: -36.4, quietDb: WakeWordDefaults.quietDb)
        XCTAssertEqual(quiet?.quiet, true)
        // Not a detection: the spotter's proposal stays for its own verdict, and the next loud run wakes.
        XCTAssertEqual(v.pending.count, 1)
        XCTAssertEqual(v.lastDetectedAt, Int64.min / 2)
        for k in 4 ..< 8 { v.record(0.999, at: Int64(k) * 1280) }
        XCTAssertEqual(v.resolveStrong(peakDb: -8, quietDb: WakeWordDefaults.quietDb)?.quiet, false)
        XCTAssertEqual(v.lastDetectedAt, 7 * 1280)
    }
}
