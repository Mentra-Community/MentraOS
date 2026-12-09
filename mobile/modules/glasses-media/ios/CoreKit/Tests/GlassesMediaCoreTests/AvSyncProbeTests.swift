@testable import GlassesMediaCore
import XCTest

/// Mirrors Android's `AvSyncProbeTest.kt`, log line included: one calibration method for both apps.
final class AvSyncProbeTests: XCTestCase {
    func testClapInFrameReportsAudioLead() {
        var lines: [String] = []
        let probe = AvSyncProbe(log: { lines.append($0) })

        probe.onAudioLevel(200, nowNanos: 1_000_000_000)
        probe.onVideoLuma(80, nowNanos: 1_000_000_000)
        probe.onAudioLevel(4200, nowNanos: 1_010_000_000)
        probe.onVideoLuma(96, nowNanos: 1_190_000_000)

        XCTAssertEqual(probe.lastAudioLeadMs, 180)
        XCTAssertEqual(probe.clapCount, 1)
        XCTAssertEqual(lines, ["AVSYNC clap audioLeadMs=180 meanAbs=4200 lumaY=96 clapN=1"])
    }

    func testVideoFirstReportsNegativeLead() {
        let probe = AvSyncProbe(log: { _ in })
        probe.onAudioLevel(100, nowNanos: 0)
        probe.onVideoLuma(70, nowNanos: 0)
        probe.onVideoLuma(90, nowNanos: 20_000_000)
        probe.onAudioLevel(5000, nowNanos: 100_000_000)

        XCTAssertEqual(probe.lastAudioLeadMs, -80)
    }

    func testLumaJumpAloneIsNotAClap() {
        var lines: [String] = []
        let probe = AvSyncProbe(log: { lines.append($0) })
        probe.onVideoLuma(80, nowNanos: 0)
        probe.onVideoLuma(120, nowNanos: 16_000_000)

        XCTAssertNil(probe.lastAudioLeadMs)
        XCTAssertTrue(lines.isEmpty)
    }

    func testAudioSpikeAloneExpiresWithoutAMatch() {
        var lines: [String] = []
        let probe = AvSyncProbe(log: { lines.append($0) })
        probe.onAudioLevel(100, nowNanos: 0)
        probe.onAudioLevel(5000, nowNanos: 20_000_000)
        probe.onVideoLuma(80, nowNanos: 20_000_000 + AvSyncProbe.matchWindowNanos + 1)

        XCTAssertNil(probe.lastAudioLeadMs)
        XCTAssertTrue(lines.isEmpty)
    }

    func testCooldownIgnoresTheRingOfOneClap() {
        let probe = AvSyncProbe(log: { _ in })
        probe.onAudioLevel(100, nowNanos: 0)
        probe.onVideoLuma(80, nowNanos: 0)
        probe.onAudioLevel(4000, nowNanos: 20_000_000)
        probe.onVideoLuma(100, nowNanos: 40_000_000)
        probe.onAudioLevel(200, nowNanos: 50_000_000)
        probe.onAudioLevel(6000, nowNanos: 60_000_000)
        probe.onVideoLuma(80, nowNanos: 80_000_000)

        XCTAssertEqual(probe.clapCount, 1)
        XCTAssertEqual(probe.lastAudioLeadMs, 20)
    }

    func testMeanAbs16MatchesAKnownBuffer() {
        XCTAssertEqual(AvSyncProbe.meanAbs16(Data([0x00, 0x10, 0x00, 0x00])), 2048)
    }
}
