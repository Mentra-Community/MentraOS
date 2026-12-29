import CoreBluetooth
import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class MentraLiveConnectFailureTests: XCTestCase {
    func testAuthFailureClassifierCoversError14AndInsufficientSecurityOnly() {
        XCTAssertTrue(MentraLiveConnectFailure.isPairingAuthFailure(
            NSError(domain: CBErrorDomain, code: CBError.peerRemovedPairingInformation.rawValue)
        ))
        XCTAssertTrue(MentraLiveConnectFailure.isPairingAuthFailure(
            NSError(domain: CBATTErrorDomain, code: CBATTError.insufficientAuthentication.rawValue)
        ))
        XCTAssertTrue(MentraLiveConnectFailure.isPairingAuthFailure(
            NSError(domain: CBATTErrorDomain, code: CBATTError.insufficientEncryption.rawValue)
        ))
        // A plain remote disconnect (the glasses' 0x14 refusal) and timeouts are not.
        XCTAssertFalse(MentraLiveConnectFailure.isPairingAuthFailure(
            NSError(domain: CBErrorDomain, code: CBError.peripheralDisconnected.rawValue)
        ))
        XCTAssertFalse(MentraLiveConnectFailure.isPairingAuthFailure(
            NSError(domain: CBErrorDomain, code: CBError.connectionTimeout.rawValue)
        ))
        XCTAssertFalse(MentraLiveConnectFailure.isPairingAuthFailure(nil))
    }

    func testALinkTheGlassesEndBeforeItsServiceIsTheirRefusal() {
        let disconnected = NSError(domain: CBErrorDomain, code: CBError.peripheralDisconnected.rawValue)
        XCTAssertTrue(MentraLiveConnectFailure.isRefusedBeforeService(disconnected, droppedBeforeService: true))
        // An owner's session finds the service first; a timeout is the radio; nil is our own cancel.
        XCTAssertFalse(MentraLiveConnectFailure.isRefusedBeforeService(disconnected, droppedBeforeService: false))
        XCTAssertFalse(MentraLiveConnectFailure.isRefusedBeforeService(
            NSError(domain: CBErrorDomain, code: CBError.connectionTimeout.rawValue), droppedBeforeService: true
        ))
        XCTAssertFalse(MentraLiveConnectFailure.isRefusedBeforeService(nil, droppedBeforeService: true))
    }

    func testClassify() {
        let peerRemoved = NSError(domain: CBErrorDomain, code: CBError.peerRemovedPairingInformation.rawValue)
        let insufficientAuth = NSError(domain: CBATTErrorDomain, code: CBATTError.insufficientAuthentication.rawValue)
        let disconnected = NSError(domain: CBErrorDomain, code: CBError.peripheralDisconnected.rawValue)
        let timeout = NSError(domain: CBErrorDomain, code: CBError.connectionTimeout.rawValue)
        let cases: [(String, NSError?, dropped: Bool, explicit: Bool, MentraLiveConnectFailure)] = [
            ("stale iOS bond on an explicit attempt", peerRemoved, false, true, .staleIosBond),
            ("stale iOS bond on a reconnect is an auth failure", peerRemoved, false, false,
             .authFailure(code: CBError.peerRemovedPairingInformation.rawValue)),
            ("insufficient authentication", insufficientAuth, true, true,
             .authFailure(code: CBATTError.insufficientAuthentication.rawValue)),
            ("dropped before the service", disconnected, true, false,
             .refusedBeforeService(code: CBError.peripheralDisconnected.rawValue)),
            ("dropped after the service", disconnected, false, false, .other),
            ("timeout before the service", timeout, true, false, .other),
            ("our own cancel", nil, true, true, .other),
        ]
        for (label, error, dropped, explicit, expected) in cases {
            XCTAssertEqual(
                MentraLiveConnectFailure.classify(error, droppedBeforeService: dropped, explicitPairingAttempt: explicit),
                expected,
                label
            )
        }
    }
}
