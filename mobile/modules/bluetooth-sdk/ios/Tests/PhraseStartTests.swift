@testable import MentraBluetoothSDK
import XCTest

final class PhraseStartTests: XCTestCase {
    /// sherpa-onnx 1.13.2 with the app's spotter model (chunk-8) and keywords, fed in 10 ms buffers: talk, then "Hey
    /// Mentra" five times, after pauses long enough for sherpa's own reset and too short for it. Each: the decode it was
    /// reported after, its token times, and where its first sound really is in the audio (Android's PhraseStartTest).
    private let heard: [(decodes: Int64, tokenTimes: [Float], onset: Int64)] = [
        (40, [5.76, 5.8, 5.92, 6.04, 6.12, 6.16, 6.2, 6.24], 91461),
        (74, [1.44, 1.6, 1.68, 1.8, 1.84, 1.88, 1.96, 2.0], 177_093),
        (108, [4.64, 4.84, 4.88, 5.04, 5.08, 5.16, 5.2, 5.24], 264_940),
        (158, [7.24, 7.28, 7.4, 7.52, 7.6, 7.64, 7.72, 7.76], 391_881),
        (181, [1.44, 1.52, 1.64, 1.76, 1.8, 1.84, 1.92, 1.96], 452_819),
    ]

    func testTheFirstTokenIsWithin80MsOfThePhrasesFirstSound() throws {
        for h in heard {
            let start = try XCTUnwrap(PhraseStart.spotterSample(tokenTimes: h.tokenTimes, decodes: h.decodes,
                                                                framesPerDecode: 4, trailingBlanks: 1))
            let errorMs = (start - h.onset) / 16
            XCTAssert((-80 ... 80).contains(errorMs), "decode \(h.decodes): off by \(errorMs) ms")
        }
    }

    func testFramesPerDecodeIsMeasuredOnceEnoughDecodesRan() {
        XCTAssertNil(PhraseStart.framesPerDecode(samplesAtFirstDecode: 4960, samples: 4960 + 23 * 2560, decodes: 24))
        XCTAssertEqual(PhraseStart.framesPerDecode(samplesAtFirstDecode: 4960, samples: 4960 + 24 * 2560, decodes: 25), 4)
        XCTAssertEqual(PhraseStart.framesPerDecode(samplesAtFirstDecode: 4000, samples: 24 * 2560, decodes: 25), 4)
    }

    func testNoTokensNoStart() {
        XCTAssertNil(PhraseStart.spotterSample(tokenTimes: [], decodes: 40, framesPerDecode: 4, trailingBlanks: 1))
    }

    func testTheTimelineSkipsBuffersTheDetectorDropped() {
        let timeline = PhraseStart.Timeline()
        timeline.add(streamStart: 0, micPosition: 1000, length: 160)
        timeline.add(streamStart: 160, micPosition: 1160, length: 160)
        timeline.add(streamStart: 320, micPosition: 1640, length: 160)
        XCTAssertEqual(timeline.micPosition(0), 1000)
        XCTAssertEqual(timeline.micPosition(319), 1319)
        XCTAssertEqual(timeline.micPosition(320), 1640)
        XCTAssertEqual(timeline.micPosition(479), 1799)
        XCTAssertNil(timeline.micPosition(480))
    }

    func testTheTimelineForgetsOldAudioAndAudioWithNoPosition() {
        let timeline = PhraseStart.Timeline(keepSamples: 1000)
        timeline.add(streamStart: 0, micPosition: 0, length: 500)
        timeline.add(streamStart: 500, micPosition: 900, length: 500)
        timeline.add(streamStart: 1000, micPosition: 1900, length: 500)
        XCTAssertNil(timeline.micPosition(100))
        XCTAssertEqual(timeline.micPosition(600), 1000)
        timeline.add(streamStart: 1500, micPosition: nil, length: 500)
        XCTAssertNil(timeline.micPosition(1600))
        XCTAssertNil(timeline.micPosition(1100))
    }

    func testATimedDetectionSaysWhereItsPhraseBegan() {
        let body = WakeWordEvents.body(kind: "detected", phrase: "Hey Mentra", timestamp: 1, path: "spotter+verifier",
                                       phraseStartPosition: 91461)
        XCTAssertEqual(body["phraseStartPosition"] as? Int64, 91461)
        XCTAssertNil(WakeWordEvents.body(kind: "detected", phrase: "Hey Mentra", timestamp: 1, path: "verifier-alone")["phraseStartPosition"])
    }
}
