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
private final class ForgetTransport2: MentraLive2 {
    var commands: [[String: Any]] = []

    override func sendJson(_ jsonOriginal: [String: Any], wakeUp: Bool, requireAck: Bool) {
        commands.append(jsonOriginal)
    }
}

@MainActor
final class MentraLiveForgetTests: XCTestCase {
    /// Mentra Live 2 unpairs over its message channel, not Mentra Live 1's JSON.
    func testForgettingAMentraLive2SendsNoJsonUnpair() {
        let transport = ForgetTransport2()
        defer { transport.cleanup() }

        transport.forget()

        XCTAssertFalse(transport.commands.contains { $0["type"] as? String == "unpair" })
    }

    func testForgettingAMentraLive1UnpairsItWithItsJson() {
        let transport = ForgetTransport()
        defer { transport.cleanup() }

        transport.forget()

        XCTAssertTrue(transport.commands.contains { $0["type"] as? String == "unpair" })
    }

    /// Mentra Live 2's reboot is the update wire's request, not Mentra Live 1's JSON event.
    func testRebootingAMentraLive2SendsNoJsonEvent() {
        let transport = ForgetTransport2()
        defer { transport.cleanup() }

        transport.sendReboot()

        XCTAssertFalse(transport.commands.contains { $0["type"] as? String == "reboot" })
    }
}
