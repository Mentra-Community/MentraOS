@testable import MentraBluetoothSDK
import XCTest

/// The Voice Activity Detection strictness and the mic pickup mode on Mentra Live 2.
@MainActor
final class MentraLive2MicSettingsTests: XCTestCase {
    private final class Live: MentraLive2 {
        var requests: [(MessageType, [String: Any])] = []
        var answer: (MessageType, [String: Any]) -> MessageNode.Answer = { _, _ in
            MessageNode.Answer(body: nil, code: Codes.unknownType, message: nil)
        }

        override func requestLive2(
            _ to: String, _ type: MessageType, _ body: [String: Any], timeoutMs _: Int64,
            onProgress _: @escaping ([String: Any]) -> Void,
            onAnswer: @escaping (MessageNode.Answer) -> Void
        ) -> Bool {
            XCTAssertEqual(to, Nodes.bes)
            requests.append((type, body))
            onAnswer(answer(type, body))
            return true
        }
    }

    private var live: Live!

    override func setUp() async throws {
        live = Live()
    }

    override func tearDown() async throws {
        live.cleanup()
        DeviceStore.shared.set("bluetooth", "voice_activity_detection_strictness", "medium")
        DeviceStore.shared.set("bluetooth", "mic_tuning", [String: Any]())
        DeviceStore.shared.store.remove("bluetooth", "mic_pickup_mode")
    }

    private func takeTunings() {
        live.answer = { _, body in
            MessageNode.Answer(
                body: ["overridden": body["reset"] == nil ? 1 : 0, "defaults": ["open": 270, "close": 189]],
                code: nil, message: nil
            )
        }
    }

    func testStrictnessScalesTheFirmwaresOwnLevels() {
        takeTunings()
        for (strictness, levels) in [("high", [540, 378]), ("low", [135, 95])] {
            live.requests = []
            DeviceStore.shared.set("bluetooth", "voice_activity_detection_strictness", strictness)
            live.sendMicTuningCommand("test", .setMicTuning, body: ["reset": 1])
            XCTAssertEqual(live.requests.map(\.0), [.setMicTuning, .setMicTuning])
            XCTAssertEqual(live.requests.last?.1 as? [String: Int], ["open": levels[0], "close": levels[1]])
        }
        live.requests = []
        DeviceStore.shared.set("bluetooth", "voice_activity_detection_strictness", "medium")
        live.sendMicTuningCommand("test", .setMicTuning, body: ["reset": 1])
        XCTAssertEqual(live.requests.count, 1)
    }

    func testAnExplicitMicTuningKeepsItsLevels() {
        takeTunings()
        DeviceStore.shared.set("bluetooth", "voice_activity_detection_strictness", "high")
        DeviceStore.shared.set("bluetooth", "mic_tuning", ["open": 900])
        XCTAssertNil(live.strictnessTuning(["overridden": 0, "defaults": ["open": 270, "close": 189]]))
    }

    func testFirmwareWithoutTheModesIsUnsupportedAndNothingIsKept() async throws {
        try await withSdk { sdk in
            for mode in [MicPickupMode.voiceIsolation, .everywhere] {
                do {
                    try await sdk.setMicPickupMode(mode)
                    XCTFail("The firmware has no modes")
                } catch let error as BluetoothSdkError {
                    XCTAssertEqual(error.code, "unsupported")
                }
            }
            XCTAssertNil(DeviceStore.shared.get("bluetooth", "mic_pickup_mode"))
            self.live.requests = []
            self.live.restoreMicPickupMode()
            XCTAssertTrue(self.live.requests.isEmpty)
        }
    }

    func testThePickupModeIsWhatTheFirmwareConfirms() async throws {
        try await withSdk { sdk in
            self.live.answer = { _, body in MessageNode.Answer(body: ["mode": body["mode"]!], code: nil, message: nil) }
            let confirmed = try await sdk.setMicPickupMode(.everywhere)
            XCTAssertEqual(confirmed, .everywhere)
            self.live.requests = []
            self.live.restoreMicPickupMode()
            XCTAssertEqual(self.live.requests.first?.1["mode"] as? String, "everywhere")

            // An ok with another mode, or none, confirms nothing.
            for body in [["mode": "everywhere"], [:]] {
                self.live.answer = { _, _ in MessageNode.Answer(body: body, code: nil, message: nil) }
                do {
                    try await sdk.setMicPickupMode(.voiceIsolation)
                    XCTFail("Not confirmed")
                } catch let error as BluetoothSdkError {
                    XCTAssertEqual(error.code, Codes.failed)
                }
            }
            XCTAssertEqual(DeviceStore.shared.get("bluetooth", "mic_pickup_mode") as? String, "everywhere")
        }
    }

    private func withSdk(_ work: (MentraBluetoothSDK) async throws -> Void) async throws {
        let previous = DeviceManager.shared.sgc
        let connected = DeviceStore.shared.get("glasses", "connected")
        let sdk = MentraBluetoothSDK()
        // A simulator has no Bluetooth, and the SDK disconnects the glasses once it hears that.
        try await Task.sleep(nanoseconds: 100_000_000)
        DeviceManager.shared.sgc = live
        DeviceStore.shared.set("glasses", "connected", true)
        defer {
            sdk.invalidate()
            DeviceManager.shared.sgc = previous
            DeviceStore.shared.set("glasses", "connected", connected ?? false)
        }
        try await work(sdk)
    }
}
