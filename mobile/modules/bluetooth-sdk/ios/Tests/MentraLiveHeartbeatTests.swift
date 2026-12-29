@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveHeartbeatTests: XCTestCase {
    private let scheduler = FakeMentraLiveScheduler()
    private lazy var heartbeat = MentraLiveHeartbeat(scheduler: scheduler) { [unowned self] in scheduler.now }

    func testBeatsEveryThirtySecondsFromStartUntilStopped() {
        var due: [TimeInterval] = []
        heartbeat.start { [unowned self] in due.append(scheduler.now) }

        scheduler.advance(by: 95)
        XCTAssertEqual(due, [30, 60, 90])
        heartbeat.stop()
        scheduler.advance(by: 60)
        XCTAssertEqual(due, [30, 60, 90])
    }

    func testRestartReplacesTheTimer() {
        var due = 0
        heartbeat.start { due += 1 }
        scheduler.advance(by: 20)
        heartbeat.start { due += 1 }
        scheduler.advance(by: 20)
        XCTAssertEqual(due, 0)
        scheduler.advance(by: 10)
        XCTAssertEqual(due, 1)
        XCTAssertEqual(scheduler.pendingCount, 1)
    }

    func testAsksForTheBatteryEveryTenthHeartbeatSent() {
        heartbeat.start {}
        let beats = (0 ..< 20).map { _ in heartbeat.beat(linkReady: true) }
        XCTAssertEqual(beats.first, .send(counter: 0, requestBattery: false))
        XCTAssertEqual(beats[9], .send(counter: 9, requestBattery: true))
        XCTAssertEqual(beats[19], .send(counter: 19, requestBattery: true))
        XCTAssertEqual(beats.filter { if case .send(_, true) = $0 { return true } else { return false } }.count, 2)
    }

    func testSkippedBeatsDoNotCount() {
        heartbeat.start {}
        XCTAssertEqual(heartbeat.beat(linkReady: false), .linkNotReady)
        XCTAssertEqual(heartbeat.beat(linkReady: true), .send(counter: 0, requestBattery: false))
        XCTAssertEqual(heartbeat.sentCount, 1)
    }

    func testStopAndStartCountFromZeroAgain() {
        heartbeat.start {}
        _ = heartbeat.beat(linkReady: true)
        _ = heartbeat.beat(linkReady: true)
        heartbeat.stop()
        XCTAssertEqual(heartbeat.sentCount, 0)
        heartbeat.start {}
        XCTAssertEqual(heartbeat.beat(linkReady: true), .send(counter: 0, requestBattery: false))
    }

    func testABesUpdateHoldsHeartbeatsForTheLeaseAfterItsLastReport() {
        heartbeat.start {}
        heartbeat.besOtaActive()
        scheduler.advance(by: 100)
        XCTAssertEqual(heartbeat.beat(linkReady: true), .besOtaOwnsUart)
        heartbeat.besOtaActive() // progress refreshes the lease
        scheduler.advance(by: 119)
        XCTAssertEqual(heartbeat.beat(linkReady: true), .besOtaOwnsUart)
        scheduler.advance(by: 1)
        XCTAssertEqual(heartbeat.beat(linkReady: true), .send(counter: 0, requestBattery: false))
    }

    func testTheBesLeaseOutlivesAStopAndEndsWithTheUpdate() {
        heartbeat.besOtaActive()
        heartbeat.stop()
        heartbeat.start {}
        XCTAssertEqual(heartbeat.beat(linkReady: true), .besOtaOwnsUart)
        heartbeat.besOtaEnded()
        XCTAssertEqual(heartbeat.beat(linkReady: true), .send(counter: 0, requestBattery: false))
    }

    func testANotReadyLinkWinsOverTheBesLease() {
        heartbeat.besOtaActive()
        XCTAssertEqual(heartbeat.beat(linkReady: false), .linkNotReady)
    }
}
