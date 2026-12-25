@testable import MentraBluetoothSDK
import XCTest

/// Mentra Live 2 answers the phone's requests; each answer reaches what the SDK waits for: the
/// settings ack, the LED response and the crash-report ack for the phone's own request, failures
/// included.
@MainActor
final class MentraLive2AnswersTests: XCTestCase {
    private let failed = MessageNode.Answer(body: nil, code: "camera_busy", message: "Camera is busy")

    func testAFailedSettingIsASettingsAckErrorForItsRequest() {
        let told = told { live in
            live.emitSettingsAnswer("camera_fov", request: ["request_id": "settings-1"], self.failed)
            // A BES touch gesture setting it refused is a failure too.
            live.emitSettingsAnswer(MessageType.touchGestureDefault.rawValue, request: ["request_id": "settings-2"],
                                    MessageNode.Answer(body: nil, code: "invalid", message: "invalid"))
            // An ok for a setting sent with no request_id: no one waits.
            live.emitSettingsAnswer("button_photo", request: [:], MessageNode.Answer(body: [:], code: nil, message: nil))
        }
        let acks = told.filter { $0.0 == "settings_ack" }.map(\.1)
        XCTAssertEqual(acks.count, 2)
        XCTAssertEqual(acks.first?["requestId"] as? String, "settings-1")
        XCTAssertEqual(acks.first?["status"] as? String, "error")
        XCTAssertEqual(acks.first?["errorCode"] as? String, "camera_busy")
        XCTAssertEqual(acks.first?["setting"] as? String, "camera_fov")
        XCTAssertEqual(acks.last?["status"] as? String, "error")
    }

    func testTheLedAndCrashReportAnswersReachTheirWaiters() {
        let told = told { _ in
            MentraLive2.emitRgbLedAnswer(request: ["requestId": "led-1"], self.failed)
            MentraLive2.emitBesCrashReportedAck(request: ["incidentKey": "k1", "reportId": "rep_1"],
                                               MessageNode.Answer(body: nil, code: "unknown_incident", message: "unknown"))
        }
        let led = told.first { $0.0 == "rgb_led_control_response" }?.1
        XCTAssertEqual(led?["requestId"] as? String, "led-1")
        XCTAssertEqual(led?["state"] as? String, "error")
        XCTAssertEqual(led?["errorMessage"] as? String, "Camera is busy")
        let ack = told.first { $0.0 == "bes_crash_reported_ack" }?.1
        XCTAssertEqual(ack?["incidentKey"] as? String, "k1")
        XCTAssertEqual(ack?["ok"] as? Bool, false)
        XCTAssertEqual(ack?["error"] as? String, "unknown_incident")
    }

    /// The stream status and Wi-Fi payloads name the ASG client's transport session this way.
    func testASessionIsEightHexDigits() {
        XCTAssertEqual(MentraLive2.live2Sid(0xBEEF), "0000beef")
    }

    private func told(_ work: (MentraLive2) -> Void) -> [(String, [String: Any])] {
        var told: [(String, [String: Any])] = []
        let sink = Bridge.addEventSink { type, body in told.append((type, body)) }
        defer { Bridge.removeEventSink(sink) }
        let live = MentraLive2()
        defer { live.cleanup() }
        work(live)
        return told
    }
}
