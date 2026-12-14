@testable import MentraBluetoothSDK
import XCTest

@MainActor
private final class ForgetTransport: MentraLive {
    var commands: [[String: Any]] = []

    override func sendJson(_ jsonOriginal: [String: Any], wakeUp: Bool, requireAck: Bool) {
        commands.append(jsonOriginal)
    }
}

@MainActor
final class MentraLiveForgetTests: XCTestCase {
    private let modelKey = "MentraLiveLastConnectedModelId"

    /// After a saved-peripheral reconnect only the saved model names Mentra Live 2: forgetting must
    /// read it before clearing it, and unpair over the envelope, not Mentra Live 1's JSON.
    func testForgettingASavedMentraLive2UnpairsItAsMentraLive2() {
        let saved = UserDefaults.standard.object(forKey: modelKey)
        defer {
            if let saved { UserDefaults.standard.set(saved, forKey: modelKey) } else {
                UserDefaults.standard.removeObject(forKey: modelKey)
            }
        }
        UserDefaults.standard.set(MentraLivePairingAdvertisement.modelIdLive2, forKey: modelKey)
        let transport = ForgetTransport()
        defer { transport.cleanup() }

        transport.forget()

        XCTAssertFalse(transport.commands.contains { $0["type"] as? String == "unpair" })
        XCTAssertNil(UserDefaults.standard.object(forKey: modelKey))
    }

    func testForgettingAMentraLive1UnpairsItWithItsJson() {
        let saved = UserDefaults.standard.object(forKey: modelKey)
        defer {
            if let saved { UserDefaults.standard.set(saved, forKey: modelKey) } else {
                UserDefaults.standard.removeObject(forKey: modelKey)
            }
        }
        UserDefaults.standard.removeObject(forKey: modelKey)
        let transport = ForgetTransport()
        defer { transport.cleanup() }

        transport.forget()

        XCTAssertTrue(transport.commands.contains { $0["type"] as? String == "unpair" })
    }

    /// Mentra Live 2's reboot is the update wire's request, not Mentra Live 1's JSON event.
    func testRebootingAMentraLive2SendsNoJsonEvent() {
        let saved = UserDefaults.standard.object(forKey: modelKey)
        defer {
            if let saved { UserDefaults.standard.set(saved, forKey: modelKey) } else {
                UserDefaults.standard.removeObject(forKey: modelKey)
            }
        }
        UserDefaults.standard.set(MentraLivePairingAdvertisement.modelIdLive2, forKey: modelKey)
        let transport = ForgetTransport()
        defer { transport.cleanup() }

        transport.sendReboot()

        XCTAssertFalse(transport.commands.contains { $0["type"] as? String == "reboot" })
    }
}
