import Foundation
@testable import MentraBluetoothSDK
import XCTest

/// The phone mic's echo canceller as iOS builds it: the app's recorded speech, played into a
/// synthetic room, leaves the capture, and the mic is untouched otherwise. The native tests
/// (Packages/EchoCanceller/tests) cover more cases on the same code.
final class PhoneEchoCancellerTests: XCTestCase {
    private static let rate = PhoneEchoCanceller.sampleRate
    private static let delay = PhoneEchoCanceller.outputDelayFrames

    private func fixture(_ name: String) throws -> [Int16] {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../Packages/EchoCanceller/tests/fixtures/\(name)")
        let data = try Data(contentsOf: url)
        return data.withUnsafeBytes { raw in
            Array(raw.bindMemory(to: Int16.self)).map { Int16(littleEndian: $0) }
        }
    }

    /// The app's speech heard 2 ms later at half level, plus 20 ms render and capture chunks on
    /// one clock, with the player 120 ms ahead as a track buffers it.
    private func run(
        _ canceller: PhoneEchoCanceller,
        far: [Int16],
        render: Bool,
        asFloats: Bool = false,
        seconds: Double
    ) -> (echo: [Float], capture: [Int16], out: [Int16]) {
        let count = Int(seconds * Double(Self.rate))
        let farStart = Self.rate / 2
        var echo = [Float](repeating: 0, count: count)
        if render {
            for index in 0 ..< far.count where farStart + index + 32 < count {
                echo[farStart + index + 32] = Float(far[index]) * 0.5
            }
        }
        var generator = SystemRandomNumberGenerator()
        let capture = echo.map { Int16(clamping: Int(($0 + Float.random(in: -50 ... 50, using: &generator)).rounded())) }
        var pcm = capture
        let startUs: Int64 = 1_000_000_000
        let chunk = Self.rate / 50
        var rendered = 0
        for at in stride(from: 0, to: count, by: chunk) {
            let nowUs = startUs + Int64(at) * 1_000_000 / Int64(Self.rate)
            while render, rendered < far.count {
                let playoutUs = startUs + Int64(farStart + rendered) * 1_000_000 / Int64(Self.rate)
                if playoutUs > nowUs + 120_000 { break }
                let frames = min(chunk, far.count - rendered)
                if asFloats {
                    let floats = far[rendered ..< rendered + frames].map { Float($0) / 32768 }
                    floats.withUnsafeBufferPointer {
                        canceller.render(
                            streamId: 7, floats: $0.baseAddress!, frames: frames, sampleRate: Self.rate,
                            playoutTimeUs: playoutUs
                        )
                    }
                } else {
                    far[rendered ..< rendered + frames].withUnsafeBufferPointer {
                        canceller.render(streamId: 7, samples: $0, sampleRate: Self.rate, channels: 1, playoutTimeUs: playoutUs)
                    }
                }
                rendered += frames
            }
            let length = min(chunk, count - at)
            pcm.withUnsafeMutableBufferPointer { buffer in
                canceller.processCapture(
                    UnsafeMutableBufferPointer(rebasing: buffer[at ..< at + length]),
                    captureTimeUs: nowUs
                )
            }
        }
        // Realign the output with the capture.
        let out = Array(pcm.dropFirst(Self.delay)) + [Int16](repeating: 0, count: Self.delay)
        return (echo, capture, out)
    }

    private func echoReductionDb(asFloats: Bool) throws -> Double {
        let canceller = PhoneEchoCanceller()
        canceller.setEnabled(true)
        let result = try run(canceller, far: fixture("far_speech_16k.raw"), render: true, asFloats: asFloats, seconds: 8.5)
        XCTAssertTrue(canceller.stats().blocksCancelled > 0)
        // 8 s into the app's speech AEC3 has converged: the wake word needn't ignore it.
        XCTAssertTrue(canceller.removesEcho, "\(canceller.stats())")
        let from = Int(2.5 * Double(Self.rate)), to = Int(7.5 * Double(Self.rate))
        let echoEnergy = result.echo[from ..< to].reduce(1e-9) { $0 + Double($1) * Double($1) }
        let outEnergy = result.out[from ..< to].reduce(1e-9) { $0 + Double($1) * Double($1) }
        return 10 * log10(echoEnergy / outEnergy)
    }

    func testCancelsTheAppsOwnSpeech() throws {
        let reductionDb = try echoReductionDb(asFloats: false)
        XCTAssertGreaterThanOrEqual(reductionDb, 25, "echo reduced by \(reductionDb) dB")
    }

    /// The iOS player holds float samples; a full-scale float is full-scale PCM.
    func testCancelsFloatSamplesAsTheIOSPlayerHandsThem() throws {
        let reductionDb = try echoReductionDb(asFloats: true)
        XCTAssertGreaterThanOrEqual(reductionDb, 25, "echo reduced by \(reductionDb) dB")
    }

    func testLeavesTheMicAloneUntilTheAppSpeaks() throws {
        let canceller = PhoneEchoCanceller()
        canceller.setEnabled(true)
        let result = try run(canceller, far: fixture("far_speech_16k.raw"), render: false, seconds: 3)
        XCTAssertEqual(Array(result.out.prefix(result.capture.count - Self.delay)),
                       Array(result.capture.prefix(result.capture.count - Self.delay)))
        XCTAssertEqual(canceller.stats().blocksCancelled, 0)
        XCTAssertFalse(canceller.removesEcho)
    }

    func testRemovesEchoOnlyWhileEnabled() throws {
        let canceller = PhoneEchoCanceller()
        canceller.setEnabled(true)
        _ = try run(canceller, far: fixture("far_speech_16k.raw"), render: true, seconds: 4)
        XCTAssertTrue(canceller.removesEcho, "\(canceller.stats())")
        canceller.setEnabled(false)
        XCTAssertFalse(canceller.removesEcho)
    }

    func testDisabledLeavesAudioUntouched() {
        let canceller = PhoneEchoCanceller()
        let loud = [Int16](repeating: 20000, count: 480)
        loud.withUnsafeBufferPointer {
            canceller.render(streamId: 1, samples: $0, sampleRate: 48000, channels: 1, playoutTimeUs: 0)
        }
        var pcm = (0 ..< 320).map { Int16($0 * 37) }
        let original = pcm
        var linear = [Int16](repeating: 0, count: pcm.count)
        pcm.withUnsafeMutableBufferPointer { samples in
            linear.withUnsafeMutableBufferPointer { canceller.processCapture(samples, linear: $0, captureTimeUs: 0) }
        }
        XCTAssertEqual(pcm, original)
        // The wake-word detector hears the same audio.
        XCTAssertEqual(linear, original)
        XCTAssertFalse(canceller.isEnabled)
    }

    func testFrameTimesFollowTheSampleRate() {
        XCTAssertEqual(
            PhoneEchoCanceller.frameTimeUs(anchorSample: 8000, anchorUs: 2_000_000, sample: 24000, sampleRate: 16000),
            3_000_000
        )
        XCTAssertEqual(
            PhoneEchoCanceller.frameTimeUs(anchorSample: 48000, anchorUs: 5_000_000, sample: 47520, sampleRate: 48000),
            4_990_000
        )
    }

    func testHostTimeIsMonotonicMicroseconds() {
        let first = PhoneEchoCanceller.nowUs()
        Thread.sleep(forTimeInterval: 0.02)
        let elapsed = PhoneEchoCanceller.nowUs() - first
        XCTAssertGreaterThanOrEqual(elapsed, 15000)
        XCTAssertLessThan(elapsed, 1_000_000)
    }
}
