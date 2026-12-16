@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveReadinessExchangeTests: XCTestCase {
    private let scheduler = FakeMentraLiveScheduler()
    private var issued = 0
    private lazy var exchange = MentraLiveReadinessExchange(scheduler: scheduler) { [unowned self] in
        issued += 1
        return "ready-\(issued)"
    }

    private func admit(_ readyId: String?, sid: String?) -> MentraLiveReadiness.GlassesReadyAdmission {
        exchange.admitGlassesReady(pairingPaused: false, hasConnectedPeripheral: true, readyId: readyId, sid: sid)
    }

    func testPollsAtOnceThenEveryTwoAndAHalfSecondsWithOneExchange() {
        var sent: [(check: Int, readyId: String)] = []
        exchange.startPolling { [unowned self] check in sent.append((check, exchange.readyId())) }

        scheduler.advance(by: 0)
        scheduler.advance(by: 7.5)
        XCTAssertEqual(sent.map(\.check), [1, 2, 3, 4])
        XCTAssertEqual(Set(sent.map(\.readyId)), ["ready-1"], "retries repeat the pending exchange")
    }

    func testStoppedPollingSendsNothingMoreAndRestartCountsFromOne() {
        var checks: [Int] = []
        exchange.startPolling { checks.append($0) }
        scheduler.advance(by: 2.5)
        XCTAssertTrue(exchange.stopPolling())
        XCTAssertFalse(exchange.stopPolling())
        scheduler.advance(by: 10)
        XCTAssertEqual(checks, [1, 2])
        XCTAssertEqual(exchange.checkCount, 2)

        exchange.startPolling { checks.append($0) }
        scheduler.advance(by: 0)
        XCTAssertEqual(checks, [1, 2, 1])
        XCTAssertEqual(scheduler.pendingCount, 1)
    }

    func testTheAnswerEndsTheExchangeAndTheNextPhoneReadyStartsANewOne() {
        XCTAssertEqual(exchange.readyId(), "ready-1")
        XCTAssertEqual(admit("ready-1", sid: "s1"), .accept(answersPendingExchange: true))
        XCTAssertEqual(exchange.readyId(), "ready-2")
    }

    func testAnAnswerSupersededByThePendingExchangeIsARepeat() {
        XCTAssertEqual(exchange.readyId(), "ready-1")
        XCTAssertEqual(admit("ready-1", sid: "s1"), .accept(answersPendingExchange: true))
        // The phone asks again (a sid change); a late copy of the first answer arrives first.
        XCTAssertEqual(exchange.readyId(), "ready-2")
        XCTAssertEqual(admit("ready-1", sid: "s1"), .repeated(readyId: "ready-1"))
        XCTAssertEqual(exchange.readyId(), "ready-2", "the pending exchange still waits")
        XCTAssertEqual(admit("ready-2", sid: "s1"), .accept(answersPendingExchange: true))
    }

    func testARestartedGlassesProcessAnswersAnyExchange() {
        XCTAssertEqual(exchange.readyId(), "ready-1")
        XCTAssertEqual(admit("ready-1", sid: "s1"), .accept(answersPendingExchange: true))
        XCTAssertEqual(exchange.readyId(), "ready-2")
        XCTAssertEqual(admit("ready-1", sid: "s2"), .accept(answersPendingExchange: false))
        XCTAssertEqual(exchange.readyId(), "ready-2")
    }

    func testAStaleReadyDuringAPairingPauseRecordsNothing() {
        XCTAssertEqual(exchange.readyId(), "ready-1")
        XCTAssertEqual(
            exchange.admitGlassesReady(pairingPaused: true, hasConnectedPeripheral: false, readyId: "ready-1", sid: "s1"),
            .stalePairingPause
        )
        XCTAssertEqual(exchange.readyId(), "ready-1")
    }

    func testResetForgetsTheExchangeAndTheHandledProcess() {
        XCTAssertEqual(exchange.readyId(), "ready-1")
        XCTAssertEqual(admit("ready-1", sid: "s1"), .accept(answersPendingExchange: true))
        XCTAssertEqual(exchange.readyId(), "ready-2")
        exchange.reset()
        // Same sid, old readyId: no longer a repeat, the BLE session that handled it is over.
        XCTAssertEqual(admit("ready-1", sid: "s1"), .accept(answersPendingExchange: false))
        XCTAssertEqual(exchange.readyId(), "ready-3")
    }
}
