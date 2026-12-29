@testable import GlassesMediaCore
import XCTest

/// Mirrors Android's `UplinkPacerTest.kt`.
final class UplinkPacerTests: XCTestCase {
    private let tickNanos = Int64(UplinkPacer.frameMs) * 1_000_000

    /// Non-zero PCM so a manufactured silence frame is distinguishable.
    private func tone(_ ms: Int) -> [Int16] {
        [Int16](repeating: 0x2020, count: ms * UplinkPacer.samplesPerMs)
    }

    func testLc3HeadroomAbsorbsRepeated140msDeliveryBursts() {
        let pacer = UplinkPacer()
        pacer.configureTarget(UplinkPacer.lc3TargetMs)
        pacer.push(tone(UplinkPacer.lc3TargetMs))
        for tick in 0 ..< 1500 {
            if tick > 0, tick % 7 == 0 { pacer.push(tone(140)) }
            XCTAssertFalse(pacer.tick(nowNanos: Int64(tick) * tickNanos).silence, "tick \(tick) of bursty LC3")
        }
        XCTAssertEqual(pacer.snapshot(nowNanos: 30_000_000_000).overflowDroppedMs, 0)
        pacer.configureTarget(UplinkPacer.targetMs)
        XCTAssertEqual(pacer.depthMs, 0)
        XCTAssertEqual(pacer.currentState, .prerolling)
    }

    func testPrerollGateHoldsUntilTargetDepth() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        pacer.push(tone(40))
        for _ in 0 ..< 3 {
            XCTAssertTrue(pacer.tick(nowNanos: now).silence)
            now += tickNanos
        }
        XCTAssertEqual(pacer.currentState, .prerolling)
        XCTAssertEqual(pacer.depthMs, 40)

        pacer.push(tone(20))
        XCTAssertFalse(pacer.tick(nowNanos: now).silence)
        XCTAssertEqual(pacer.currentState, .running)
    }

    func testSteadyStateSendsFiftyFramesPerSecondAtTargetDepth() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        pacer.push(tone(UplinkPacer.targetMs))
        var audio = 0
        for _ in 0 ..< 500 {
            if !pacer.tick(nowNanos: now).silence { audio += 1 }
            pacer.push(tone(UplinkPacer.frameMs))
            now += tickNanos
        }

        XCTAssertEqual(audio, 500)
        let stats = pacer.snapshot(nowNanos: now)
        XCTAssertEqual(stats.sentFps, 50, accuracy: 0.5)
        XCTAssertEqual(stats.depthMs, UplinkPacer.targetMs)
        XCTAssertEqual(stats.silenceFrames, 0)
        XCTAssertEqual(stats.driftCorrections, 0)
    }

    func testBurstIsSmoothedToOneFramePerTick() {
        let pacer = UplinkPacer()
        // One 100 ms delivery, as BLE bursts it.
        pacer.push(tone(100))
        let frames = (0 ..< 5).map { pacer.tick(nowNanos: Int64($0) * tickNanos) }

        XCTAssertTrue(frames.allSatisfy { $0.samples.count == UplinkPacer.frameSamples })
        XCTAssertTrue(frames.allSatisfy { !$0.silence })
        XCTAssertEqual(pacer.depthMs, 0)
    }

    func testUnderrunEmitsSilenceWithoutLeavingRunning() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        pacer.push(tone(UplinkPacer.targetMs))
        for _ in 0 ..< 3 {
            _ = pacer.tick(nowNanos: now)
            now += tickNanos
        }
        XCTAssertEqual(pacer.depthMs, 0)

        let frame = pacer.tick(nowNanos: now)
        XCTAssertTrue(frame.silence)
        XCTAssertEqual(frame.samples.count, UplinkPacer.frameSamples)
        XCTAssertEqual(pacer.currentState, .running)
    }

    func testProlongedOutageStarvesAndRebuildsHeadroomBeforeResuming() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        pacer.push(tone(UplinkPacer.targetMs))
        for _ in 0 ..< 3 {
            _ = pacer.tick(nowNanos: now)
            now += tickNanos
        }

        // 1.5 s with no producer audio at all.
        for _ in 0 ..< 75 {
            XCTAssertTrue(pacer.tick(nowNanos: now).silence)
            now += tickNanos
        }
        XCTAssertEqual(pacer.currentState, .starved)

        // Audio is back but below target: still silence, and no source audio is consumed.
        pacer.push(tone(40))
        XCTAssertTrue(pacer.tick(nowNanos: now).silence)
        now += tickNanos
        XCTAssertEqual(pacer.currentState, .starved)
        XCTAssertEqual(pacer.depthMs, 40)

        pacer.push(tone(20))
        XCTAssertFalse(pacer.tick(nowNanos: now).silence)
        XCTAssertEqual(pacer.currentState, .running)
    }

    func testDepthAboveEmergencyCapShearsOnlyThePeak() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        pacer.push(tone(UplinkPacer.targetMs))
        _ = pacer.tick(nowNanos: now)
        now += tickNanos

        pacer.push(tone(500))
        XCTAssertFalse(pacer.tick(nowNanos: now).silence)
        // Shears to the cap, not back to the 60 ms target: that hole is what the wearer heard.
        XCTAssertTrue((UplinkPacer.emergencyCapMs - 20 ... UplinkPacer.emergencyCapMs).contains(pacer.controlDepthMs))
        let stats = pacer.snapshot(nowNanos: now)
        XCTAssertTrue((130 ... 160).contains(stats.overflowDroppedMs), "\(stats.overflowDroppedMs)")
    }

    func testADelaySizedBurstStaysInTheRing() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        pacer.push(tone(UplinkPacer.targetMs))
        _ = pacer.tick(nowNanos: now)
        now += tickNanos

        pacer.push(tone(170))
        XCTAssertFalse(pacer.tick(nowNanos: now).silence)
        XCTAssertGreaterThan(pacer.controlDepthMs, 150)
        XCTAssertEqual(pacer.snapshot(nowNanos: now).overflowDroppedMs, 0)
    }

    func testFastProducerClockStaysInsideEnvelopeForAnHour() {
        let run = simulateDrift(ppm: 300, minutes: 60)

        XCTAssertGreaterThanOrEqual(run.minControlMs, UplinkPacer.lowMs)
        XCTAssertLessThanOrEqual(run.maxControlMs, UplinkPacer.highMs + UplinkPacer.correctionMs)
        XCTAssertEqual(run.stats.silenceFrames, 0)
        XCTAssertEqual(run.stats.overflowDroppedMs, 0)
        XCTAssertEqual(run.stats.driftInsertedMs, 0)
        // 300 ppm over an hour is ~1080 ms of excess audio to shed.
        XCTAssertTrue((900 ... 1300).contains(run.stats.driftDroppedMs), "\(run.stats.driftDroppedMs)")
        XCTAssertLessThan(run.stats.driftCorrections, 200)
    }

    func testSlowProducerClockStaysInsideEnvelopeForAnHour() {
        let run = simulateDrift(ppm: -300, minutes: 60)

        XCTAssertGreaterThanOrEqual(run.minControlMs, UplinkPacer.lowMs - UplinkPacer.correctionMs)
        XCTAssertLessThanOrEqual(run.maxControlMs, UplinkPacer.highMs)
        XCTAssertEqual(run.stats.silenceFrames, 0)
        XCTAssertEqual(run.stats.overflowDroppedMs, 0)
        XCTAssertEqual(run.stats.driftDroppedMs, 0)
        XCTAssertTrue((900 ... 1300).contains(run.stats.driftInsertedMs), "\(run.stats.driftInsertedMs)")
        XCTAssertLessThan(run.stats.driftCorrections, 200)
    }

    func testResetRearmsPreroll() {
        let pacer = UplinkPacer()
        pacer.push(tone(UplinkPacer.targetMs))
        _ = pacer.tick(nowNanos: 0)
        XCTAssertEqual(pacer.currentState, .running)

        pacer.reset()
        XCTAssertEqual(pacer.currentState, .prerolling)
        XCTAssertEqual(pacer.depthMs, 0)
        XCTAssertEqual(pacer.snapshot(nowNanos: 0).framesEmitted, 0)
    }

    /// The managed relay's capture clock asks for 10 ms at a time; the pacer still ticks once per
    /// 20 ms of audio, and every sample comes out once, in order.
    func testAReaderServesHalfFramesWithoutTickingTwice() {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        let reader = PacedPcmReader(pacer: pacer, clock: { now })
        let ramp = (0 ..< UplinkPacer.targetMs * UplinkPacer.samplesPerMs).map { Int16($0 % 30000) }
        pacer.push(ramp)

        var out: [Int16] = []
        for _ in 0 ..< 6 {
            var block = [Int16](repeating: -1, count: 480)
            block.withUnsafeMutableBufferPointer { reader.read(into: $0) }
            out += block
            now += tickNanos / 2
        }

        XCTAssertEqual(out, ramp)
        XCTAssertEqual(pacer.snapshot(nowNanos: now).framesEmitted, 3)
    }

    private struct DriftRun {
        let minControlMs: Int
        let maxControlMs: Int
        let stats: UplinkPacer.Stats
    }

    /// Runs `minutes` of call time with a producer clock offset by `ppm`, one simulated 20 ms
    /// period per iteration. The injected clock is what makes an hour cost milliseconds.
    private func simulateDrift(ppm: Double, minutes: Int) -> DriftRun {
        let pacer = UplinkPacer()
        var now: Int64 = 0
        var minMs = Int.max
        var maxMs = Int.min
        var owed = 0.0
        let samplesPerTick = Double(UplinkPacer.frameSamples) * (1 + ppm / 1_000_000)
        let ticks = minutes * 60 * 1000 / UplinkPacer.frameMs

        pacer.push(tone(UplinkPacer.targetMs))
        for _ in 0 ..< ticks {
            _ = pacer.tick(nowNanos: now)
            minMs = min(minMs, pacer.controlDepthMs)
            maxMs = max(maxMs, pacer.controlDepthMs)
            owed += samplesPerTick
            let whole = Int(owed)
            if whole > 0 {
                pacer.push([Int16](repeating: 0x2020, count: whole))
                owed -= Double(whole)
            }
            now += tickNanos
        }
        return DriftRun(minControlMs: minMs, maxControlMs: maxMs, stats: pacer.snapshot(nowNanos: now))
    }
}
