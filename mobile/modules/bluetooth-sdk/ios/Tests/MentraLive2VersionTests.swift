@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLive2VersionTests: XCTestCase {
    /// Mentra Live 2 answers `version` once; the SDK's request must complete from that answer.
    func testMentraLive2VersionAnswerCompletesTheSdkRequest() {
        let delivered = expectation(description: "version_info")
        var answer: [String: Any] = [:]
        let sink = Bridge.addEventSink { type, body in
            guard type == "version_info" else { return }
            answer = body
            delivered.fulfill()
        }
        defer { Bridge.removeEventSink(sink) }
        let live = MentraLive2()
        defer { live.cleanup() }
        hello(live, "3.5.0.12")

        let result = live.handleLive2Version(["asg": "52", "bes": "3.5.0.11", "system": "20261214"])

        wait(for: [delivered], timeout: 2)
        guard let result else { return XCTFail("the request never completes") }
        XCTAssertEqual(result.buildNumber, "52")
        XCTAssertEqual(result.besFirmwareVersion, "3.5.0.12")
        // The system version goes where the update check reads it.
        XCTAssertEqual(answer["mtkFirmwareVersion"] as? String, "20261214")
        XCTAssertEqual(DeviceStore.shared.get("glasses", "mtkFirmwareVersion") as? String, "20261214")
        // What every Live 2 client supports, for the update transfer's Wi-Fi link.
        XCTAssertEqual(DeviceStore.shared.get("glasses", "hotspotOtaVersion") as? Int, 1)
        XCTAssertNil(answer[VersionInfoResponseAccumulator.responseRequestIdKey])
        // The Live 1 Wi-Fi event protocol is not advertised by Live 2.
        XCTAssertEqual(answer["versionInfoType"] as? String, "version_info")
        XCTAssertNil(answer["wifiForgetResultVersion"])
        XCTAssertNil(answer["savedWifiNetworksVersion"])
    }

    /// The BES's hello after its restart reports its version, and a glasses app that answers
    /// `version` with no BES version after it (ASG 439, in the PVT flashing package) leaves it.
    func testTheBesHelloSetsTheBesVersionAndAnEmptyAnswerAfterItKeepsIt() {
        let live = MentraLive2()
        defer { live.cleanup() }
        DeviceStore.shared.apply("glasses", "besFirmwareVersion", "")

        hello(live, "3.6.0.441")
        XCTAssertEqual(DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String, "3.6.0.441")

        live.handleLive2Version(["asg": "306000439", "bes": "", "system": "306000439"])
        XCTAssertEqual(DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String, "3.6.0.441")
        live.handleLive2Version(["asg": "306000439", "system": "306000439"])
        XCTAssertEqual(DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String, "3.6.0.441")
    }

    /// Before the BES's hello on a link, no version answer sets one.
    func testAVersionAnswerSetsNoBesVersion() {
        let live = MentraLive2()
        defer { live.cleanup() }
        DeviceStore.shared.apply("glasses", "besFirmwareVersion", "")

        live.handleLive2Version(["asg": "52", "bes": "3.5.0.12", "system": "20261214"])

        XCTAssertEqual(DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String, "")
    }

    /// The version answer carries the glasses' identity: the Mentra QC check and device info read it.
    func testTheVersionAnswerGivesTheGlassesIdentity() {
        let live = MentraLive2()
        defer { live.cleanup() }

        live.handleLive2Version([
            "asg": "52", "bes": "3.6.0.441", "system": "306003860",
            "serial": "PMT65KM14X0003", "bluetooth_mac": "F0:74:E4:92:A3:34", "wifi_mac": "F0:74:E4:92:A2:6C",
        ])

        XCTAssertEqual(DeviceStore.shared.get("glasses", "serialNumber") as? String, "PMT65KM14X0003")
        XCTAssertEqual(DeviceStore.shared.get("glasses", "bluetoothMacAddress") as? String, "F0:74:E4:92:A3:34")
        XCTAssertEqual(DeviceStore.shared.get("glasses", "wifiMacAddress") as? String, "F0:74:E4:92:A2:6C")

        // A field the glasses don't know yet leaves the one they gave.
        live.handleLive2Version(["asg": "52", "bes": "", "system": "306003860", "bluetooth_mac": ""])
        XCTAssertEqual(DeviceStore.shared.get("glasses", "bluetoothMacAddress") as? String, "F0:74:E4:92:A3:34")
    }

    private func hello(_ live: MentraLive2, _ firmware: String) {
        let body: [String: Any] = ["protocol_version": 1, "firmware_version": firmware]
        live.handleK900Command(
            MessageType.hello.rawValue, json: body, body: body, object: body, raw: body, status: 0
        )
    }
}
