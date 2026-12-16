import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class MentraLiveReadinessTests: XCTestCase {
    typealias Readiness = MentraLiveReadiness

    func testGlassesReadyAdmission() {
        typealias Admission = Readiness.GlassesReadyAdmission
        let cases: [(String, Bool, Bool, String?, String?, String?, String?, Admission)] = [
            // label, paused, connected, readyId, sid, pendingReadyId, readyGlassesSessionId
            ("queued from a link left for a pairing window", true, false, "r1", "s1", "r1", nil, .stalePairingPause),
            ("paused but on a live GATT", true, true, nil, "s1", nil, nil, .accept(answersPendingExchange: false)),
            ("unsolicited, no readyId", false, true, nil, "s1", "r1", "s1", .accept(answersPendingExchange: false)),
            ("answers the pending exchange", false, true, "r1", "s1", "r1", "s1", .accept(answersPendingExchange: true)),
            ("old exchange, same process", false, true, "r0", "s1", "r1", "s1", .repeated(readyId: "r0")),
            ("old exchange, restarted process", false, true, "r0", "s2", "r1", "s1", .accept(answersPendingExchange: false)),
            ("no sid either time", false, true, "r0", nil, nil, nil, .repeated(readyId: "r0")),
        ]
        for (label, paused, connected, readyId, sid, pending, readySid, expected) in cases {
            XCTAssertEqual(
                Readiness.glassesReadyAdmission(
                    pairingPaused: paused, hasConnectedPeripheral: connected, readyId: readyId, sid: sid,
                    pendingReadyId: pending, readyGlassesSessionId: readySid
                ),
                expected,
                label
            )
        }
    }

    func testSessionIdChange() {
        typealias Change = Readiness.SessionIdChange
        let cases: [(String, String?, String?, Bool, Change)] = [
            ("pre-sid glasses", nil, nil, true, .none),
            ("empty sid", "", "s1", true, .none),
            ("same sid", "s1", "s1", true, .none),
            ("first sid while readiness runs", "s1", nil, false, .record(sid: "s1")),
            ("first sid on an established session", "s1", nil, true, .restarted(previous: nil, sid: "s1")),
            ("new sid before readiness completes", "s2", "s1", false, .restarted(previous: "s1", sid: "s2")),
            ("new sid", "s2", "s1", true, .restarted(previous: "s1", sid: "s2")),
        ]
        for (label, sid, previous, completed, expected) in cases {
            XCTAssertEqual(
                Readiness.sessionIdChange(sid: sid, previous: previous, readinessCompletedThisBleSession: completed),
                expected,
                label
            )
        }
    }

    func testHeartbeatAction() {
        typealias Action = Readiness.HeartbeatAction
        let cases: [(String, Int, Int, Bool, Action)] = [
            ("booting, too low to pair", 0, 20, true, .batteryTooLowToPair),
            ("booting, low battery", 0, 1, false, .batteryTooLowToPair),
            ("booting", 0, 21, true, .socBooting(batteryLevel: 21)),
            ("booting, no reading", 0, 0, false, .socBooting(batteryLevel: nil)),
            ("ready on a new link", 1, 80, false, .socReady(batteryLevel: 80, sendPhoneReady: true)),
            ("ready, already booted", 1, 80, true, .socReady(batteryLevel: 80, sendPhoneReady: false)),
            ("ready, low battery is no failure", 1, 10, false, .socReady(batteryLevel: 10, sendPhoneReady: true)),
            ("no readiness field value", 2, 50, false, .batteryOnly(batteryLevel: 50)),
            ("nothing", 2, 0, true, .batteryOnly(batteryLevel: nil)),
        ]
        for (label, ready, percentage, booted, expected) in cases {
            XCTAssertEqual(
                Readiness.heartbeatAction(ready: ready, percentage: percentage, fullyBooted: booted),
                expected,
                label
            )
        }
    }
}
