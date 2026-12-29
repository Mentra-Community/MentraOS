@testable import GlassesMediaCore
import XCTest

/// Mirrors Android's `RelayPcmInputTest.kt`, plus the transport choice the iOS relay makes.
final class RelayPcmInputTests: XCTestCase {
    func testLatePcmCannotEnterAReplacementPublisherOrAStoppedSession() {
        let input = RelayPcmInput()
        var frames: [String] = []
        let pcm = Data([1, 2])
        XCTAssertFalse(input.push("first", pcm: pcm, sampleRate: 16000, channels: 1))
        input.attach("first") { bytes, rate, channels in
            XCTAssertEqual(bytes, pcm)
            XCTAssertEqual(rate, 16000)
            XCTAssertEqual(channels, 1)
            frames.append("first")
        }
        XCTAssertTrue(input.push("first", pcm: pcm, sampleRate: 16000, channels: 1))
        input.detach()
        XCTAssertFalse(input.push("first", pcm: pcm, sampleRate: 16000, channels: 1))
        input.attach("second") { _, _, _ in frames.append("second") }
        XCTAssertFalse(input.push("first", pcm: pcm, sampleRate: 16000, channels: 1))
        XCTAssertTrue(input.push("second", pcm: pcm, sampleRate: 16000, channels: 1))
        XCTAssertEqual(frames, ["first", "second"])
    }

    func testInvalidPcmFormatsNeverReachThePublisher() {
        let input = RelayPcmInput()
        input.attach("live") { _, _, _ in XCTFail("Invalid PCM was forwarded") }
        XCTAssertFalse(input.push("live", pcm: Data(), sampleRate: 16000, channels: 1))
        XCTAssertFalse(input.push("live", pcm: Data([1, 2]), sampleRate: 0, channels: 1))
        XCTAssertFalse(input.push("live", pcm: Data([1, 2]), sampleRate: 16000, channels: 0))
    }

    func testAnUnknownTransportKeepsTheGlassesWhipAudio() {
        XCTAssertEqual(RelayAudioTransport.parse(nil), .whip)
        XCTAssertEqual(RelayAudioTransport.parse("whip"), .whip)
        XCTAssertEqual(RelayAudioTransport.parse("carrier-pigeon"), .whip)
        XCTAssertEqual(RelayAudioTransport.parse("ble-lc3"), .bleLc3)
    }

    /// BLE delivers 10 ms LC3 frames in bursts with 140 ms gaps. The relay's capture clock reads
    /// 10 ms at a time and must hear continuous voice, not holes, once the headroom has filled.
    func testBleLc3BurstsReachTheCaptureClockWithoutHoles() {
        var now: Int64 = 0
        let pipeline = RelayAudioPipeline(transport: .bleLc3, clock: { now })
        let lc3Frame = [Int16](repeating: 4000, count: 160).withUnsafeBytes { Data($0) }
        // Fill the headroom (plus a frame: the resampler holds back its interpolation history),
        // then alternate a 140 ms gap with a 140 ms burst for about four seconds.
        for _ in 0 ... UplinkPacer.lc3TargetMs / 10 {
            pipeline.ingest(lc3Frame, sampleRate: 16000, channels: 1)
        }
        var silentBlocks = 0
        var block = [Int16](repeating: 0, count: 480)
        for _ in 0 ..< 30 {
            for _ in 0 ..< 14 {
                block.withUnsafeMutableBufferPointer { pipeline.source.read(into: $0) }
                if block.allSatisfy({ $0 == 0 }) { silentBlocks += 1 }
                now += 10_000_000
            }
            for _ in 0 ..< 14 {
                pipeline.ingest(lc3Frame, sampleRate: 16000, channels: 1)
            }
        }
        XCTAssertEqual(silentBlocks, 0)
    }

    /// The glasses' own WHIP audio keeps the bounded queue it always used.
    func testWhipAudioKeepsTheBoundedQueue() {
        XCTAssertTrue(RelayAudioPipeline(transport: .whip).source is RelayPcmBuffer)
        XCTAssertTrue(RelayAudioPipeline(transport: .bleLc3).source is PacedPcmReader)
    }
}
