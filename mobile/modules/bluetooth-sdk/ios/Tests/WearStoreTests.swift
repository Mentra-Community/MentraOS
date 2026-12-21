@testable import MentraBluetoothSDK
import XCTest

final class WearStoreTests: XCTestCase {
    func testAChangeIsAnnouncedOnceWithItsNewStateAndTimeTogether() {
        let before = WearStatus(state: .notWorn, changedAt: 1000)
        // applyState stores the time first: the dispatch can see the new time with the old state.
        let midWrite = WearStatus(state: .notWorn, changedAt: 2000)
        let after = WearStatus(state: .worn, changedAt: 2000)
        XCTAssertFalse(WearStore.isNewState(before, midWrite))
        XCTAssertTrue(WearStore.isNewState(midWrite, after))
        XCTAssertFalse(WearStore.isNewState(after, after))
        XCTAssertFalse(WearStore.isNewState(nil, after))
    }

    func testTheGlassesSendConfirmedAndSensingAsNumbers() {
        let body: [String: Any] = ["on": NSNumber(value: 1), "confirmed": NSNumber(value: 1), "sensing": NSNumber(value: 0)]
        XCTAssertEqual(WearStore.flag(body, "on"), true)
        XCTAssertEqual(WearStore.flag(body, "confirmed"), true)
        XCTAssertEqual(WearStore.flag(body, "sensing"), false)
        XCTAssertNil(WearStore.flag(body, "missing"))
    }

    func testOnlyASettledSensingReportIsWornOrNotWorn() {
        XCTAssertEqual(WearStore.derive(on: true, sensing: true, confirmed: true), .worn)
        XCTAssertEqual(WearStore.derive(on: false, sensing: true, confirmed: true), .notWorn)
        XCTAssertEqual(WearStore.derive(on: true, sensing: false, confirmed: true), .unknown)
        XCTAssertEqual(WearStore.derive(on: true, sensing: true, confirmed: false), .unknown)
        XCTAssertEqual(WearStore.derive(on: true, sensing: nil, confirmed: nil), .worn)
    }

    func testOnlyAnAnswerToTheSetSettlesIt() {
        XCTAssertTrue(WearStore.answersTimeoutSet(["ms": 300_000, "ok": true], requestedMs: 300_000))
        XCTAssertFalse(WearStore.answersTimeoutSet(["ms": 1_200_000, "ok": true], requestedMs: 300_000))
        XCTAssertTrue(WearStore.answersTimeoutSet(["ms": 1_200_000, "ok": false], requestedMs: 300_000))
        XCTAssertTrue(WearStore.answersTimeoutSet(["ok": false, "code": "unknown_type"], requestedMs: 300_000))
    }
}
