import CoreBluetooth
import Foundation
import notify

/// Mentra Live's SGC: JSON and K900 commands on GATT, each acknowledged by its mId, and the
/// phone_ready/glasses_ready handshake. What it shares with Mentra Live 2 is in MentraLiveBase.
@MainActor
class MentraLive: MentraLiveBase {
    private func takeWireTestBursts() {
        guard ProcessInfo.processInfo.isiOSAppOnMac else { return }
        var token: Int32 = 0
        notify_register_dispatch("com.mentra.DEBUG_WIRE_TEST", &token, .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.sendWireTestBurst() }
        }
    }

    /// Debug burst for routines, only in the app on a Mac: `notifyutil -p com.mentra.DEBUG_WIRE_TEST` sends
    /// 300 wire_test messages of mixed sizes at once on the normal message path. The glasses log each one
    /// they get ("WIRETEST rx"), so a routine can count what arrived. Android's is DEBUG_WIRE_TEST in MentraLiveBase.
    private func sendWireTestBurst() {
        let run = "mac\(Int(Date().timeIntervalSince1970))"
        for seq in 0 ..< 300 {
            let letters = (0 ..< [30, 430, 1400][seq % 3]).map { UInt8(97 + (seq + $0) % 26) }
            let pad = String(decoding: letters, as: UTF8.self)
            let crc = String(format: "%08x", Data(letters).crc32)
            sendJson(["type": "wire_test", "run": run, "seq": seq, "crc": crc, "pad": pad], wakeUp: false, requireAck: false) // not a message type
        }
    }

    override func enqueueJson(
        _ jsonOriginal: [String: Any],
        wakeUp wakeRequested: Bool,
        requireAck: Bool,
        bridgeLogging: Bool
    ) -> Bool {
        let wakeUp = wakeRequested && GlassesWakeRule.wakes(jsonOriginal)
        do {
            var json = jsonOriginal
            var messageId: Int64 = -1
            var trackingId = "-1" // -1 means no ACK tracking needed

            if isNewVersion, requireAck {
                messageId = Int64(globalMessageId)
                json["mId"] = globalMessageId
                trackingId = String(globalMessageId)
                globalMessageId += 1
                lastTrackedMessageId = trackingId
                lastTrackedDelivered = nil
            }

            let jsonData = try JSONSerialization.data(withJSONObject: compactWireJson(json))
            if let jsonString = String(data: jsonData, encoding: .utf8) {
                let commandInfo = outgoingBleCommandTraceInfo(json)
                BleTraceLogger.logJson(
                    direction: "phone_to_glasses",
                    layer: "sdk_ble_command",
                    payload: json,
                    bytes: jsonData.count,
                    forwardToBridge: bridgeLogging
                )

                if wire.binaryActive, isNewVersion {
                    return sendJsonBinary(
                        jsonString: jsonString,
                        messageId: messageId,
                        trackingId: trackingId,
                        wakeUp: wakeUp,
                        requireAck: requireAck,
                        bridgeLogging: bridgeLogging
                    )
                }

                // First check if the message needs chunking
                // Create a test C-wrapped version to check size
                var testWrapper: [String: Any] = [K900Codec.FIELD_C: jsonString]
                if wakeUp {
                    testWrapper["W"] = 1
                }
                let testData = try JSONSerialization.data(withJSONObject: testWrapper)
                let testWrappedJson = String(data: testData, encoding: .utf8) ?? ""

                // Check if chunking is needed
                if MessageChunker.needsChunking(testWrappedJson) {
                    transportLog("LIVE: Message exceeds threshold, chunking required", bridgeLogging: bridgeLogging)

                    // Create chunks
                    let chunks = MessageChunker.createChunks(
                        originalJson: jsonString, messageId: messageId, wakeUp: wakeUp
                    )
                    guard !chunks.isEmpty else {
                        transportLog(
                            "LIVE: Failed to create BLE chunks within K900 packet limit",
                            bridgeLogging: bridgeLogging
                        )
                        return false
                    }
                    transportLog("LIVE: Sending \(chunks.count) chunks", bridgeLogging: bridgeLogging)

                    // Send each chunk
                    for (index, chunk) in chunks.enumerated() {
                        let chunkData = try JSONSerialization.data(withJSONObject: chunk)
                        if let chunkStr = String(data: chunkData, encoding: .utf8) {
                            // Pack each chunk using the normal K900 protocol
                            let packedData =
                                K900Codec.packJson(
                                    chunkStr,
                                    wakeUp: wakeUp && index == 0,
                                    littleEndian: wire.k900Le
                                ) ?? Data() // Only wakeup on first chunk

                            // Queue the chunk for sending
                            // Only track ACK for the final chunk (which has the mId)
                            // All other chunks get "-1" (no ACK tracking)
                            let isFinalChunk = (index == chunks.count - 1)
                            let chunkTrackingId = (requireAck && isFinalChunk) ? trackingId : "-1"
                            let trace = createBleWriteTrace(
                                commandInfo: commandInfo,
                                chunkId: chunk["id"] as? String,
                                chunkIndex: index,
                                totalChunks: chunks.count,
                                payloadBytes: chunkStr.data(using: .utf8)?.count,
                                packedBytes: packedData.count,
                                wakeup: wakeUp && index == 0,
                                chunked: true
                            )
                            logBleChunkTrace("created", trace, extra: [
                                "chunkJsonBytes": chunkStr.data(using: .utf8)?.count,
                                "messageBytes": jsonData.count,
                            ])
                            guard !packedData.isEmpty else { return false }
                            queueSend(packedData, id: chunkTrackingId, trace: trace)
                        }
                    }

                    transportLog("LIVE: All chunks queued for transmission", bridgeLogging: bridgeLogging)
                } else {
                    // Normal single message transmission
                    if (json["type"] as? String) == "take_photo" {
                        transportLog(
                            "LIVE: PHOTO PIPELINE BLE handoff — sendJson -> queueSend take_photo",
                            bridgeLogging: bridgeLogging
                        )
                    }
                    // Credentials reach the wire unchanged; diagnostic logs omit their values.
                    let loggedPayload = json["password"] == nil && json["coreToken"] == nil
                        ? jsonString : "<\(commandInfo.commandType) with credentials omitted>"
                    transportLog("LIVE: Sending data to glasses: \(loggedPayload)", bridgeLogging: bridgeLogging)
                    let packedData =
                        K900Codec.packJson(
                            jsonString,
                            wakeUp: wakeUp,
                            littleEndian: wire.k900Le
                        ) ?? Data()
                    let trace = createBleWriteTrace(
                        commandInfo: commandInfo,
                        chunkId: nil,
                        chunkIndex: nil,
                        totalChunks: nil,
                        payloadBytes: jsonData.count,
                        packedBytes: packedData.count,
                        wakeup: wakeUp,
                        chunked: false
                    )
                    logBleChunkTrace("created", trace, extra: [
                        "messageBytes": jsonData.count,
                    ])
                    guard !packedData.isEmpty else { return false }
                    queueSend(packedData, id: trackingId, trace: trace)
                }
                return true
            }
        } catch {
            transportLog("LIVE: Error creating JSON: \(error)", bridgeLogging: bridgeLogging)
        }
        return false
    }

    override func sendCustomAudioTx(_ enabled: Bool) {
        do {
            let enableData = try JSONSerialization.data(withJSONObject: ["enable": enabled])
            let enableString = String(data: enableData, encoding: .utf8) ?? ""

            let command: [String: Any] = [
                "C": "enable_custom_audio_tx",
                "B": enableString,
            ]

            if sendRawK900Command(command) {
                Bridge.log("LIVE: Sent enable_custom_audio_tx via queue (BES-handled command)")
            } else {
                Bridge.log("LIVE: Failed to send enable_custom_audio_tx")
            }
        } catch {
            Bridge.log("Error creating enable_custom_audio_tx request: \(error)")
        }
    }

    override func enableAncsRelayIfAuthorized() {
        #if !os(macOS)
            guard !ancsRelayEnableRequested,
                  let peripheral = connectedPeripheral,
                  txCharacteristic != nil,
                  rxCharacteristic?.isNotifying == true,
                  peripheral.ancsAuthorized
            else {
                return
            }

            let command: [String: Any] = [
                "C": "cs_ancs",
                "B": ["enabled": 1],
            ]
            if sendRawK900Command(command) {
                ancsRelayEnableRequested = true
                Bridge.log("LIVE: Requested ANCS relay from compatible firmware")
            }
        #endif
    }

    override func sendWifiAdbState(_ enabled: Bool, expectedBluetoothMac: String) throws {
        guard expectedBluetoothMac.range(of: "^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$", options: .regularExpression) != nil,
              let identity = wifiAdbPeerIdentity,
              identity.mac.caseInsensitiveCompare(expectedBluetoothMac) == .orderedSame,
              notificationIngress.current(identity.token), wifiAdbLinkReady
        else {
            throw BluetoothSdkError(code: "device_identity_changed", message: "The selected glasses identity or connection changed.")
        }
        let admission = WifiAdbAdmission(identity: identity, wireEpoch: wire.generation)
        wifiAdbAdmission = admission
        defer { wifiAdbAdmission = nil }
        guard enqueueWifiAdbState(enabled), !admission.refused, admission.queued > 0,
              currentWifiAdbAdmission(admission)
        else {
            throw BluetoothSdkError(code: "command_send_failed", message: "Could not queue Wi-Fi debugging for the selected glasses.")
        }
    }

    override func sendWifiAdbState(_ enabled: Bool) {
        Bridge.log("LIVE: 🔧 Sending Wi-Fi ADB state: \(enabled)")

        let json: [String: Any] = [
            "type": "set_wifi_adb_state",
            "enabled": enabled,
        ]

        sendJson(json, wakeUp: true)
    }

    override func sendTouchGestureDefaultCommand(requestId: String, gesture: TouchGesture, enabled: Bool) throws {
        let body = try JSONSerialization.data(withJSONObject: [
            "request_id": requestId, "gesture": gesture.rawValue, "enabled": enabled,
        ])
        guard let bodyString = String(data: body, encoding: .utf8),
              sendRawK900Command(["C": "cs_tpdef", "V": 1, "B": bodyString])
        else {
            throw BluetoothSdkError(code: "command_send_failed", message: "Could not encode the touch gesture setting.")
        }
    }

    override func sendOtaStart(otaVersionUrl: String?) {
        Bridge.log("LIVE: 📱 Sending ota_start command to glasses")

        var json: [String: Any] = [
            "type": "ota_start",
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]
        if let otaVersionUrl = otaVersionUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !otaVersionUrl.isEmpty
        {
            json["ota_version_url"] = otaVersionUrl
        }
        sendJson(json, wakeUp: true)
    }

    override func sendOtaQueryStatus() {
        Bridge.log("LIVE: 📱 Sending ota_query_status command to glasses")

        let json: [String: Any] = [
            "type": "ota_query_status",
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json, wakeUp: true)
    }

    override func sendBleMtuConfig() {
        // No Mentra Live 2 node reads set_ble_mtu.
        let effectiveMtu = min(currentMtu, bes2700MtuLimit)
        let json: [String: Any] = [
            "type": "set_ble_mtu",
            "mtu": effectiveMtu,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json)
        Bridge.log(
            "LIVE: Sent BLE MTU config to glasses: negotiated=\(currentMtu), BES2700 limit=\(bes2700MtuLimit), effective=\(effectiveMtu)"
        )
    }

    override func requestBatteryStatus() {
        // cs_batv is a K900 protocol command handled directly by BES2700
        // It doesn't go through MTK Android, so it doesn't use ACK system
        let command: [String: Any] = [
            "C": "cs_batv",
            "V": 1,
            "B": "",
        ]

        if sendRawK900Command(command) {
            Bridge.log("LIVE: Sent cs_batv via queue (BES-handled command)")
        } else {
            Bridge.log("LIVE: Failed to send battery request")
        }
    }

    override func requestVersionInfo(requestId: String?) {
        var json: [String: Any] = ["type": "request_version"]
        if let requestId {
            json["request_id"] = requestId
        }
        // Wake ASG so the version request and its response can finish after idle.
        sendJson(json, wakeUp: true)
    }

    override func sendRebootMessage() {
        let json: [String: Any] = ["type": "reboot"]
        sendJson(json)
    }

    override func startHeartbeat() {
        Bridge.log("LIVE: 💓 Starting heartbeat mechanism")
        heartbeat.start { [weak self] in
            self?.sendHeartbeat()
        }
    }

    override func startReadinessChecks() {
        Bridge.log("LIVE: 🔄 Starting glasses SOC readiness check loop")

        readinessExchange.startPolling { [weak self] check in
            guard let self else { return }
            let gattReady = self.txCharacteristic != nil
            if check == 1 || check % 4 == 0 {
                self.pairFlow(
                    "readiness",
                    "n=\(check) gatt=\(gattReady) id=\(self.connectedPeripheral?.identifier.uuidString ?? "-")"
                )
            }
            Bridge.log(
                "LIVE: 🔄 Readiness check #\(check): waiting for glasses SOC to boot gatt=\(gattReady)"
            )
            self.sendPhoneReady(reason: "readiness check #\(check)")
        }
    }

    override func advertiseFilePayloadCapabilityToBes() {
        guard peerFilePayloadV2 else { return }
        let body = "{\"max\":\(K900Codec.FILE_PACK_SIZE)}"
        let command: [String: Any] = ["C": "cs_file_payload", "B": body]
        if sendRawK900Command(command) {
            Bridge.log(
                "LIVE: 📦 Advertised file payload ceiling \(K900Codec.FILE_PACK_SIZE) to BES"
            )
        }
    }

    override func sendGlassesMediaVolumeGetCommand() -> Bool {
        let command: [String: Any] = [
            "C": "cs_getvol",
            "V": 1,
            "B": "",
        ]
        return sendRawK900Command(command, wakeUp: true, onDequeued: startGlassesMediaVolumeTimeoutOnceSent)
    }

    override func sendGlassesMediaVolumeSetCommand(level: Int) -> Bool {
        let clamped = max(0, min(15, level))
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: ["vol": clamped])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else { return false }
            let command: [String: Any] = [
                "C": "cs_vol",
                "V": 1,
                "B": bodyString,
            ]
            return sendRawK900Command(command, wakeUp: true, onDequeued: startGlassesMediaVolumeTimeoutOnceSent)
        } catch {
            Bridge.log("LIVE: Error encoding cs_vol body: \(error)")
            return false
        }
    }

    override func sendRgbLedControlAuthority(_ claimControl: Bool) {
        // Mentra Live 2's ASG client drives the LED itself.
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: ["on": claimControl])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode RGB LED authority body")
                return
            }

            let command: [String: Any] = [
                "C": "android_control_led",
                "V": 1,
                "B": bodyString,
            ]

            if sendRawK900Command(command, wakeUp: true) {
                rgbLedAuthorityClaimed = claimControl
                Bridge.log("LIVE: RGB LED authority \(claimControl ? "claimed" : "released")")
            } else {
                Bridge.log("LIVE: Failed to send RGB LED authority command")
                if !claimControl {
                    rgbLedAuthorityClaimed = false
                }
            }
        } catch {
            Bridge.log("LIVE: Error encoding RGB LED authority payload: \(error)")
        }
    }

    override func setSwipeVolumeControl(_ enable: Bool) {
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: ["switch": enable])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode swipe volume payload")
                return
            }

            let command: [String: Any] = [
                "C": "cs_fbvol",
                "V": 1,
                "B": bodyString,
            ]

            if sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Swipe volume control \(enable ? "enabled" : "disabled")")
            } else {
                Bridge.log("LIVE: Failed to send swipe volume command")
            }
        } catch {
            Bridge.log("LIVE: Error encoding swipe volume payload: \(error)")
        }
    }

    override func sendMicTuningCommand(_ name: String, _ type: MessageType, body: [String: Any]) {
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: body)
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode \(name) payload")
                return
            }
            let command: [String: Any] = ["C": name, "V": 1, "B": bodyString]
            if !sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Failed to send \(name)")
            }
        } catch {
            Bridge.log("LIVE: Error encoding \(name) payload: \(error)")
        }
    }

    override func sendUnpair() {
        sendJson(["type": "unpair"], wakeUp: true, requireAck: false)
    }

    override var ownLinkCarriesAsgMessages: Bool { true }

    override func sendPhoneHello(reason: String) {
        guard !phoneHelloSentThisSession else { return }
        phoneHelloSentThisSession = true
        pairFlow("phone_hello", "protocol=\(Self.pairingProtocolVersion) trigger=\(reason)")
        sendJson(["type": "phone_hello", "pairing_protocol": Self.pairingProtocolVersion], requireAck: false)
    }

    override func sendPairSelect() {
        sendJson(["type": "pair_select"], requireAck: false)
    }

    override func gattReady() {
        enableAncsRelayIfAuthorized()
    }

    /// Mentra Live opens no channel but the file channel's.
    override func attachOtherL2capChannel(_ channel: CBL2CAPChannel) {
        Bridge.log("LIVE: L2CAP: PSM \(String(format: "0x%02X", channel.psm)) isn't Mentra Live's, closed")
        channel.inputStream?.close()
        channel.outputStream?.close()
    }

    override func otherL2capChannelUnavailable() {}

    override func attachFileChannel(
        _ channel: CBL2CAPChannel, channelId: UUID, token: MentraLiveNotificationIngress.Token
    ) {
        // The ##…$$ K900 file frame is Mentra Live 1's, frozen in the field.
        let frames = K900FileFrameAssembler { [weak self] frame in
            // The reader thread keeps draining the stream (and returning CoC credits)
            // while the existing transfer state remains serialized on the main actor.
            DispatchQueue.main.async {
                guard let self, self.l2capFileChannelId == channelId else { return }
                self.receiveBleNotification(frame, token: token)
            }
        }
        let reader = MentraLiveL2capChannel(
            name: "file",
            channel: channel,
            onBytes: frames.add,
            onClose: { [weak self] in
                DispatchQueue.main.async {
                    guard let self, self.l2capFileChannelId == channelId else { return }
                    self.l2capFileChannel = nil
                    self.l2capFileChannelId = nil
                    Bridge.log("LIVE: L2CAP: channel closed; using GATT fallback")
                }
            }
        )
        l2capFileChannel = reader
        reader.start()
        Bridge.log("LIVE: L2CAP: channel open (PSM 0xC9)")
    }

    override func fileChannelClosed() {}

    override func closeOtherL2capChannels() {}

    /// Mentra Live's acknowledgements: true when `json` was one, already handled.
    override func handleMessageAck(_ json: [String: Any], type: String) -> Bool {
        // Check if this is an ACK response first (for our phone → glasses messages)
        if type == "msg_ack" {
            if let mId = json["mId"] as? Int {
                Bridge.log("LIVE: Received msg_ack for mId: \(mId)")
                finishDelivery(String(mId), delivered: true)
                defer { sendQueuedWritesSoon() }
                switch sendQueue.acknowledge(String(mId)) {
                case .expected:
                    Bridge.log("LIVE: Received expected ACK! clearing pending")
                case let .unexpected(awaitedId):
                    Bridge.log(
                        "LIVE: Received unexpected ACK! expected: \(awaitedId), received: \(mId)"
                    )
                case .nothingAwaited:
                    break
                }
            }
            return true // Don't send ACK for ACKs!
        }

        // Check for message ID that needs ACK (glasses → phone)
        // But only if it's NOT an ACK message
        if let mId = json["mId"] as? Int {
            Bridge.log("LIVE: Received message with mId: \(mId) - sending ACK back to glasses")
            sendAckToGlasses(messageId: mId)
        }
        return false
    }

    override var besReportIsUpdateStatus: Bool { true }

    override func gattAccepts(_: Data) -> Bool { true }

    override func micTuningKey(_ field: MicTuningField) -> String { field.name }

    override var hasMicTuning: Bool { peerMicTuning }

    override var hasUnwornPowerOffSwitch: Bool { peerUnwornPowerOff }

    /// The BES advertises `upt` in wire_caps.
    override var hasUnwornPowerOffTimeout: Bool { peerUnwornPowerOffTimeout }

    override var wearIntervalKey: String { "interval" }

    override init() {
        super.init()
        takeWireTestBursts()
        // The ASG client's glasses messages: inside K900 messages over Bluetooth, or on Wi-Fi.
        // The BES speaks only K900.
        GlassesTransport.shared.setLinks(Nodes.asg, [k900MessageLink, TransportWifiLink.shared])
        GlassesTransport.shared.setLinks(Nodes.bes, [])
        // The ASG client's events (photo_status, camera_status), read as its K900 ones.
        stopGlassesEvents = GlassesTransport.shared.messages.addEventListener { [weak self] event in
            guard event.from == Nodes.asg else { return }
            var json = event.body
            json["type"] = event.type
            DispatchQueue.main.async { self?.processJsonObject(json) }
        }
    }

    /// Mentra Live's cs_swit type for each switch.
    private static func k900SwitchType(_ glassesSwitch: GlassesSwitch) -> Int {
        switch glassesSwitch {
        case .voiceActivity: voiceActivityDetectionSwitchType
        case .loudnessGate: loudnessGateSwitchType
        case .wearDetection: wearDetectionSwitchType
        case .unwornPowerOff: unwornPowerOffSwitchType
        case .touchReports: 26
        }
    }

    override func setSwitch(_ glassesSwitch: GlassesSwitch, _ on: Bool) -> Bool {
        let type = Self.k900SwitchType(glassesSwitch)
        guard let bodyData = try? JSONSerialization.data(withJSONObject: ["type": type, "switch": on ? 1 : 0]),
              let bodyString = String(data: bodyData, encoding: .utf8)
        else {
            Bridge.log("LIVE: Failed to encode cs_swit type=\(type)")
            return false
        }
        guard sendRawK900Command(["C": "cs_swit", "V": 1, "B": bodyString], wakeUp: true) else {
            Bridge.log("LIVE: Failed to send cs_swit type=\(type)")
            return false
        }
        return true
    }

    override func sendAsgMessage(_ json: [String: Any], as _: MessageType) {
        sendJson(json, wakeUp: true)
    }

    // Mentra Live answers a camera value it can't do with one it can, or drops it, as released.
    // The phone does the same here, before sending.

    override func uploadPhoto(_ request: PhotoRequest) {
        super.uploadPhoto(request.possibleOnMentraLive())
    }

    override func capturePhoto(_ request: PhotoRequest, deferred: Bool) {
        super.capturePhoto(request.possibleOnMentraLive(), deferred: deferred)
    }

    override func subscribeButtonPhotos(_ request: PhotoRequest?) {
        super.subscribeButtonPhotos(request?.possibleOnMentraLive())
    }

    override func warmUpCamera(
        requestId: String, size: PhotoSize, mode: PhotoMode = .photo, exposureTimeNs: Double?,
        durationMs: Int, zsl: Bool? = nil, mfnr: Bool? = nil
    ) {
        super.warmUpCamera(
            requestId: requestId, size: size, mode: mode, exposureTimeNs: Self.positive(exposureTimeNs),
            durationMs: durationMs > 0 ? min(durationMs, 300_000) : 15000, zsl: zsl, mfnr: mfnr
        )
    }

    override func sendButtonPhotoSettings(requestId: String?, settings: PhotoCaptureDefaults) {
        super.sendButtonPhotoSettings(requestId: requestId, settings: PhotoCaptureDefaults(
            size: settings.size,
            mfnr: settings.mfnr,
            zsl: settings.zsl,
            noiseReduction: settings.noiseReduction,
            edgeEnhancement: settings.edgeEnhancement,
            ispDigitalGain: settings.ispDigitalGain,
            ispAnalogGain: settings.ispAnalogGain,
            aeExposureDivisor: settings.aeExposureDivisor.flatMap { $0 > 1 ? $0 : nil },
            isoCap: Self.positive(settings.isoCap),
            compress: settings.compress,
            sound: settings.sound,
            resetCaptureTuning: settings.resetCaptureTuning
        ))
    }

    override func sendCameraFovSetting(requestId: String?, fov: Int, roiPosition: Int) {
        super.sendCameraFovSetting(requestId: requestId, fov: Self.possibleFov(fov), roiPosition: roiPosition)
    }

    override func sendCameraFovOverride(requestId: String, leaseId: String, fov: Int, roiPosition: Int, ttlMs: Int) {
        super.sendCameraFovOverride(
            requestId: requestId, leaseId: leaseId, fov: Self.possibleFov(fov), roiPosition: roiPosition,
            ttlMs: ttlMs > 0 ? min(ttlMs, 600_000) : 300_000
        )
    }

    override func startVideoRecording(
        requestId: String, save: Bool, sound: Bool, width: Int?, height: Int?, fps: Int?,
        maxRecordingTimeMinutes: Int
    ) {
        super.startVideoRecording(
            requestId: requestId, save: save, sound: sound, width: Self.positive(width),
            height: Self.positive(height), fps: Self.positive(fps),
            maxRecordingTimeMinutes: max(maxRecordingTimeMinutes, 0)
        )
    }

    private static func positive<Value: Numeric & Comparable>(_ value: Value?) -> Value? {
        value.flatMap { $0 > 0 ? $0 : nil }
    }

    private static func possibleFov(_ fov: Int) -> Int {
        min(max(fov, CameraFov.minFov), CameraFov.maxFov)
    }
}
