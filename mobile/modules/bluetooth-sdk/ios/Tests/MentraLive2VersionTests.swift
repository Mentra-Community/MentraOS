@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLive2VersionTests: XCTestCase {
    /// Mentra Live 2 answers `version` once; the SDK's request must complete from that answer.
    func testMentraLive2VersionAnswerCompletesTheSdkRequest() {
        let accumulator = VersionInfoResponseAccumulator(expectedRequestId: "request-1")
        let delivered = expectation(description: "version_info")
        var outcome: VersionInfoAccumulatorOutcome?
        var answer: [String: Any] = [:]
        let sink = Bridge.addEventSink { type, body in
            guard type == "version_info" else { return }
            answer = body
            outcome = accumulator.accept(body)
            delivered.fulfill()
        }
        defer { Bridge.removeEventSink(sink) }
        let live = MentraLive2()
        defer { live.cleanup() }

        live.handleLive2Version(["asg": "52", "bes": "3.5.0.12", "system": "20261214"], requestId: "request-1")

        wait(for: [delivered], timeout: 2)
        guard case let .complete(result) = outcome else { return XCTFail("the request never completes") }
        XCTAssertEqual(result.buildNumber, "52")
        XCTAssertEqual(result.besFirmwareVersion, "3.5.0.12")
        // The system version goes where the update check reads it.
        XCTAssertEqual(answer["mtkFirmwareVersion"] as? String, "20261214")
        XCTAssertEqual(DeviceStore.shared.get("glasses", "mtkFirmwareVersion") as? String, "20261214")
        // What every Live 2 client supports, for the update transfer's Wi-Fi link.
        XCTAssertEqual(DeviceStore.shared.get("glasses", "hotspotOtaVersion") as? Int, 1)
        XCTAssertEqual(answer[VersionInfoResponseAccumulator.responseRequestIdKey] as? String, "request-1")
        // Every Mentra Live 2 ASG client takes the Wi-Fi forget and saved-networks protocol.
        XCTAssertEqual(answer["versionInfoType"] as? String, "version_info")
        XCTAssertEqual(answer["wifiForgetResultVersion"] as? Int, 1)
        XCTAssertEqual(answer["savedWifiNetworksVersion"] as? Int, 1)
    }

    /// A version answer whose BES the glasses have not proven yet leaves no earlier version behind.
    func testAnAnswerWithoutAProvenBesClearsTheBesVersion() {
        let live = MentraLive2()
        defer { live.cleanup() }
        DeviceStore.shared.apply("glasses", "besFirmwareVersion", "3.5.0.12")

        live.handleLive2Version(["asg": "52", "bes": "", "system": "20261214"], requestId: nil)

        XCTAssertEqual(DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String, "")
        DeviceStore.shared.apply("glasses", "besFirmwareVersion", "3.5.0.12")
        live.handleLive2Version(["asg": "52", "system": "20261214"], requestId: nil)
        XCTAssertEqual(DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String, "")
    }
}
