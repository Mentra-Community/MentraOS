@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLive2RequestTests: XCTestCase {
    private final class Live: MentraLive2 {
        var requests: [(MessageType, [String: Any])] = []
        var reply = MessageNode.Answer(body: [:], code: nil, message: nil)
        var progress: [[String: Any]] = []
        var legacyHotspots: [Bool] = []

        override func sendLive2(_ to: String, _ type: MessageType, _ body: [String: Any]) -> Bool {
            guard type == .setHotspot, let enabled = body["enabled"] as? Bool else { return false }
            legacyHotspots.append(enabled)
            Bridge.sendTypedMessage("hotspot_status_change", body: HotspotStatus.disabled.values)
            return true
        }

        override func requestLive2(
            _ to: String, _ type: MessageType, _ body: [String: Any], timeoutMs: Int64,
            onProgress: @escaping ([String: Any]) -> Void,
            onAnswer: @escaping (MessageNode.Answer) -> Void
        ) -> Bool {
            XCTAssertEqual(to, [.touchGestureDefault, .volume, .setVolume].contains(type) ? Nodes.bes : Nodes.asg)
            if type == .volume || type == .setVolume { XCTAssertEqual(timeoutMs, 2000) }
            requests.append((type, body))
            progress.forEach(onProgress)
            onAnswer(reply)
            return true
        }
    }

    func testRetainedWifiCarriesProgressAndRepliesButCannotRefreshAnotherChannelsVersion() async throws {
        final class Wifi: MessageLink {
            let name = GlassesTransport.wifi
            var onRequest: ((Envelope) -> Void)?
            func isUp() -> Bool { true }
            func send(_ frame: String) -> Bool {
                if let request = Envelope.decode(frame), request.kind == Envelope.Kind.request {
                    onRequest?(request)
                }
                return true
            }
        }

        let live = MentraLive2()
        let wifi = Wifi()
        let transport = GlassesTransport.shared
        transport.setLinks(Nodes.asg, [wifi])
        defer {
            wifi.onRequest = nil
            transport.setLinks(Nodes.asg, [])
            transport.messages.reset("test complete")
            live.cleanup()
        }
        var seq: Int64 = 0
        var replacePeer = false
        wifi.onRequest = { request in
            DispatchQueue.main.async {
                let messages = transport.messages
                messages.receive(request.ack(ses: 765), on: wifi)
                live.closeOtherL2capChannels()
                for kind in [Envelope.Kind.progress, Envelope.Kind.ok] {
                    seq += 1
                    messages.receive(Envelope(to: Nodes.phone, from: Nodes.asg, ses: 765, kind: kind, seq: seq,
                                              id: request.id, rses: request.ses, body: ["count": 1]), on: wifi)
                }
                if replacePeer { messages.reset("different glasses") }
            }
        }

        _ = live.beginMessageChannel()
        var progress = 0
        let result = try await live.requestAsg(.requestWifiScan, timeoutMs: 500) { progress = $0["count"] as? Int ?? 0 }
        XCTAssertEqual(progress, 1)
        XCTAssertEqual(result["count"] as? Int, 1)

        for type in [MessageType.version, .requestWifiScan] {
            _ = live.beginMessageChannel()
            replacePeer = type != .version
            do {
                _ = try await live.requestAsg(type, timeoutMs: 500) { _ in XCTFail("stale progress") }
                XCTFail("stale answer")
            } catch let error as BluetoothSdkError {
                XCTAssertEqual(error.code, Codes.peerRestarted)
            }
        }
    }

    func testLanNeedsOnlyTheCurrentLinksAdvertisement() async throws {
        let live = Live()
        defer { live.cleanup() }
        for (lan, expected) in [(1 as Any, true), (true, false), (0, false)] {
            live.wifiLanCapability.reset()
            live.handleLive2Version(["asg": "52", "wifi_lan_version": lan])
            let supported = try await live.wifiLanCapability.supported(timeoutNs: 1)
            XCTAssertEqual(supported, expected)
        }
        live.wifiLanCapability.reset()
        do {
            _ = try await live.wifiLanCapability.supported(timeoutNs: 1, requireVersion: true)
            XCTFail("Waiting for version must not select legacy OTA")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "glasses_not_ready")
        }
        live.handleLive2Version(["asg": "51"])
        let preLan = try await live.wifiLanCapability.supported(requireVersion: true)
        XCTAssertFalse(preLan)
    }

    func testLegacyHotspotIsOnlyUsedForAnUpdateOfPreLanGlasses() async throws {
        let previous = DeviceManager.shared.sgc
        let live = Live()
        DeviceManager.shared.sgc = live
        let sdk = MentraBluetoothSDK()
        defer {
            sdk.invalidate()
            live.cleanup()
            DeviceManager.shared.sgc = previous
        }
        live.reply = MessageNode.Answer(body: ["hotspot_enabled": false], code: nil, message: nil)
        live.handleLive2Version(["asg": "52", "wifi_lan_version": 1])
        _ = try await sdk.setHotspotState(enabled: false, allowLegacyOta: true)
        XCTAssertTrue(live.legacyHotspots.isEmpty)
        live.wifiLanCapability.reset()
        live.handleLive2Version(["asg": "51"])
        _ = try await sdk.setHotspotState(enabled: false)
        XCTAssertTrue(live.legacyHotspots.isEmpty)
        _ = try await sdk.setHotspotState(enabled: false, allowLegacyOta: true)
        XCTAssertEqual(live.legacyHotspots, [false])
        XCTAssertEqual(live.requests.map(\.0), [.setHotspot, .setHotspot])
    }

    func testScanProgressAndErrorsUseTransportCorrelation() async throws {
        let live = Live()
        defer { live.cleanup() }
        live.progress = ["A", "B", "A"].map { ["networks_neo": [["ssid": $0]]] }
        let result = try await live.scanWifi(timeoutMs: 100)
        XCTAssertEqual(result.map(\.ssid), ["A", "B"])
        XCTAssertEqual(live.requests.first?.0, .requestWifiScan)
        XCTAssertTrue(live.requests.first?.1.isEmpty == true)
        live.reply = MessageNode.Answer(body: nil, code: "wrong_password", message: "Rejected")
        do {
            _ = try await live.connectWifi(ssid: "A", password: "pass")
            XCTFail("expected connect failure")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "wrong_password")
        }
        XCTAssertEqual(live.requests.last?.1 as? [String: String], ["ssid": "A", "password": "pass"])
    }

    func testWifiSnapshotsUseOnlyTheRequestReply() async throws {
        let live = Live()
        defer { live.cleanup() }
        live.reply = MessageNode.Answer(body: ["networks": ["A"], "outcome": "confirmed"], code: nil, message: nil)
        let saved = try await live.savedWifi()
        XCTAssertEqual(saved.networks, ["A"])
        live.reply = MessageNode.Answer(body: ["ssid": "A", "outcome": "confirmed", "connected": false], code: nil, message: nil)
        let forgot = try await live.forgetWifi(ssid: "A")
        XCTAssertEqual(forgot.ssid, "A")
        XCTAssertEqual(live.requests.last?.1 as? [String: String], ["ssid": "A"])
        live.reply = MessageNode.Answer(body: ["hotspot_enabled": false], code: nil, message: nil)
        let hotspot = try await live.setHotspot(enabled: false)
        XCTAssertEqual(hotspot.status, .disabled)
        XCTAssertEqual(live.requests.last?.1 as? [String: Bool], ["enabled": false])
    }

    func testMediaAcceptanceUsesExactRequestFailureAndRetainsResourceIds() async throws {
        let live = Live()
        defer { live.cleanup() }
        live.reply = MessageNode.Answer(body: nil, code: "camera_busy", message: "Busy")
        let failed = live.queueRequests { live.sendJson(["type": "take_photo", "requestId": "capture"]) }
        live.reply = MessageNode.Answer(body: [:], code: nil, message: nil)
        let accepted = live.queueRequests { live.sendJson(["type": "start_stream", "streamId": "stream"]) }
        try await XCTUnwrap(accepted.first).wait()
        do {
            try await XCTUnwrap(failed.first).wait()
            XCTFail("expected rejection")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "camera_busy")
        }
        XCTAssertEqual(live.requests.map(\.0), [.takePhoto, .startStream])
        XCTAssertEqual(live.requests.first?.1 as? [String: String], ["requestId": "capture"])
        XCTAssertEqual(live.requests.last?.1 as? [String: String], ["streamId": "stream"])
    }

    func testGalleryReplyKeepsPublicSnapshotShape() {
        let event = MentraLiveBase.galleryStatus(["total": 2, "total_size": 1024, "camera_busy": "recording", "has_content": true])
        XCTAssertEqual(event.totalSize, 1024)
        XCTAssertTrue(event.cameraBusy)
        XCTAssertTrue(event.hasContent)
        XCTAssertEqual(event.cameraBusyReason, "recording")
        XCTAssertEqual(event.values["cameraBusy"] as? Bool, true)
    }

    func testAsgSettingsAndLedUseOnlyEnvelopeCorrelation() {
        let live = Live()
        defer { live.cleanup() }
        live.sendJson(["type": "camera_fov_setting", "request_id": "setting", "fov": 90])
        live.sendJson(["type": "rgb_led_control_off", "requestId": "led"])
        XCTAssertEqual(live.requests.map(\.0), [.cameraFovSetting, .rgbLedControlOff])
        XCTAssertEqual(live.requests.first?.1 as? [String: Int], ["fov": 90])
        XCTAssertTrue(live.requests.last?.1.isEmpty == true)
    }

    func testVersionCompletesWithoutAnEventId() async throws {
        let previous = DeviceManager.shared.sgc
        let live = Live()
        DeviceManager.shared.sgc = live
        let sdk = MentraBluetoothSDK()
        defer {
            sdk.invalidate()
            live.cleanup()
            DeviceManager.shared.sgc = previous
        }
        live.reply = MessageNode.Answer(body: ["asg": "52", "system": "456"], code: nil, message: nil)
        let result = try await sdk.requestVersionInfo()
        XCTAssertEqual(result.buildNumber, "52")
        XCTAssertEqual(result.mtkFirmwareVersion, "456")
        XCTAssertNil(result.savedWifiNetworksVersion)
        XCTAssertNil(result.wifiForgetResultVersion)
        XCTAssertEqual(live.requests.map(\.0), [.version])
        XCTAssertTrue(live.requests.first?.1.isEmpty == true)
    }

    func testBesTouchUsesOnlyEnvelopeCorrelation() throws {
        let live = Live()
        defer { live.cleanup() }
        live.reply = MessageNode.Answer(body: ["gesture": "double_tap", "enabled": false], code: nil, message: nil)
        var ack: [String: Any]?
        let sink = Bridge.addEventSink { name, body in if name == "settings_ack" { ack = body } }
        defer { Bridge.removeEventSink(sink) }
        try live.sendTouchGestureDefaultCommand(requestId: "local", gesture: .doubleTap, enabled: false)
        XCTAssertEqual(live.requests.first?.0, .touchGestureDefault)
        XCTAssertEqual(Set(live.requests.first?.1.keys.map { $0 } ?? []), ["enabled", "gesture"])
        XCTAssertEqual(ack?["requestId"] as? String, "local")
    }

    func testSingleImuReplyKeepsReadingWithoutAnOrientationEstimate() {
        let live = Live()
        defer { live.cleanup() }
        live.reply = MessageNode.Answer(body: ["timestamp": 123, "accel": [1, 2, 3], "gyro": [4, 5, 6]], code: nil, message: nil)
        var samples: [[String: Any]] = []
        let sink = Bridge.addEventSink { name, body in
            if name == "imu_data_event", let data = body["imu_data"] as? [String: Any] { samples.append(data) }
        }
        defer { Bridge.removeEventSink(sink) }
        live.requestImuSingle()
        XCTAssertEqual(live.requests.map(\.0), [.imuSingle])
        XCTAssertTrue(live.requests.first?.1.isEmpty == true)
        XCTAssertEqual(samples.count, 1)
        XCTAssertEqual(samples.first?["timestamp"] as? Int, 123)
    }

    func testBesVolumeErrorSettlesTheRequestImmediately() async throws {
        final class Link: MessageLink {
            let name = GlassesTransport.bluetooth
            func isUp() -> Bool { true }
            func send(_ frame: String) -> Bool { false }
        }
        let live = Live()
        GlassesTransport.shared.setLinks(Nodes.asg, [Link()])
        defer {
            GlassesTransport.shared.setLinks(Nodes.asg, [])
            live.cleanup()
        }
        live.reply = MessageNode.Answer(body: nil, code: "invalid", message: "volume")
        let rejected = expectation(description: "volume rejected")
        live.setGlassesMediaVolume(level: 9) { result in
            guard case let .failure(error) = result else { return XCTFail("volume accepted") }
            XCTAssertEqual((error as? BluetoothSdkError)?.code, "invalid")
            rejected.fulfill()
        }
        await fulfillment(of: [rejected], timeout: 1)
        XCTAssertEqual(live.requests.first?.0, .setVolume)
    }

    func testUploadPhotoReturnsAdmissionErrorWithoutWaitingForPhotoResponse() async throws {
        let previous = DeviceManager.shared.sgc
        let live = Live()
        DeviceManager.shared.sgc = live
        let sdk = MentraBluetoothSDK()
        defer {
            sdk.invalidate()
            live.cleanup()
            DeviceManager.shared.sgc = previous
        }
        live.reply = MessageNode.Answer(body: nil, code: "CAMERA_BUSY", message: "Camera is busy")
        let start = Date()
        do {
            _ = try await sdk.uploadPhoto(PhotoRequest(
                requestId: "upload", size: .medium, webhookUrl: "https://example.invalid/photo", sound: false
            ))
            XCTFail("Rejected upload was accepted")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "CAMERA_BUSY")
            XCTAssertEqual(error.message, "Camera is busy")
        }
        XCTAssertLessThan(Date().timeIntervalSince(start), 2)
        XCTAssertEqual(live.requests.map(\.0), [.takePhoto])
        XCTAssertEqual(live.requests.first?.1["requestId"] as? String, "upload")
        XCTAssertTrue(live.blePhotoTransfers.isEmpty)
    }

    func testDeferredPhotoReturnsFetchRejectionWithoutWaitingForAFile() async throws {
        let previous = DeviceManager.shared.sgc
        let previousVersion = DeviceStore.shared.get("glasses", "deferredPhotosVersion")
        let live = Live()
        DeviceManager.shared.sgc = live
        let sdk = MentraBluetoothSDK()
        defer {
            sdk.invalidate()
            live.cleanup()
            DeviceManager.shared.sgc = previous
            if let previousVersion { DeviceStore.shared.apply("glasses", "deferredPhotosVersion", previousVersion) }
            else { DeviceStore.shared.remove("glasses", "deferredPhotosVersion") }
        }
        DeviceStore.shared.apply("glasses", "deferredPhotosVersion", PhotoCapture.deferredPhotosVersion)
        let capture = try await sdk.capturePhoto(PhotoRequest(requestId: "deferred", size: .medium, sound: false, preview: true))
        defer { capture.release() }
        live.reply = MessageNode.Answer(body: nil, code: "PHOTO_NOT_PENDING", message: "No photo")
        do {
            _ = try await capture.photo()
            XCTFail("Rejected fetch was accepted")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "PHOTO_NOT_PENDING")
        }
        XCTAssertEqual(live.requests.map(\.0), [.takePhoto, .fetchPhoto])
    }
}
