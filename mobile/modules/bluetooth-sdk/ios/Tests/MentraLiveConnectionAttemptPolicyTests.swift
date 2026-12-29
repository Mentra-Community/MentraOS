import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class MentraLiveConnectionAttemptPolicyTests: XCTestCase {
    typealias Policy = MentraLiveConnectionAttemptPolicy
    typealias Messages = Policy.PairingSessionMessages

    private func messages(
        secureTarget: Bool = false,
        savedSecure: Bool = false,
        pairingInfoSeen: Bool = false,
        recentTrailer: Bool = false,
        explicit: Bool = false,
        pairSelectSent: Bool = false
    ) -> Messages {
        Policy.pairingSessionMessages(
            securePairingTarget: secureTarget,
            savedGlassesSecureFirmware: savedSecure,
            pairingInfoSeenThisSession: pairingInfoSeen,
            recentSecureTrailer: recentTrailer,
            explicitPairing: explicit,
            pairSelectSent: pairSelectSent
        )
    }

    func testPairingSessionMessages() {
        let cases: [(String, Messages, Messages)] = [
            ("legacy glasses get nothing", messages(explicit: true), []),
            ("an explicit attempt to secure glasses", messages(secureTarget: true, explicit: true), [.hello, .pairSelect]),
            ("a reconnect to secure glasses says hello only", messages(savedSecure: true), [.hello]),
            ("a secure pairing_info on this link", messages(pairingInfoSeen: true), [.hello]),
            ("a recent trailer is a hint to speak the protocol", messages(recentTrailer: true, explicit: true), [.hello]),
            ("pair_select follows only the secure target", messages(savedSecure: true, explicit: true), [.hello]),
            ("an automatic link to a secure target", messages(secureTarget: true), [.hello]),
            ("pair_select once per session", messages(secureTarget: true, explicit: true, pairSelectSent: true), [.hello]),
        ]
        for (label, actual, expected) in cases {
            XCTAssertEqual(actual, expected, label)
        }
    }

    func testReconnectPlan() {
        typealias Plan = Policy.ReconnectPlan
        let cases: [(String, Bool, Bool, Bool, Plan)] = [
            // label, killed, blocked, paused
            ("killed wins", true, true, true, .killed),
            ("blocked while paused watches the advertisement", false, true, true, .blocked(watchScan: true)),
            ("blocked after a rejection", false, true, false, .blocked(watchScan: false)),
            ("free", false, false, true, .attempt),
        ]
        for (label, killed, blocked, paused, expected) in cases {
            XCTAssertEqual(
                Policy.reconnectPlan(
                    isKilled: killed, automaticConnectBlocked: blocked, pairingPaused: paused,
                    forDroppedPeripheral: true, isConnecting: false, hasLinkedPeripheral: false
                ),
                expected,
                label
            )
        }
    }

    func testLinkLostAction() {
        typealias Action = Policy.LinkLostAction
        let cases: [(String, Bool, Bool, Bool, Bool, Action)] = [
            // label, failure stops, waiting for owner commit, explicit, killed
            ("the connect failure stopped reconnecting", true, true, true, false, .stayDisconnected),
            ("secure pairing dropped before the owner commit", false, true, true, false, .failPairing),
            ("an automatic link waiting for the commit reconnects", false, true, false, false, .reconnect),
            ("an explicit attempt not waiting reconnects", false, false, true, false, .reconnect),
            ("a dead manager stays down", false, false, false, true, .stayDisconnected),
            ("the pairing failure is reported even when killed", false, true, true, true, .failPairing),
        ]
        for (label, stops, waiting, explicit, killed, expected) in cases {
            XCTAssertEqual(
                Policy.linkLostAction(
                    connectFailureStops: stops, waitingForOwnerCommit: waiting, explicitPairing: explicit, isKilled: killed
                ),
                expected,
                label
            )
        }
    }
}
