@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLive2PairingEventsTests: XCTestCase {
    /// The BES's pairing-window and Classic link messages reach the pairing reader, which tells the app.
    func testTheBesPairingMessagesReachThePairingReader() {
        var told: [String] = []
        let sink = Bridge.addEventSink { type, _ in told.append(type) }
        defer { Bridge.removeEventSink(sink) }
        let live = MentraLive2()
        defer { live.cleanup() }

        live.handleLive2Event(MessageNode.Event(
            from: Nodes.bes, type: MessageType.pairingModeEnded.rawValue,
            body: ["reason": "timeout", "window_id": 3], link: "ble"))

        let deadline = Date().addingTimeInterval(2)
        while !told.contains("pairing_mode_ended"), Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        XCTAssertTrue(told.contains("pairing_mode_ended"))
        XCTAssertTrue(MentraLive2.besPairingTypes.contains(.classicLink))
    }
}
