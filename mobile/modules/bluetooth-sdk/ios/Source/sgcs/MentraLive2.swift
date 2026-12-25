import CoreBluetooth
import Foundation

/// Mentra Live 2's SGC: its messages go as envelopes through the glasses transport, on the L2CAP
/// message channel the phone opens once GATT is ready, to the BES or through it to the ASG client.
/// What it shares with Mentra Live is in MentraLiveBase.
@MainActor
class MentraLive2: MentraLiveBase {
    override init() {
        super.init()
        type = DeviceTypes.LIVE_2
        // Mentra Live 2's ASG client speaks the glasses messages; its Bluetooth link is the
        // message channel.
        let transport = GlassesTransport.shared
        transport.setLinks(Nodes.asg, [transportBluetoothLink, TransportWifiLink.shared])
        transport.setLinks(Nodes.bes, [transportBluetoothLink])
        // Files to the ASG client: the transport orders the links by its file route.
        transport.setFileLinks(Nodes.asg, [TransportWifiLink.shared, bluetoothFileLink])
        // The glasses' events, each read by its type (`handleLive2Event`).
        stopGlassesEvents = transport.messages.addEventListener { [weak self] event in
            DispatchQueue.main.async { self?.handleLive2Event(event) }
        }
        // A new ASG client session is a restart: Mentra Live 2 runs its readiness again.
        transport.messages.addSessionListener { [weak self] node in
            guard node == Nodes.asg else { return }
            DispatchQueue.main.async { self?.noteLive2AsgSession() }
        }
    }

    /// Mentra Live 2's message channel, which the phone opens as soon as GATT is ready: each
    /// message is [length u16 LE][envelope] in the channel's byte stream (`MessageFraming`), to the
    /// BES or through it to the ASG client. It is the only way Mentra Live 2's messages go; Mentra
    /// Live keeps GATT, unchanged.
    private let L2CAP_MESSAGE_PSM: CBL2CAPPSM = 0x00CB

    /// Mentra Live 2's message channel, while the BES offers it; nil on Mentra Live.
    private var messageChannel: MentraLiveL2capChannel? {
        didSet { transportBluetoothLink.use(messageChannel, max: Envelope.maxBytes) }
    }

    private var messageChannelId: UUID?
    /// When the message channel opens again after the glasses close it.
    private var messageChannelReopen = MessageChannelReopen()

    /// Numbers the delivery ids of Mentra Live 2 messages.
    private var channelMessageCounter = 0

    /// Mentra Live 2's file channel: the glasses' file records, a header and then its bytes. Never
    /// the old frame, never its acks.
    private func attachLive2FileChannel(_ channel: CBL2CAPChannel, channelId: UUID) {
        let files = GlassesTransport.shared.incomingFiles
        let reader = MentraLiveL2capChannel(
            name: "file",
            channel: channel,
            onBytes: { files.add(GlassesTransport.bluetooth, $0) },
            onClose: { [weak self] in
                files.linkClosed(GlassesTransport.bluetooth)
                DispatchQueue.main.async {
                    guard let self, self.l2capFileChannelId == channelId else { return }
                    self.closeL2capFileChannel()
                    Bridge.log("LIVE: L2CAP file: channel closed")
                }
            }
        )
        l2capFileChannel = reader
        bluetoothFileChannel.use(reader)
        reader.start()
        GlassesTransport.shared.linkChanged()
        Bridge.log("LIVE: L2CAP file: channel open (PSM 0xC9)")
    }

    /// Mentra Live 2's file channel, as `bluetoothFileLink` reads it from any thread.
    private let bluetoothFileChannel = BluetoothFileChannelHolder()

    private final class BluetoothFileChannelHolder: BluetoothFileChannel {
        private let lock = NSLock()
        private var channel: MentraLiveL2capChannel?

        func use(_ channel: MentraLiveL2capChannel?) {
            lock.withLock { self.channel = channel }
        }

        func isUp() -> Bool {
            lock.withLock { channel != nil }
        }

        func send(_ bytes: Data) -> Bool {
            lock.withLock { channel }?.send(bytes) ?? false
        }
    }

    /// Mentra Live 2's files to the glasses over Bluetooth.
    private lazy var bluetoothFileLink = BluetoothFileLink(node: GlassesTransport.shared.messages, channel: bluetoothFileChannel)

    /// The message channel closed, or didn't open, with GATT up: open it again later, on this link
    /// only. The BES closes the channel just before the link drops when it restarts, and the
    /// reconnect sets `connectedPeripheral` while it is still connecting: an open then never
    /// completes and holds the open queue, so the next link's `gattReady` couldn't open it.
    private func reopenMessageChannelLater() {
        guard connectedPeripheral != nil, messageChannel == nil else { return }
        let planned = messageChannelReopen.closed()
        Bridge.log("LIVE: L2CAP message: channel closed; opening it again in \(planned.delayMs) ms")
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(planned.delayMs)) { [weak self] in
            guard let self, self.messageChannelReopen.isDue(planned) else { return }
            self.openMessageChannel()
        }
    }

    /// Opens Mentra Live 2's message channel, on PSM 0xCB with `Envelope.maxBytes` messages: GATT
    /// is ready. Until it is open, messages wait in the glasses transport.
    private func openMessageChannel() {
        guard messageChannel == nil else { return }
        openL2capChannel(L2CAP_MESSAGE_PSM)
    }

    /// A replacement Bluetooth channel must discover the glasses' version again.
    func beginMessageChannel() -> UUID {
        let id = UUID()
        messageChannelId = id
        wifiLanCapability.reset()
        return id
    }

    private func attachMessageChannel(_ channel: CBL2CAPChannel) {
        let old = messageChannel
        messageChannel = nil
        old?.close()

        let channelId = beginMessageChannel()
        let reader = MessageReader(maxMessage: Envelope.maxBytes) { [weak self] payload in
            DispatchQueue.main.async {
                guard let self, self.messageChannelId == channelId else { return }
                self.processChannelMessage(payload)
            }
        }
        var opened: MentraLiveL2capChannel?
        opened = MentraLiveL2capChannel(
            name: "message",
            channel: channel,
            onBytes: { bytes in
                if !reader.add(bytes) { opened?.close() }
            },
            onClose: { [weak self] in
                DispatchQueue.main.async {
                    guard let self, self.messageChannelId == channelId else { return }
                    self.messageChannel = nil
                    self.messageChannelId = nil
                    self.wifiLanCapability.reset()
                    opened = nil
                    GlassesTransport.shared.linkChanged()
                    Bridge.log("LIVE: L2CAP message: channel closed")
                    // GATT may still be up: then it opens again by itself (an offer meanwhile
                    // found this one still here).
                    self.reopenMessageChannelLater()
                }
            }
        )
        messageChannel = opened
        messageChannelReopen.opened()
        opened?.start()
        Bridge.log("LIVE: L2CAP message: channel open (largest message \(Envelope.maxBytes) B)")
        if let id = connectedPeripheral?.identifier.uuidString { GlassesTransport.shared.peer(id) }
        GlassesTransport.shared.linkChanged()
        // The BES opens this channel before Android has booted. Wait for the ASG client.
        requestVersionInfoForReadiness()
        // Files go on the file channel.
        openL2capFileChannel()
    }

    /// Channel open and the first ASG message share one outstanding version request. A new
    /// channel has its own ID, so neither a delayed retry nor an old reply can cross links.
    private var versionRequestChannel: UUID?

    override func requestVersionInfoForReadiness() {
        guard let id = messageChannelId, id != versionRequestChannel else { return }
        versionRequestChannel = id
        askVersion(channel: id, attempt: 1)
    }

    private func askVersion(channel: UUID, attempt: Int) {
        guard messageChannelId == channel else { return }
        _ = requestLive2(Nodes.asg, .version, [:]) { [weak self] answer in
            guard let self, self.messageChannelId == channel else { return }
            // requestLive2 ran readiness first. Apply the answer after its cache reset.
            if answer.ok, let body = answer.body, self.handleLive2Version(body) != nil {
                self.versionRequestChannel = nil
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(min(attempt, 5))) { [weak self] in
                self?.askVersion(channel: channel, attempt: attempt + 1)
            }
        }
    }

    /// An envelope from Mentra Live 2's message channel, for the glasses transport, which
    /// acknowledges it and hands it on once.
    private func processChannelMessage(_ payload: Data) {
        guard let envelope = Envelope.decode(String(decoding: payload, as: UTF8.self)) else {
            Bridge.log("LIVE: L2CAP message: dropped \(payload.count) B that isn't an envelope")
            return
        }
        GlassesTransport.shared.receive(envelope, on: transportBluetoothLink)
    }

    // MARK: - Mentra Live 2 messages

    /// Starts tracking one Mentra Live 2 message, whose delivery `afterQueuedMessagesDelivered` reports.
    private func trackLive2Message() -> String {
        channelMessageCounter += 1
        let id = "transport-\(channelMessageCounter)"
        lastTrackedMessageId = id
        lastTrackedDelivered = nil
        return id
    }

    /// `object` (an ASG client message) with its type as `type`.
    private func renamed(_ object: [String: Any], _ type: MessageType) -> [String: Any] {
        var body = object
        body["type"] = type.rawValue
        return body
    }

    /// Mentra Live 2 has no message for Mentra Live's `command`: logged, not sent.
    private func refuse(_ command: String) {
        Bridge.log("LIVE: \(command) isn't a Mentra Live 2 message, not sent")
    }

    /// Event `type` to `to` through the glasses transport.
    func sendLive2(_ to: String, _ type: MessageType, _ body: [String: Any]) -> Bool {
        let id = trackLive2Message()
        GlassesTransport.shared.send(to, type.rawValue, body) { [weak self] result in
            DispatchQueue.main.async {
                if !result.acked {
                    Bridge.log("LIVE: transport: \(type.rawValue) not delivered: \(result.reason ?? "?")")
                }
                self?.finishDelivery(id, delivered: result.acked)
            }
        }
        return true
    }

    /// Request `type` of `to`: `onAnswer` hears its answer on the main thread.
    func requestLive2(
        _ to: String,
        _ type: MessageType,
        _ body: [String: Any],
        timeoutMs: Int64 = MessageNode.requestTimeoutMs,
        onProgress: @escaping ([String: Any]) -> Void = { _ in },
        onAnswer: @escaping (MessageNode.Answer) -> Void
    ) -> Bool {
        let channel = messageChannelId
        let id = trackLive2Message()
        // ASG replies can arrive over retained Wi-Fi after Bluetooth changes. Only discovery
        // and BES requests belong to a particular Bluetooth channel.
        let messages = GlassesTransport.shared.messages
        let channelBound = to != Nodes.asg || type == .version
        messages.request(to, type.rawValue, body, timeoutMs: timeoutMs, onProgress: { progress in
            let session = messages.session(to)
            DispatchQueue.main.async { [weak self] in
                guard let self, session == messages.session(to), !channelBound || channel == self.messageChannelId else { return }
                onProgress(progress)
            }
        }) { [weak self] answer in
            let session = messages.session(to)
            DispatchQueue.main.async {
                guard let self, session == messages.session(to), !channelBound || channel == self.messageChannelId else {
                    onAnswer(MessageNode.Answer(body: nil, code: Codes.peerRestarted, message: "The glasses reconnected."))
                    self?.finishDelivery(id, delivered: false)
                    return
                }
                if !answer.ok {
                    Bridge.log("LIVE: transport: \(type.rawValue) failed: \(answer.code ?? "?")")
                }
                if to == Nodes.asg, answer.ok, channel == self.messageChannelId { self.noteLive2AsgSession() }
                onAnswer(answer)
                self.finishDelivery(id, delivered: answer.code != Codes.unreachable)
            }
        }
        return true
    }

    /// A status event cannot settle a request. Only its transport reply can.
    func requestAsg(
        _ type: MessageType, _ body: [String: Any] = [:], timeoutMs: Int64 = 15_000,
        onProgress: @escaping ([String: Any]) -> Void = { _ in }
    ) async throws -> [String: Any] {
        try Task.checkCancellation()
        let channel = messageChannelId
        let messages = GlassesTransport.shared.messages
        let reply = PendingResponse<(MessageNode.Answer, Int64?)>(operation: type.rawValue)
        _ = requestLive2(Nodes.asg, type, body, timeoutMs: timeoutMs, onProgress: onProgress) {
            reply.resolve(($0, messages.session(Nodes.asg)))
        }
        let (answer, session) = try await reply.wait(timeoutMs: nil)
        try Task.checkCancellation()
        guard session == messages.session(Nodes.asg), type != .version || channel == messageChannelId else {
            throw BluetoothSdkError(code: Codes.peerRestarted, message: "The glasses reconnected during \(type.rawValue).")
        }
        guard answer.ok else {
            throw BluetoothSdkError(code: answer.code ?? Codes.failed, message: answer.message ?? "\(type.rawValue) failed.")
        }
        return answer.body ?? [:]
    }

    /// Mentra Live 2: the settings the ASG client answers as requests, by type, each with the
    /// setting its settings_ack names.
    static let live2Settings: [MessageType: String] = [
        .setGalleryServerEnabled: "gallery_server",
        .saveInGalleryMode: "gallery_mode",
        .cameraFovSetting: "camera_fov",
        .cameraFovOverride: "camera_fov_override",
        .cameraFovOverrideRelease: "camera_fov_override",
        .cameraTuningConfig: "camera_tuning",
        .buttonPhotoSetting: "button_photo",
        .buttonVideoRecordingSetting: "button_video_recording",
        .buttonMaxRecordingTime: "button_max_recording_time",
    ]
    /// Longer than any SDK wait on a setting (an FOV change's is 45 s): the SDK's own wait ends it.
    static let live2SettingsTimeoutMs: Int64 = 60000
    /// Mentra Live 2: the IMU commands, which the ASG client answers as requests.
    static let live2ImuCommands: Set<MessageType> = [
        .imuStreamStart, .imuStreamStop, .imuSubscribeGesture, .imuUnsubscribeGesture,
    ]

    // The shared camera/stream encoders enqueue synchronously. Capture their exact transport
    // replies before suspension, so two overlapping calls cannot claim each other's acceptance.
    private var accepting: [PendingResponse<Void>]?

    func queueRequests(_ send: () throws -> Void) rethrows -> [PendingResponse<Void>] {
        let outer = accepting
        accepting = []
        defer { accepting = outer }
        try send()
        return accepting ?? []
    }

    /// A message to the ASG client from the generic path: its type must be a message type. The
    /// commands whose answer someone reads go as requests, each answer to its reader.
    private func sendLive2Json(_ json: [String: Any]) -> Bool {
        let name = json["type"] as? String ?? ""
        guard let type = MessageType(rawValue: name) else {
            Bridge.log("LIVE: transport: \(name.isEmpty ? "a message with no type" : name) isn't a Mentra Live 2 message, not sent")
            return false
        }
        var body = json
        body.removeValue(forKey: "type")
        if let setting = Self.live2Settings[type] {
            body.removeValue(forKey: "request_id")
            return requestLive2(Nodes.asg, type, body, timeoutMs: Self.live2SettingsTimeoutMs) { [weak self] answer in
                self?.emitSettingsAnswer(setting, request: json, answer)
            }
        }
        switch type {
        case .takePhoto, .fetchPhoto, .releasePhotos, .cameraWarmUp, .cameraWarmUpStop,
             .cameraLightHold, .cameraLightRelease, .startStream, .stopStream,
             .startVideoRecording, .stopVideoRecording, .authToken, .uploadIncidentLogs:
            let pending = PendingResponse<Void>(operation: type.rawValue)
            accepting?.append(pending)
            return requestLive2(Nodes.asg, type, body) { [weak self] answer in
                if answer.ok {
                    pending.resolve(())
                } else {
                    // A refused capture will not send a file to consume its reserved upload route.
                    if type == .takePhoto, let id = body["bleImgId"] as? String,
                       self?.blePhotoTransfers[id]?.requestId == body["requestId"] as? String {
                        self?.blePhotoTransfers[id] = nil
                    }
                    pending.reject(BluetoothSdkError(code: answer.code ?? Codes.failed,
                                                     message: answer.message ?? "\(type.rawValue) failed."))
                }
            }
        case .rgbLedControlOn, .rgbLedControlOff:
            body.removeValue(forKey: "requestId")
            return requestLive2(Nodes.asg, type, body) { answer in
                Self.emitRgbLedAnswer(request: json, answer)
            }
        case .besCrashReported:
            return requestLive2(Nodes.asg, type, json) { answer in
                Self.emitBesCrashReportedAck(request: json, answer)
            }
        case .imuSingle:
            return requestLive2(Nodes.asg, type, body) { answer in
                guard answer.ok, let sample = answer.body, sample["accel"] != nil, sample["gyro"] != nil else { return }
                // The IMU may have no orientation estimate yet. Keep the measured axes and timestamp.
                Bridge.sendTypedMessage("imu_data_event", body: ["imu_data": sample])
            }
        case _ where Self.live2ImuCommands.contains(type):
            return requestLive2(Nodes.asg, type, body) { _ in }
        default:
            return sendLive2(Nodes.asg, type, json)
        }
    }

    /// Mentra Live 2: the answer to a settings request, as `setting`'s settings_ack for the
    /// request's request_id. An ok with no body answers a setting sent with no request_id, which no
    /// one waits for.
    func emitSettingsAnswer(_ setting: String, request: [String: Any], _ answer: MessageNode.Answer) {
        var ack: [String: Any] = answer.ok
            ? answer.body ?? [:]
            : ["status": "error", "error_code": answer.code ?? Codes.failed,
               "error_message": answer.message ?? answer.code ?? Codes.failed]
        let requestId = request["request_id"] as? String ?? ""
        if answer.ok, ack.isEmpty, requestId.isEmpty { return }
        if ack["setting"] == nil { ack["setting"] = setting }
        if !requestId.isEmpty { ack["request_id"] = requestId }
        emitSettingsAck(ack)
    }

    /// Mentra Live 2: an RGB LED command's answer, as the rgb_led_control_response for its requestId.
    static func emitRgbLedAnswer(request: [String: Any], _ answer: MessageNode.Answer) {
        Bridge.sendRgbLedControlResponse(
            requestId: request["requestId"] as? String ?? "", success: answer.ok, error: answer.code,
            message: answer.message
        )
    }

    /// Mentra Live 2: bes_crash_reported's answer, as the bes_crash_reported_ack the SDK waits for.
    static func emitBesCrashReportedAck(request: [String: Any], _ answer: MessageNode.Answer) {
        var ack: [String: Any] = [
            "incidentKey": request["incidentKey"] as? String ?? "",
            "reportId": request["reportId"] as? String ?? "",
            "ok": answer.ok,
        ]
        if !answer.ok { ack["error"] = answer.code ?? Codes.failed }
        Bridge.log("LIVE: bes_crash_reported_ack incidentKey=\(ack["incidentKey"] ?? "") ok=\(answer.ok) \(answer.code ?? "")")
        Bridge.sendTypedMessage("bes_crash_reported_ack", body: ack)
    }

    /// Stream control identifies the current ASG session by its eight-digit sid.
    private func noteLive2AsgSession() {
        guard messageChannel != nil, let ses = GlassesTransport.shared.messages.session(Nodes.asg) else { return }
        let sid = Self.live2Sid(ses)
        guard sid != glassesSessionId else { return }
        glassesSessionId = sid
        streamControlVersion = 1
        Bridge.sendTypedMessage("stream_control_ready", body: ["sid": sid, "streamControlVersion": 1])
        readinessCompletedThisBleSession = true
        handleGlassesReady()
    }

    /// A session as payloads name it (sid): eight hex digits, as the ASG client writes its own.
    static func live2Sid(_ ses: Int64) -> String {
        String(format: "%08llx", ses)
    }

    /// Request `type` of the BES: its ok goes to the BES reader.
    @discardableResult
    private func requestLive2Bes(_ type: MessageType, _ body: [String: Any]) -> Bool {
        requestLive2(Nodes.bes, type, body) { [weak self] answer in
            if answer.ok { self?.handleLive2BesMessage(type.rawValue, answer.body ?? [:]) }
        }
    }

    /// Sets one BES switch by name (bodies.set_switch); the ok carries every switch.
    private func setLive2Switch(_ name: String, _ on: Bool) {
        requestLive2Bes(.setSwitch, [name: on])
    }

    /// One event from Mentra Live 2, read by its type: the BES's by the K900 reader, the ASG
    /// client's (and the BES's bare pairing messages) by the JSON reader.
    func handleLive2Event(_ event: MessageNode.Event) {
        guard let type = MessageType(rawValue: event.type) else {
            Bridge.log(MessageNode.unhandledLine(event.type, event.from, 0))
            return
        }
        if event.from == Nodes.bes, !Self.besPairingTypes.contains(type) {
            handleLive2BesMessage(type.rawValue, event.body)
            return
        }
        if event.from == Nodes.asg { noteLive2AsgSession() }
        processJsonObject(renamed(event.body, type))
    }

    /// The BES's pairing messages, read with the ASG client's by the JSON reader.
    static let besPairingTypes: Set<MessageType> = [.pairing, .pairingModeStarted, .pairingModeEnded, .classicLink]

    /// A BES message or reply of `type` with its body, to the K900 reader.
    private func handleLive2BesMessage(_ type: String, _ body: [String: Any]) {
        handleK900Command(type, json: body, body: body, object: body, raw: body, status: 0)
    }

    /// The message channel, as the glasses transport's Bluetooth link to the BES and through it to
    /// the ASG client: one envelope per channel message.
    private let transportBluetoothLink = TransportBluetoothLink()

    /// The transport calls it from any thread while it holds its own lock, so it never waits for
    /// the main thread: it keeps its own copy of the channel, which MentraLive updates, and the
    /// channel's `send` only queues the bytes for the channel's thread.
    private final class TransportBluetoothLink: MessageLink {
        let name = GlassesTransport.bluetooth
        private let lock = NSLock()
        private var channel: MentraLiveL2capChannel?
        private var maxMessage = 0

        func use(_ channel: MentraLiveL2capChannel?, max: Int) {
            lock.withLock {
                self.channel = channel
                maxMessage = max
            }
        }

        func isUp() -> Bool {
            lock.withLock { channel != nil }
        }

        func send(_ frame: String) -> Bool {
            let (channel, max) = lock.withLock { (self.channel, maxMessage) }
            guard let channel, let bytes = MessageFraming.encode(Data(frame.utf8), maxMessage: max) else { return false }
            return channel.send(bytes)
        }
    }

    /// Mentra Live 2's versions: `asg` (the ASG client's build), `bes` and `system`, and its
    /// identity: `serial`, `bluetooth_mac` and `wifi_mac`.
    @discardableResult
    func handleLive2Version(_ body: [String: Any]) -> VersionInfoResult? {
        let version: (String) -> String? = { (body[$0] as? String) ?? (body[$0] as? NSNumber)?.stringValue }
        guard let asg = version("asg"), !asg.isEmpty else { return nil }
        versionInfoRequestSession = nil
        wifiLanCapability.report(isWifiProtocolV1(body["wifi_lan_version"]))

        // These are Live 2 model guarantees, not fields negotiated by the ASG version request.
        DeviceStore.shared.apply("glasses", "deferredPhotosVersion", PhotoCapture.deferredPhotosVersion)
        DeviceStore.shared.apply("glasses", "hotspotOtaVersion", 1)
        DeviceStore.shared.apply("glasses", "buildNumber", asg)
        var fields: [String: Any] = ["versionInfoType": "version_info", "buildNumber": asg, "hotspotOtaVersion": 1]
        if let ses = GlassesTransport.shared.messages.session(Nodes.asg) { fields["sid"] = Self.live2Sid(ses) }
        // The BES version is the BES hello's, on this link: the glasses app's `bes` is not read.
        fields["bes_fw_version"] = DeviceStore.shared.get("glasses", "besFirmwareVersion") as? String ?? ""
        // The board parts that failed, from the same BES answer; absent until the BES answered.
        if let faults = body["faults"] as? [Any] { fields["board_faults"] = faults.map { "\($0)" } }
        // The SoC's system version: the field every K900 update check reads (OtaUpdateCheckService).
        if let system = version("system") {
            fields["mtk_fw_version"] = system
            DeviceStore.shared.apply("glasses", "mtkFirmwareVersion", system)
            // Device info's "Firmware version" row.
            DeviceStore.shared.apply("glasses", "firmwareVersion", system)
        }
        // The glasses' identity, fixed for their life: empty only while the glasses don't know it.
        for (key, store) in [("serial", "serialNumber"), ("bluetooth_mac", "bluetoothMacAddress"), ("wifi_mac", "wifiMacAddress")] {
            if let value = version(key), !value.isEmpty { DeviceStore.shared.apply("glasses", store, value) }
        }
        Bridge.sendVersionInfo(fields)
        return VersionInfoResult(values: fields)
    }

    override func enqueueJson(
        _ jsonOriginal: [String: Any],
        wakeUp wakeRequested: Bool,
        requireAck: Bool,
        bridgeLogging: Bool
    ) -> Bool {
        // An envelope through the glasses transport, with no mId and no wake flag.
        sendLive2Json(jsonOriginal)
    }

    override func sendCustomAudioTx(_ enabled: Bool) {
        _ = sendLive2(Nodes.bes, .customAudioTx, ["enable": enabled])
    }

    /// Mentra Live 2 has no ANCS relay.
    override func enableAncsRelayIfAuthorized() {}

    override func sendWifiAdbState(_ enabled: Bool, expectedBluetoothMac: String) throws {
        refuse("set_wifi_adb_state")
        throw BluetoothSdkError(code: "command_send_failed", message: "Mentra Live 2 has no Wi-Fi debugging message.")
    }

    override func sendWifiAdbState(_ enabled: Bool) {
        refuse("set_wifi_adb_state")
    }

    override func sendTouchGestureDefaultCommand(requestId: String, gesture: TouchGesture, enabled: Bool) throws {
        let body: [String: Any] = ["gesture": gesture.rawValue, "enabled": enabled]
        _ = requestLive2(Nodes.bes, .touchGestureDefault, body) { [weak self] answer in
            self?.emitSettingsAnswer(MessageType.touchGestureDefault.rawValue, request: ["request_id": requestId], answer)
        }
    }

    override func sendOtaStart(otaVersionUrl: String?) {
        refuse("ota_start")
    }

    override func sendOtaQueryStatus() {
        refuse("ota_query_status")
    }

    /// No Mentra Live 2 node reads set_ble_mtu.
    override func sendBleMtuConfig() {}

    override func requestBatteryStatus() {
        requestLive2Bes(.battery, [:])
    }

    override func requestVersionInfo(requestId _: String?) {
        _ = requestLive2(Nodes.asg, MessageType.version, [:]) { [weak self] answer in
            if answer.ok, let body = answer.body { self?.handleLive2Version(body) }
        }
    }

    /// Reboot is the update wire's request; the client replies, then reboots.
    override func sendRebootMessage() {
        _ = requestLive2(Nodes.asg, .reboot, [:]) { _ in }
    }

    /// The first ASG message runs readiness on Mentra Live 2.
    override func startReadinessChecks() {}

    /// Mentra Live 2 has no heartbeat: the BES pushes its battery.
    override func startHeartbeat() {}

    /// Mentra Live 2's files go on its file channel, raw.
    override func advertiseFilePayloadCapabilityToBes() {}

    override func sendGlassesMediaVolumeGetCommand() -> Bool {
        requestVolume(.volume, [:])
    }

    override func sendGlassesMediaVolumeSetCommand(level: Int) -> Bool {
        requestVolume(.setVolume, ["volume": max(0, min(15, level))])
    }

    // Live 1 times an uncorrelated event. Here only this request's reply (including its
    // timeout) may settle the volume command, so an old reply cannot complete the next call.
    private func requestVolume(_ type: MessageType, _ body: [String: Any]) -> Bool {
        requestLive2(Nodes.bes, type, body, timeoutMs: 2000) { [self] answer in
            if answer.ok {
                handleLive2BesMessage(type.rawValue, answer.body ?? [:])
                return
            }
            let error = BluetoothSdkError(code: answer.code ?? Codes.failed, message: answer.message ?? "Volume request failed.")
            if type == .volume { failPendingGlassesVolumeGet(error) }
            else { failPendingGlassesVolumeSet(error) }
        }
    }

    /// Mentra Live 2's ASG client drives the LED itself.
    override func sendRgbLedControlAuthority(_: Bool) {}

    /// Mentra Live 2 has no swipe volume control.
    override func setSwipeVolumeControl(_: Bool) {}

    override func sendMicTuningCommand(_ name: String, _ type: MessageType, body: [String: Any]) {
        switch type {
        case .worn:
            // While the board's wear source isn't valid the BES fails `worn` ("wear status not
            // known yet"): the state is unknown, not an error.
            requestLive2(Nodes.bes, type, body) { [weak self] answer in
                if answer.ok {
                    self?.handleLive2BesMessage(type.rawValue, answer.body ?? [:])
                } else if answer.code != Codes.unreachable {
                    WearStore.applyState(.unknown)
                }
            }
        case .unwornPowerOffTimeout:
            // The BES answers ok even when it refuses a value ({ms, ok:false}); a failure means
            // an older BES that doesn't know the type, or no answer.
            requestLive2(Nodes.bes, type, body) { [weak self] answer in
                guard let self else { return }
                if answer.ok {
                    self.handleLive2BesMessage(type.rawValue, answer.body ?? [:])
                    return
                }
                if answer.code == Codes.unknownType {
                    self.unwornPowerOffTimeoutTypeUnknown = true
                    WearStore.setTimeoutSupported(false)
                }
                Bridge.sendTypedMessage(
                    "unworn_power_off_timeout_result", body: ["ok": false, "code": answer.code ?? Codes.failed]
                )
            }
        case .setMicTuning:
            requestLive2(Nodes.bes, type, body) { [weak self] answer in
                guard let self, answer.ok else { return }
                let state = answer.body ?? [:]
                self.handleLive2BesMessage(type.rawValue, state)
                if let levels = self.strictnessTuning(state) { self.requestLive2Bes(.setMicTuning, levels) }
            }
        default:
            requestLive2Bes(type, body)
        }
    }

    override var voiceActivityDetectionStrictnessSupported: Bool { true }

    /// The strictness is set_mic_tuning's open and close levels. A reset goes first: its answer
    /// carries this firmware's own levels, which `strictnessTuning` scales.
    override func sendVoiceActivityDetectionStrictness() {
        lastSentMicTuningBody = nil
        sendMicTuningSetting()
    }

    /// The levels to send after a set_mic_tuning answer, or nil to leave the glasses as they are: at
    /// the default strictness, or while an explicit mic tuning, which owns the levels, is in force.
    func strictnessTuning(_ answer: [String: Any]) -> [String: Any]? {
        let stored = DeviceStore.shared.get("bluetooth", "voice_activity_detection_strictness") as? String ?? ""
        let strictness = VoiceActivityDetectionStrictness(rawValue: stored)
            ?? BluetoothSdkDefaults.voiceActivityDetectionStrictness
        guard strictness != BluetoothSdkDefaults.voiceActivityDetectionStrictness,
              ((answer["overridden"] as? NSNumber)?.intValue ?? 0) == 0
        else { return nil }
        if let tuning = DeviceStore.shared.get("bluetooth", "mic_tuning") as? [String: Any],
           Self.micTuningFields.contains(where: { tuning[$0.name] is NSNumber })
        { return nil }
        guard let defaults = answer["defaults"] as? [String: Any],
              let open = (defaults["open"] as? NSNumber)?.doubleValue, open > 0,
              let close = (defaults["close"] as? NSNumber)?.doubleValue, close > 0
        else { return nil }
        return [
            "open": Int((open * strictness.levelScale).rounded()),
            "close": Int((close * strictness.levelScale).rounded()),
        ]
    }

    /// A BES without the modes answers unknown_type.
    override func sendMicPickupMode(
        _ mode: String, onResult: @escaping (_ confirmed: String?, _ code: String?) -> Void
    ) {
        _ = requestLive2(Nodes.bes, .setMicPickupMode, ["mode": mode]) { answer in
            if answer.ok {
                let confirmed = answer.body?["mode"] as? String
                onResult(confirmed, confirmed == nil ? Codes.failed : nil)
            } else {
                onResult(nil, answer.code == Codes.unknownType ? "unsupported" : answer.code ?? Codes.failed)
            }
        }
    }

    override func restoreMicPickupMode() {
        guard let mode = DeviceStore.shared.get("bluetooth", "mic_pickup_mode") as? String else { return }
        sendMicPickupMode(mode) { confirmed, code in
            guard confirmed != mode else { return }
            Bridge.log("LIVE: mic pickup mode \(mode) not restored: \(code ?? confirmed ?? "?")")
        }
    }

    override func sendUnpair() {
        _ = sendLive2(Nodes.bes, .unpair, [:])
    }

    override var ownLinkCarriesAsgMessages: Bool { false }

    /// Mentra Live 2's phone sends no hello.
    override func sendPhoneHello(reason _: String) {}

    /// `pair` to the BES, on the message channel.
    override func sendPairSelect() {
        _ = sendLive2(Nodes.bes, .pair, [:])
    }

    /// The message channel opens as soon as GATT is ready.
    override func gattReady() {
        openMessageChannel()
    }

    override func attachOtherL2capChannel(_ channel: CBL2CAPChannel) {
        attachMessageChannel(channel)
    }

    override func otherL2capChannelUnavailable() {
        reopenMessageChannelLater()
    }

    override func attachFileChannel(
        _ channel: CBL2CAPChannel, channelId: UUID, token _: MentraLiveNotificationIngress.Token
    ) {
        attachLive2FileChannel(channel, channelId: channelId)
    }

    override func fileChannelClosed() {
        bluetoothFileChannel.use(nil)
    }

    override func closeOtherL2capChannels() {
        wifiLanCapability.reset()
        messageChannelId = nil
        let channel = messageChannel
        messageChannel = nil
        channel?.close()
        messageChannelReopen.reset()
    }

    /// The glasses transport acknowledges Mentra Live 2's messages itself.
    override func handleMessageAck(_: [String: Any], type _: String) -> Bool { false }

    /// The phone burns the BES over GATT and that leg ends on the burn's own result, so the BES's
    /// report is not an update status.
    override var besReportIsUpdateStatus: Bool { false }

    /// Mentra Live 2's messages go as envelopes (`sendLive2`): no K900 string frame goes on GATT.
    override func gattAccepts(_ data: Data) -> Bool {
        guard data.count >= 7, data[data.startIndex + 2] == K900Codec.CMD_TYPE_STRING else { return true }
        Bridge.log("LIVE: transport: a K900 frame on Mentra Live 2, dropped")
        return false
    }

    override func micTuningKey(_ field: MicTuningField) -> String { field.live2 }

    /// Every Mentra Live 2 BES has it.
    override var hasMicTuning: Bool { true }

    /// Every Mentra Live 2 BES that knows the name has it: older ones refuse the unknown names
    /// wear_detection and unworn_power_off, so their wear behavior stays as it was.
    override var hasUnwornPowerOffSwitch: Bool { true }

    /// The BES that takes unworn_power_off_timeout is the one whose `worn` report carries
    /// `confirmed`; older ones refuse the unknown type. Its `worn` report also carries the
    /// timeout in use (`timeout_ms`), so it needs no separate read on connect.
    override var hasUnwornPowerOffTimeout: Bool { wornReportHasConfirmed && !unwornPowerOffTimeoutTypeUnknown }

    override var wearIntervalKey: String { "interval_ms" }

    /// Mentra Live 2's name for each switch (bodies.set_switch).
    private static func switchName(_ glassesSwitch: GlassesSwitch) -> String {
        switch glassesSwitch {
        case .voiceActivity: "voice_activity"
        case .loudnessGate: "loudness_gate"
        case .wearDetection: "wear_detection"
        case .unwornPowerOff: "unworn_power_off"
        case .touchReports: "touch_reports"
        }
    }

    override func setSwitch(_ glassesSwitch: GlassesSwitch, _ on: Bool) -> Bool {
        setLive2Switch(Self.switchName(glassesSwitch), on)
        return true
    }

    override func sendAsgMessage(_ json: [String: Any], as type: MessageType) {
        if type == .reportWifi {
            _ = requestLive2(Nodes.asg, type, [:]) { [weak self] answer in
                guard let self, answer.ok, let body = answer.body, body["connected"] is Bool else { return }
                _ = try? self.applyWifiReply(body, type: .reportWifi)
            }
            return
        }
        _ = sendLive2(Nodes.asg, type, renamed(json, type))
    }
}

extension MentraLive2 {
    func invalidReply(_ type: MessageType) -> BluetoothSdkError {
        BluetoothSdkError(code: "invalid_response", message: "Invalid reply to \(type.rawValue).")
    }

    func scanWifi(timeoutMs: Int64) async throws -> [WifiScanResult] {
        // The local store uses a scan ID to discard old writes. The wire uses the request ID.
        let scanId = UUID().uuidString
        Bridge.claimWifiScanResults(scanId: scanId)
        var results: [WifiScanResult] = []
        var seen = Set<String>()
        _ = try await requestAsg(.requestWifiScan, timeoutMs: timeoutMs) { chunk in
            for data in chunk["networks_neo"] as? [[String: Any]] ?? [] {
                let result = WifiScanResult(values: data)
                if !result.ssid.isEmpty, seen.insert(result.ssid).inserted { results.append(result) }
            }
        }
        Bridge.updateWifiScanResults(results.map(\.dictionary), scanComplete: true, scanId: scanId)
        return results
    }

    private func applyWifiReply(_ body: [String: Any], type: MessageType) throws -> WifiStatusEvent {
        guard let connected = body["connected"] as? Bool else { throw invalidReply(type) }
        let ssid = body["ssid"] as? String
        let ip = body["local_ip"] as? String
        updateWifiStatus(connected: connected, ssid: ssid ?? "", ip: ip ?? "")
        return WifiStatusEvent(connected: connected, ssid: ssid, localIp: ip)
    }

    func connectWifi(ssid: String, password: String) async throws -> WifiStatusEvent {
        let body = try await requestAsg(.connectWifi, ["ssid": ssid, "password": password], timeoutMs: 45_000)
        guard body["ssid"] as? String == ssid, body["connected"] as? Bool == true else { throw invalidReply(.connectWifi) }
        return try applyWifiReply(body, type: .connectWifi)
    }

    func savedWifi() async throws -> SavedWifiNetworksResult {
        let body = try await requestAsg(.requestSavedWifiNetworks)
        guard let networks = body["networks"] as? [String],
              let outcome = SavedWifiNetworksOutcome(rawValue: body["outcome"] as? String ?? ""),
              outcome == .confirmed || networks.isEmpty else {
            throw invalidReply(.requestSavedWifiNetworks)
        }
        var seen = Set<String>()
        let valid = networks.filter { wifiSsidIsValid($0) && seen.insert($0).inserted }
        return SavedWifiNetworksResult(outcome: outcome, networks: valid, error: nil)
    }

    func forgetWifi(ssid: String) async throws -> WifiForgetResult {
        let body = try await requestAsg(.forgetWifi, ["ssid": ssid])
        guard body["ssid"] as? String == ssid,
              let outcome = WifiForgetOutcome(rawValue: body["outcome"] as? String ?? ""), outcome != .legacyUnverified else {
            throw invalidReply(.forgetWifi)
        }
        let connected = body["connected"] as? Bool
        let current = body["current_ssid"] as? String
        let ip = body["local_ip"] as? String
        if let connected { updateWifiStatus(connected: connected, ssid: current ?? "", ip: ip ?? "") }
        return WifiForgetResult(ssid: ssid, outcome: outcome, connected: connected, currentSsid: current, localIp: ip, error: nil)
    }

    func setHotspot(enabled: Bool) async throws -> HotspotStatusEvent {
        let body = try await requestAsg(.setHotspot, ["enabled": enabled])
        let ssid = body["hotspot_ssid"] as? String
        let password = body["hotspot_password"] as? String
        let ip = body["hotspot_gateway_ip"] as? String
        let frequency = body["hotspot_frequency"] as? Int
        guard body["hotspot_enabled"] as? Bool == enabled,
              let status = HotspotStatus(enabled: enabled, ssid: ssid, password: password, localIp: ip, frequency: frequency) else {
            throw invalidReply(.setHotspot)
        }
        updateHotspotStatus(enabled: enabled, ssid: ssid ?? "", password: password ?? "", ip: ip ?? "", frequency: frequency ?? 0)
        return HotspotStatusEvent(status: status)
    }
}
