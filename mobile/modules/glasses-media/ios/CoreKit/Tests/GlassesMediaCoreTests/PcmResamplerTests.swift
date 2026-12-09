@testable import GlassesMediaCore
import XCTest

/// Mirrors Android's `PcmResamplerTest.kt`, plus the 16 → 48 kHz LC3 case this port exists for.
final class PcmResamplerTests: XCTestCase {
    private func tone(rate: Int, hz: Double, seconds: Double, amplitude: Double = 8000, channels: Int = 1) -> Data {
        let frames = Int(Double(rate) * seconds)
        var samples: [Int16] = []
        samples.reserveCapacity(frames * channels)
        for i in 0 ..< frames {
            let value = Int16(amplitude * sin(2 * Double.pi * hz * Double(i) / Double(rate)))
            for _ in 0 ..< channels {
                samples.append(value)
            }
        }
        return samples.withUnsafeBytes { Data($0) }
    }

    private func samples(_ data: Data) -> [Int16] {
        data.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
    }

    private func rms(_ s: [Int16], from: Int = 0) -> Double {
        var acc = 0.0
        for i in from ..< s.count {
            acc += Double(s[i]) * Double(s[i])
        }
        return (acc / Double(s.count - from)).squareRoot()
    }

    private func zeroCrossings(_ s: [Int16], from: Int = 0) -> Int {
        var n = 0
        for i in (from + 1) ..< s.count where (s[i - 1] < 0) != (s[i] < 0) {
            n += 1
        }
        return n
    }

    private let toneRms = 8000 / 2.0.squareRoot()

    func testPassthroughAtTheTargetRateIsExact() {
        let input = tone(rate: 16000, hz: 440, seconds: 0.1)
        XCTAssertEqual(PcmResampler(targetRate: 16000).process(input, sampleRate: 16000, channels: 1), samples(input))
    }

    func testStereoDownmixAveragesChannels() {
        let input = [Int16](repeating: 0, count: 200).enumerated().map { $0.offset % 2 == 0 ? Int16(1000) : Int16(-1000) }
        let out = PcmResampler(targetRate: 16000).process(input.withUnsafeBytes { Data($0) }, sampleRate: 16000, channels: 2)
        XCTAssertEqual(out.count, 100)
        XCTAssertTrue(out.allSatisfy { $0 == 0 })
    }

    func testDownsamples48kTo16kPreservingSpeechBandTone() {
        let out = PcmResampler(targetRate: 16000).process(tone(rate: 48000, hz: 1000, seconds: 1), sampleRate: 48000, channels: 1)
        // 1 s at 16 kHz minus FIR warm-up (62 input samples ≈ 20 output samples).
        XCTAssertTrue((16000 - 30 ... 16000).contains(out.count), "\(out.count)")
        XCTAssertEqual(rms(out, from: 200), toneRms, accuracy: toneRms * 0.03)
        let seconds = Double(out.count - 200) / 16000
        XCTAssertEqual(Double(zeroCrossings(out, from: 200)) / seconds, 2000, accuracy: 10)
    }

    func testDownsamplingRejectsContentAboveOutputNyquist() {
        // 20 kHz at 48 kHz would alias to 4 kHz at full amplitude with plain decimation.
        let out = PcmResampler(targetRate: 16000).process(tone(rate: 48000, hz: 20000, seconds: 1), sampleRate: 48000, channels: 1)
        XCTAssertLessThan(rms(out, from: 200), toneRms * 0.02)
    }

    func testChunkedInputMatchesContiguousInput() {
        let input = tone(rate: 48000, hz: 700, seconds: 0.5)
        let whole = PcmResampler(targetRate: 16000).process(input, sampleRate: 48000, channels: 1)

        let chunked = PcmResampler(targetRate: 16000)
        var pieces: [Int16] = []
        var offset = 0
        while offset < input.count {
            let end = min(input.count, offset + 960) // 10 ms at 48 kHz
            pieces += chunked.process(input.subdata(in: offset ..< end), sampleRate: 48000, channels: 1)
            offset = end
        }
        XCTAssertEqual(pieces.count, whole.count)
        for i in whole.indices {
            XCTAssertLessThanOrEqual(abs(Int(pieces[i]) - Int(whole[i])), 1)
        }
    }

    /// The LC3 case: 16 kHz glasses audio into a 48 kHz call. Nearest-neighbour repetition kept
    /// the length too, so what matters is that the tone survives as a tone: the right level and
    /// the right frequency, with chunk boundaries (BLE's 10 ms frames) leaving no seam.
    func testUpsamplesSixteenKilohertzLc3ToFortyEightWithoutSeams() {
        let input = tone(rate: 16000, hz: 1000, seconds: 1)
        let whole = PcmResampler(targetRate: 48000).process(input, sampleRate: 16000, channels: 1)
        XCTAssertTrue((48000 - 6 ... 48000).contains(whole.count), "\(whole.count)")
        XCTAssertEqual(rms(whole, from: 100), toneRms, accuracy: toneRms * 0.04)
        let seconds = Double(whole.count - 100) / 48000
        XCTAssertEqual(Double(zeroCrossings(whole, from: 100)) / seconds, 2000, accuracy: 10)

        let chunked = PcmResampler(targetRate: 48000)
        var pieces: [Int16] = []
        var offset = 0
        while offset < input.count {
            let end = min(input.count, offset + 320) // one 10 ms LC3 frame at 16 kHz
            pieces += chunked.process(input.subdata(in: offset ..< end), sampleRate: 16000, channels: 1)
            offset = end
        }
        XCTAssertEqual(pieces.count, whole.count)
        XCTAssertEqual(pieces, whole)
    }

    func testFormatChangeResetsStateAndKeepsGoing() {
        let resampler = PcmResampler(targetRate: 16000)
        _ = resampler.process(tone(rate: 48000, hz: 1000, seconds: 0.1), sampleRate: 48000, channels: 1)
        XCTAssertEqual(resampler.process(tone(rate: 16000, hz: 1000, seconds: 0.1), sampleRate: 16000, channels: 1).count, 1600)
    }

    func testLowPassTapsAreUnityGainAtDc() {
        let taps = PcmResampler.designLowPass(sampleRate: 48000, targetRate: 16000)
        XCTAssertEqual(Double(taps.reduce(0, +)), 1, accuracy: 1e-4)
        XCTAssertEqual(taps.count % 2, 1)
    }

    func testAFormatItCannotDescribeYieldsNothing() {
        XCTAssertTrue(PcmResampler().process(Data([1, 2, 3, 4]), sampleRate: 0, channels: 1).isEmpty)
        XCTAssertTrue(PcmResampler().process(Data([1, 2, 3, 4]), sampleRate: 16000, channels: 0).isEmpty)
    }
}
