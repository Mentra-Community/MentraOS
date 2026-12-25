@testable import AcsAudioPolicy
import GlassesMediaCore
import XCTest

/// Mirrors Android's `UplinkSenderTest.kt`.
final class UplinkSenderTests: XCTestCase {
    private struct SendFailed: Error {}

    private final class FakeTransport: UplinkTransport {
        var sent: [[Int16]] = []
        private var pending: [(Error?) -> Void] = []
        var autoComplete = true
        var failWith: Error?

        func send(_ frame: [Int16], onComplete: @escaping (Error?) -> Void) {
            sent.append(frame)
            if autoComplete { onComplete(failWith) } else { pending.append(onComplete) }
        }

        func completeAll(_ error: Error? = nil) {
            let drained = pending
            pending.removeAll()
            drained.forEach { $0(error) }
        }
    }

    private func tone(_ ms: Int) -> [Int16] {
        [Int16](repeating: 0x2020, count: ms * UplinkPacer.samplesPerMs)
    }

    private func sender(
        _ pacer: UplinkPacer,
        _ transport: UplinkTransport,
        muted: @escaping () -> Bool = { false },
        log: @escaping (String) -> Void = { _ in },
        logError: @escaping (String, Error?) -> Void = { _, _ in }
    ) -> UplinkSender {
        UplinkSender(pacer: pacer, transport: transport, clock: { 0 }, muted: muted, log: log, logError: logError)
    }

    /// Preroll, then one 20 ms production per period: steady 60 ms of headroom.
    private func pump(_ sender: UplinkSender, _ pacer: UplinkPacer, periods: Int, from: Int = 0) {
        for period in 0 ..< periods {
            sender.pumpOnce(nowNanos: Int64(from + period) * UplinkSender.periodNanos)
            pacer.push(tone(UplinkPacer.frameMs))
        }
    }

    func testAStallSendsOneFrameAndCountsSkippedTicks() {
        let pacer = UplinkPacer()
        let transport = FakeTransport()
        let sender = sender(pacer, transport)
        pacer.push(tone(UplinkPacer.targetMs))

        sender.pumpOnce(nowNanos: 0)
        pacer.push(tone(UplinkPacer.frameMs))
        sender.pumpOnce(nowNanos: 20_000_000)
        pacer.push(tone(UplinkPacer.frameMs))
        // 80 ms stall: this wake is 60 ms past its 40 ms deadline.
        sender.pumpOnce(nowNanos: 100_000_000)

        XCTAssertEqual(transport.sent.count, 3)
        let stats = sender.stats()
        XCTAssertEqual(stats.framesSubmitted, 3)
        XCTAssertEqual(stats.skippedTicks, 3)
        XCTAssertEqual(stats.tickLateMaxMs, 60)

        // Re-based on now, so the next period is 20 ms out rather than three frames replayed.
        pacer.push(tone(UplinkPacer.frameMs))
        sender.pumpOnce(nowNanos: 120_000_000)
        XCTAssertEqual(transport.sent.count, 4)
        XCTAssertEqual(sender.stats().skippedTicks, 3)
    }

    func testEverySubmissionIsAFullFrameUntilCompletion() {
        let pacer = UplinkPacer()
        let transport = FakeTransport()
        transport.autoComplete = false
        let sender = sender(pacer, transport)
        pacer.push(tone(UplinkPacer.targetMs))

        pump(sender, pacer, periods: 5)

        XCTAssertEqual(transport.sent.count, 5)
        for frame in transport.sent {
            XCTAssertEqual(frame.count, UplinkPacer.frameSamples)
            XCTAssertTrue(frame.allSatisfy { $0 == 0x2020 })
        }
        XCTAssertEqual(sender.stats().inFlight, 5)

        transport.completeAll()
        XCTAssertEqual(sender.stats().inFlight, 0)
        XCTAssertEqual(sender.stats().sendFailures, 0)
    }

    func testAFailedSendIsSurfacedNotSwallowed() {
        let pacer = UplinkPacer()
        let transport = FakeTransport()
        transport.failWith = SendFailed()
        var errors: [String] = []
        let sender = sender(pacer, transport, logError: { message, _ in errors.append(message) })
        pacer.push(tone(UplinkPacer.targetMs))

        sender.pumpOnce(nowNanos: 0)

        XCTAssertEqual(sender.stats().sendFailures, 1)
        XCTAssertEqual(errors.count, 1)
        XCTAssertTrue(errors[0].contains("sendRawAudioBuffer failed"))
        XCTAssertTrue(errors[0].contains("total=1"))
    }

    func testBackpressureStopsFeedingWhileAcsIsBehind() {
        let pacer = UplinkPacer()
        let transport = FakeTransport()
        transport.autoComplete = false
        let sender = sender(pacer, transport)
        pacer.push(tone(UplinkPacer.targetMs))

        pump(sender, pacer, periods: UplinkSender.maxInFlight + 5)

        XCTAssertEqual(transport.sent.count, UplinkSender.maxInFlight)
        XCTAssertEqual(sender.stats().backpressureDrops, 5)

        transport.completeAll()
        pump(sender, pacer, periods: 1, from: UplinkSender.maxInFlight + 5)
        XCTAssertEqual(transport.sent.count, UplinkSender.maxInFlight + 1)
    }

    func testLogsOneP8LinePerSecond() {
        let pacer = UplinkPacer()
        var logs: [String] = []
        let sender = sender(pacer, FakeTransport(), log: { logs.append($0) })
        pacer.push(tone(UplinkPacer.targetMs))

        // 0 ..< 2000 ms: one 1 Hz boundary crossed.
        pump(sender, pacer, periods: 100)

        let lines = logs.filter { $0.hasPrefix("P8 audio-up state=") }
        XCTAssertEqual(lines.count, 1)
        for expected in ["state=RUNNING", "depthMs=60", "targetMs=60", "silenceFrames=0", "skippedTicks=0",
                         "sendFailures=0", "backpressureDrops=0", "pcmMeanAbs=-1"]
        {
            XCTAssertTrue(lines[0].contains(expected), "\(expected) missing from \(lines[0])")
        }
    }

    /// The gate exists for the gap between `pacer.tick` and `transport.send`: no clearing of
    /// upstream buffers can catch a frame that has already been popped.
    func testAMuteBetweenTickAndSendIsStillHonoured() throws {
        let pacer = UplinkPacer()
        let transport = FakeTransport()
        var muted = false
        let sender = sender(pacer, transport, muted: { muted })
        pacer.push(tone(UplinkPacer.targetMs * 2))

        sender.pumpOnce(nowNanos: 0)
        XCTAssertTrue(try XCTUnwrap(transport.sent.last?.contains { $0 != 0 }))

        muted = true
        sender.pumpOnce(nowNanos: UplinkSender.periodNanos)

        // Silence, not a gap: the cadence ACS reads as a healthy stream has to continue.
        XCTAssertEqual(transport.sent.count, 2)
        XCTAssertEqual(transport.sent.last?.count, UplinkPacer.frameSamples)
        XCTAssertTrue(try XCTUnwrap(transport.sent.last?.allSatisfy { $0 == 0 }))
        XCTAssertEqual(sender.stats().mutedFrames, 1)
    }

    /// Silence the pacer made itself is not the gate's work; counting it would make `mutedFrames`
    /// read as suppressed speech during every preroll.
    func testPacerSilenceIsNotCountedAsMutedVoice() {
        let sender = sender(UplinkPacer(), FakeTransport(), muted: { true })
        sender.pumpOnce(nowNanos: 0)
        XCTAssertEqual(sender.stats().mutedFrames, 0)
    }

    /// Whatever ACS already accepted still plays out after a mute; that drain is measured.
    func testMuteTailIsMeasuredFromTheDrainOfAlreadySubmittedBuffers() {
        let pacer = UplinkPacer()
        let transport = FakeTransport()
        transport.autoComplete = false
        var muted = false
        var logs: [String] = []
        let sender = sender(pacer, transport, muted: { muted }, log: { logs.append($0) })
        pacer.push(tone(UplinkPacer.targetMs))

        pump(sender, pacer, periods: 5)
        XCTAssertEqual(sender.stats().inFlight, 5)
        XCTAssertNil(sender.stats().muteTailMs)

        muted = true
        sender.pumpOnce(nowNanos: 5 * UplinkSender.periodNanos)
        XCTAssertNil(sender.stats().muteTailMs)

        transport.completeAll()
        sender.pumpOnce(nowNanos: 8 * UplinkSender.periodNanos)

        XCTAssertEqual(sender.stats().muteTailMs, 60)
        XCTAssertTrue(logs.contains { $0.contains("muteTailMs=60") })
    }

    func testUnmutingArmsTheNextMuteTailMeasurement() {
        let pacer = UplinkPacer()
        var muted = false
        let sender = sender(pacer, FakeTransport(), muted: { muted })
        pacer.push(tone(UplinkPacer.targetMs))

        muted = true
        pump(sender, pacer, periods: 2)
        XCTAssertEqual(sender.stats().muteTailMs, 20)

        muted = false
        pump(sender, pacer, periods: 2, from: 2)
        muted = true
        sender.pumpOnce(nowNanos: 4 * UplinkSender.periodNanos)
        sender.pumpOnce(nowNanos: 9 * UplinkSender.periodNanos)

        XCTAssertEqual(sender.stats().muteTailMs, 100)
    }

    func testASecondStartIsANoOp() {
        let lock = NSLock()
        var logs: [String] = []
        let sender = UplinkSender(pacer: UplinkPacer(), transport: FakeTransport(), log: { line in
            lock.lock(); logs.append(line); lock.unlock()
        }, logError: { _, _ in })

        sender.start()
        sender.start()
        XCTAssertTrue(sender.isRunning)
        sender.stop()
        sender.stop()

        XCTAssertFalse(sender.isRunning)
        lock.lock()
        defer { lock.unlock() }
        XCTAssertEqual(logs.filter { $0.contains("sender started") }.count, 1)
        XCTAssertEqual(logs.filter { $0.contains("already started") }.count, 1)
        XCTAssertEqual(logs.filter { $0.contains("sender stopped") }.count, 1)
    }

    /// The real thread, on the real clock: about fifty frames a second, never a burst.
    /// How exactly a thread wakes is the machine's: a virtual Mac can wake every 20 ms sleep
    /// tens of ms late. So a bare 20 ms loop runs alongside, about 25 wakes on a real Mac, and
    /// the sender must keep up with it.
    func testTheRunningSenderPacesFiftyFramesASecond() {
        var windows: [String] = []
        for _ in 0 ..< 3 {
            let (sent, wakes) = framesAndBareWakesInHalfASecond()
            XCTAssertLessThanOrEqual(sent, 30, "\(sent) frames in 500 ms")
            if sent >= min(wakes, 25) * 4 / 5 { return }
            windows.append("\(sent) frames, \(wakes) wakes")
        }
        XCTFail("The sender fell behind a bare 20 ms loop in 500 ms: \(windows)")
    }

    private func framesAndBareWakesInHalfASecond() -> (sent: Int, wakes: Int) {
        let lock = NSLock()
        var sent = 0
        var wakes = 0
        var running = true
        final class Counting: UplinkTransport {
            let onSend: () -> Void
            init(_ onSend: @escaping () -> Void) {
                self.onSend = onSend
            }

            func send(_: [Int16], onComplete: @escaping (Error?) -> Void) {
                onSend()
                onComplete(nil)
            }
        }
        let bare = Thread {
            var next = MonotonicClock.nanos()
            while true {
                lock.lock()
                let go = running
                if go { wakes += 1 }
                lock.unlock()
                guard go else { return }
                let now = MonotonicClock.nanos()
                next = now - next >= UplinkSender.periodNanos ? now + UplinkSender.periodNanos : next + UplinkSender.periodNanos
                var request = timespec(tv_sec: 0, tv_nsec: Int(max(0, next - now)))
                nanosleep(&request, nil)
            }
        }
        bare.qualityOfService = .userInteractive
        let sender = UplinkSender(pacer: UplinkPacer(), transport: Counting { lock.lock(); sent += 1; lock.unlock() },
                                  log: { _ in }, logError: { _, _ in })
        bare.start()
        sender.start()
        Thread.sleep(forTimeInterval: 0.5)
        sender.stop()
        lock.lock()
        defer { lock.unlock() }
        running = false
        return (sent, wakes)
    }
}

final class AcsTimestampTests: XCTestCase {
    func testPrefersAnAdvancingStreamClock() {
        XCTAssertEqual(AcsTimestamp.resolve(streamTicks: 500, captureNanos: 1_000_000, lastTicks: 100), 500)
    }

    func testFallsBackToCaptureTimeInHundredNanosecondTicks() {
        XCTAssertEqual(AcsTimestamp.resolve(streamTicks: 0, captureNanos: 1_000_000, lastTicks: 0), 10000)
    }

    func testNeverRepeatsOrGoesBackwards() {
        XCTAssertEqual(AcsTimestamp.resolve(streamTicks: 0, captureNanos: 1_000_000, lastTicks: 10000), 10001)
        XCTAssertEqual(AcsTimestamp.resolve(streamTicks: 0, captureNanos: 0, lastTicks: 7), 8)
    }
}

final class GlassesPcmRoutingTests: XCTestCase {
    /// Both sources carry the same room; both on is an echo no participant can mute.
    func testExactlyOneSourceOfTheWearersVoiceIsEverOn() {
        for softap in [true, false] {
            for enabled in [true, false] {
                let routing = GlassesPcmRouting.decide(softap: softap, enabled: enabled)
                XCTAssertFalse(routing.relayPcm && routing.externalPcm)
            }
        }
    }

    /// SoftAP publishes video only, so the wearer's voice is the BLE LC3 PCM the host pushes.
    func testASoftApCallTakesTheWearerFromTheHostsBleLc3Pcm() {
        XCTAssertEqual(GlassesPcmRouting.decide(softap: true, enabled: true), GlassesPcmRouting(relayPcm: false, externalPcm: true))
    }

    func testAWhepCallKeepsTakingTheWearerFromTheRelayTrack() {
        XCTAssertEqual(GlassesPcmRouting.decide(softap: false, enabled: true), GlassesPcmRouting(relayPcm: true, externalPcm: false))
    }

    /// A push that survives a mute or a source switch is the wearer heard when they asked not to be.
    func testDisablingClosesBothGatesOnEitherTransport() {
        for softap in [true, false] {
            XCTAssertEqual(GlassesPcmRouting.decide(softap: softap, enabled: false), GlassesPcmRouting(relayPcm: false, externalPcm: false))
        }
    }
}
