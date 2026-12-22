import AVFoundation
import AzureCommunicationCalling
import AzureCommunicationCommon
import CoreGraphics
import CoreText
import ExpoModulesCore
import Foundation
import GlassesMedia
import ImageIO
import MentraBluetoothSDK

public class AcsMeetingModule: Module {
    private var session: AcsMeetingSession?
    /// The glasses network the glasses Wi-Fi service joined; calls only read its verified address.
    private let hotspot = GlassesHotspotNetwork.shared

    private func meetingSession() -> AcsMeetingSession {
        if let session { return session }
        let session = AcsMeetingSession(
            onState: { [weak self] state in self?.sendEvent("onState", state) },
            onIncomingPcm: { [weak self] base64, rate, channels in
                self?.sendEvent("onIncomingPcm", ["base64": base64, "sampleRate": rate, "channels": channels])
            }
        )
        self.session = session
        return session
    }

    public func definition() -> ModuleDefinition {
        Name("MentraAcsMeeting")
        Function("supportsTeamsIdentity") { true }
        Events("onState", "onIncomingPcm")

        AsyncFunction("prepareAgent") { (options: [String: Any], promise: Promise) in
            let token = try requireString(options, "token")
            self.meetingSession().prepareAgent(token: token, displayName: options["displayName"] as? String, identityMode: options["identityMode"] as? String ?? "guest") { result in
                switch result {
                case let .success(state): promise.resolve(state)
                case let .failure(error): promise.reject(error)
                }
            }
        }

        AsyncFunction("join") { (options: [String: Any], promise: Promise) in
            let token = try requireString(options, "token")
            let meetingUrl = (options["meetingUrl"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            // A 1:1 call rings one Teams user instead of joining a meeting link.
            let callee = ((options["callee"] as? [String: Any])?["teamsUserId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            guard (meetingUrl == nil) != (callee == nil) else {
                throw NSError(domain: "MentraAcsMeeting", code: 1, userInfo: [NSLocalizedDescriptionKey: "exactly one of meetingUrl and callee is required"])
            }
            let source = try parseMediaSource(options)
            let video = try parseAcsOutgoingVideo(options["video"])
            // How long to hold the wearer's voice for A/V alignment. The host sends it for a SoftAP
            // call on BLE LC3; absent means none.
            let audioDelayMs = (options["audioDelayMs"] as? NSNumber)?.intValue
            let session = self.meetingSession()
            let join = {
                session.join(
                    token: token, identityMode: options["identityMode"] as? String ?? "guest", meetingUrl: meetingUrl,
                    calleeTeamsUserId: callee, sourceConfig: source,
                    displayName: options["displayName"] as? String,
                    dumpWav: options["dumpPcmWav"] as? Bool ?? false,
                    audioSource: options["audioSource"] as? String ?? "glasses", video: video,
                    audioDelayMs: audioDelayMs
                ) { result in
                    switch result {
                    case let .success(state): promise.resolve(state)
                    case let .failure(error): promise.reject(error)
                    }
                }
            }
            guard source.kind == .softap else { join(); return }
            // Bind only to the address this module's hotspot session verified on its Wi-Fi interface.
            self.hotspot.verifiedAddress { address in
                guard let address, source.bindAddress == address else {
                    promise.reject(AcsMeetingError("The glasses hotspot address changed before join"))
                    return
                }
                join()
            }
        }

        AsyncFunction("beginTrace") { (traceId: String) in
            MediaLog.log("SOFTAP_TRACE trace=\(traceId) stage=ios_begin")
        }
        AsyncFunction("leave") { (promise: Promise) in
            guard let session = self.session else { promise.resolve(nil); return }
            session.leaveAndAwait(timeout: 30) { completed in
                if completed { promise.resolve(nil) }
                else { promise.reject(AcsMeetingError("Previous call cleanup is still pending")) }
            }
        }

        AsyncFunction("leaveAndAwait") { (options: [String: Any], promise: Promise) in
            guard let session = self.session else { promise.resolve(["completed": true]); return }
            session.leaveAndAwait(timeout: Double(options["timeoutMs"] as? Int ?? 30000) / 1000) { completed in
                promise.resolve(["completed": completed])
            }
        }

        AsyncFunction("endForEveryone") { (promise: Promise) in
            guard let session = self.session else {
                promise.reject(NSError(
                    domain: "MentraAcsMeeting",
                    code: 3,
                    userInfo: [NSLocalizedDescriptionKey: "No active meeting to end"]
                ))
                return
            }
            session.endForEveryone { error in
                // Local teardown has already run by the time this fires, so a rejection here means
                // "the meeting may still be running", never "you are still in it".
                if let error {
                    promise.reject(error)
                } else {
                    session.snapshot { promise.resolve($0) }
                }
            }
        }

        AsyncFunction("admitParticipant") { (participantId: String, promise: Promise) in
            guard let session = self.session else {
                promise.reject(AcsMeetingError("No active meeting"))
                return
            }
            session.admitParticipant(participantId) { error in
                if let error { promise.reject(error) }
                else { promise.resolve(nil) }
            }
        }

        AsyncFunction("addTeamsUser") { (teamsUserId: String, promise: Promise) in
            guard let session = self.session else {
                promise.reject(AcsMeetingError("No connected call to add a person to"))
                return
            }
            session.addTeamsUser(teamsUserId) { result in
                switch result {
                case let .success(outcome): promise.resolve(outcome)
                case let .failure(error): promise.reject(error)
                }
            }
        }

        // Synchronous on the JavaScript thread, like Android: the BLE LC3 microphone arrives about
        // fifty times a second, and a promise per buffer would cost more than the work. The session
        // never blocks here (no session queue hop); see AcsMeetingSession.pushOutgoingPcm.
        Function("pushOutgoingPcm") { (base64: String, sampleRate: Int, channels: Int) -> Bool in
            self.session?.pushOutgoingPcm(base64, sampleRate: sampleRate, channels: channels) ?? false
        }

        AsyncFunction("setMuted") { (muted: Bool, promise: Promise) in
            guard let session = self.session else { promise.resolve(["state": "idle", "muted": muted]); return }
            session.setMuted(muted) { promise.resolve($0) }
        }

        AsyncFunction("holdOutgoingVideo") { (kind: String, imageBase64: String?, promise: Promise) in
            guard let session = self.session else {
                promise.reject(AcsMeetingError("No active meeting"))
                return
            }
            if session.setOutgoingHold(kind: kind, imageBase64: imageBase64) {
                promise.resolve(nil)
            } else {
                promise.reject(AcsMeetingError("The outgoing card was not sent"))
            }
        }

        AsyncFunction("setVideoEnabled") { (enabled: Bool, promise: Promise) in
            guard let session = self.session else {
                promise.reject(AcsMeetingError("No active meeting"))
                return
            }
            session.setVideoEnabled(enabled) { result in
                switch result {
                case let .success(state): promise.resolve(state)
                case let .failure(error): promise.reject(error)
                }
            }
        }

        AsyncFunction("setAudioSource") { (source: String, promise: Promise) in
            guard let session = self.session else {
                promise.resolve(["state": "idle", "muted": false, "audioSource": source]); return
            }
            session.setAudioSource(source) { promise.resolve($0) }
        }

        AsyncFunction("updateVideoSource") { (whepUrl: String) in
            self.session?.updateVideoSource(whepUrl)
        }

        AsyncFunction("restartVideoSource") {
            self.session?.restartVideoSource()
        }

        AsyncFunction("rebindSoftApIngest") { (promise: Promise) in
            guard let session = self.session else {
                promise.reject(AcsMeetingError("No active meeting to rebind"))
                return
            }
            // The caller rejoins first; that session's verified Wi-Fi binding is the only valid address.
            self.hotspot.verifiedAddress { address in
                session.rebindSoftApIngest(address: address) { result in
                    switch result {
                    case let .success(url): promise.resolve(url)
                    case let .failure(error): promise.reject(error)
                    }
                }
            }
        }

        AsyncFunction("getState") { (promise: Promise) in
            guard let session = self.session else { promise.resolve(["state": "idle", "muted": false]); return }
            session.snapshot { promise.resolve($0) }
        }

        OnDestroy {
            self.session?.leave()
            self.session = nil
        }
    }
}

final class QueuePolicyScheduler: PolicyScheduler {
    private let queue: DispatchQueue
    private var pending: [DispatchWorkItem] = []

    init(queue: DispatchQueue) {
        self.queue = queue
    }

    func schedule(delayMs: Int, task: @escaping () -> Void) {
        let item = DispatchWorkItem(block: task)
        pending.append(item)
        queue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: item)
    }

    func cancelPending() {
        pending.forEach { $0.cancel() }
        pending.removeAll()
    }
}

final class AcsMeetingSession {
    private static let glassesRequiresUnmutedTransport = true
    private let onState: ([String: Any]) -> Void
    private let onIncomingPcm: (String, Int, Int) -> Void
    private let queue = DispatchQueue(label: "com.mentra.acsmeeting")
    private lazy var scheduler = QueuePolicyScheduler(queue: queue)
    private lazy var controller = SessionAudioController(session: self)
    private lazy var applier = AudioPolicyApplier(controller: controller, scheduler: scheduler) { MediaLog.log("ACS-SPIKE \($0)") }
    private var phase = "idle"
    private var muted = false
    /// Whether ACS is sending `videoStream`. Only `setVideoEnabled` turns it off; every call starts on.
    private var videoEnabled = true
    private var videoStream: VirtualOutgoingVideoStream?
    private var meetingUrl: String?
    /// This call rings one Teams user (startCall) rather than joining a meeting, and whether they answered.
    private var personCall = false
    private var personCallAnswered = false
    /// People being rung into this call, and the chat ID that makes it a group call.
    private var addedUsers: [AddedTeamsUser] = []
    private var groupThreadId: String?
    private var lastError: String?
    private var callEndReason: (code: Int, subcode: Int)?
    private var callClient: CallClient?
    private var callAgent: CommonCallAgent?
    private var call: CommonCall?
    private var media: DecodedGlassesMediaSource?
    private var sourceConfig = SourceConfig(url: "")
    private var preparedAgent: CommonCallAgent?
    private var preparedClient: CallClient?
    private var preparedIdentityMode: String?
    private var preparedToken: String?
    private var pendingJoin: ((Result<[String: Any], Error>) -> Void)?
    private var pendingPrepare: ((Result<[String: Any], Error>) -> Void)?
    private var cancelPendingCallJoin: (() -> Void)?
    private let cleanup = DispatchGroup()
    private var frameSender = AcsFrameSender()
    private var pcmBridge: PcmBridge?
    // Clock-domain adapter: microphone producers only ever fill the pacer, and the sender's
    // monotonic-deadline thread drains it into ACS. Mirrors Android's AcsMeetingSession.
    private let pacer = UplinkPacer(log: { MediaLog.log("ACS-SPIKE \($0)") })
    private var uplinkSender: UplinkSender?
    private var configuredAudioDelayMs = 0
    private let avSync = AvSyncProbe(log: { MediaLog.log("ACS-SPIKE \($0)") })
    /// What the microphone producers read off the session queue, which can be blocked for seconds
    /// by an ACS mute round trip. PCM never waits on it.
    private let uplink = UplinkGate()
    private var audioDiagnostics: AcsAudioDiagnostics?
    private var audioOut: RawOutgoingAudioStream?
    private var audioIn: RawIncomingAudioStream?
    private var localOut: LocalOutgoingAudioStream?
    private let phoneMic = PhoneMicCapturer()
    private var audioSource = "glasses"
    private var lastSafety: AudioSafety = .degraded
    // Health of the glasses WHEP feed, reported alongside the ACS phase so the host
    // can tell "call is up, glasses video is dead" from a healthy call.
    private var mediaSource: SourceState = .idle
    private var mediaSourceReason: String?
    private var mediaRestartAttempts = 0
    private var mediaRestartTask: DispatchWorkItem?
    private static let mediaRestartBaseMs = 1000
    private static let mediaRestartMaxMs = 10000
    private var joinGeneration: UInt64 = 0
    private var capabilitiesFeature: CapabilitiesCallFeature?
    /// nil means "not reported yet", which the miniapp shows as End disabled rather than absent.
    private var hangUpForEveryone: (allowed: Bool, reason: String)?
    private var manageLobby: (allowed: Bool, reason: String)?
    private lazy var callDelegateProxy = AcsCallDelegateProxy(
        onStateChange: { [weak self] call in self?.handleCallStateChange(call) },
        onMuteChange: { [weak self] call in self?.handleCallMuteChange(call) },
        onRosterChange: { [weak self] call in self?.refreshRoster(call) }
    )
    private lazy var teamsCallDelegateProxy = AcsTeamsCallDelegateProxy(
        onStateChange: { [weak self] call in self?.handleCallStateChange(call) },
        onMuteChange: { [weak self] call in self?.handleCallMuteChange(call) },
        onRosterChange: { [weak self] call in self?.refreshRoster(call) }
    )
    private var remoteParticipants: [ObjectIdentifier: RemoteParticipant] = [:]
    private lazy var participantDelegateProxy = AcsParticipantDelegateProxy { [weak self] participant in
        self?.queue.async {
            guard let self else { return }
            if let call = self.call { self.refreshAddedUsersLocked(call) }
            guard self.remoteParticipants[ObjectIdentifier(participant)] === participant else { return }
            self.onState(self.snapshotLocked())
        }
    }

    private lazy var capabilitiesDelegateProxy = AcsCapabilitiesDelegateProxy(
        onChanged: { [weak self] in self?.refreshCapabilities() }
    )

    init(onState: @escaping ([String: Any]) -> Void, onIncomingPcm: @escaping (String, Int, Int) -> Void) {
        self.onState = onState
        self.onIncomingPcm = onIncomingPcm
    }

    /// Expo callers must not enumerate the roster or read session fields off queue.
    func snapshot(completion: @escaping ([String: Any]) -> Void) {
        queue.async { completion(self.snapshotLocked()) }
    }

    private func snapshotLocked() -> [String: Any] {
        dispatchPrecondition(condition: .onQueue(queue))
        var result: [String: Any] = [
            "state": phase,
            "muted": muted,
            "videoEnabled": videoEnabled,
            "provider": "acs-teams",
            "audioSource": audioSource,
            "activeStream": controller.readActive().rawValue,
            "audioSafety": lastSafety.rawValue,
            "mediaSource": mediaSource.rawValue,
            "participants": remoteParticipants.values.map(Self.describeParticipant).sorted {
                ($0["id"] as? String ?? "") < ($1["id"] as? String ?? "")
            },
        ]
        // Always present, so a host that simply has not heard from Teams yet is distinguishable
        // from one that cannot report capabilities at all. Keys are omitted rather than sent as
        // null while unknown; the host parses a missing key as unknown.
        var hangUp: [String: Any] = [:]
        if let capability = hangUpForEveryone {
            hangUp["allowed"] = capability.allowed
            hangUp["reason"] = capability.reason
        }
        var lobby: [String: Any] = [:]
        if let capability = manageLobby {
            lobby["allowed"] = capability.allowed
            lobby["reason"] = capability.reason
        }
        result["capabilities"] = ["hangUpForEveryone": hangUp, "manageLobby": lobby]
        if let ingestUrl = media?.ingestUrl { result["ingestUrl"] = ingestUrl }
        if let mediaSourceReason { result["mediaSourceReason"] = mediaSourceReason }
        if let meetingUrl { result["meetingUrl"] = meetingUrl }
        if let lastError { result["error"] = lastError }
        if let callEndReason {
            result["endReason_code"] = callEndReason.code
            result["endReason_subcode"] = callEndReason.subcode
        }
        return result
    }

    func prepareAgent(token: String, displayName: String?, identityMode: String = "guest", completion: @escaping (Result<[String: Any], Error>) -> Void) {
        queue.async {
            guard self.cleanup.wait(timeout: .now()) == .success, self.pendingPrepare == nil, self.pendingJoin == nil, self.call == nil, self.media == nil else {
                completion(.failure(AcsMeetingError("Previous call cleanup is still pending"))); return
            }
            self.leaveLocked()
            let generation = self.joinGeneration
            self.pendingPrepare = completion
            do {
                let client = CallClient()
                self.preparedClient = client
                let credential = try CommunicationTokenCredential(token: token)
                let options = CallAgentOptions()
                options.displayName = displayName ?? "Mentra Call"
                createMeetingAgent(client: client, credential: credential, guestOptions: options, identityMode: identityMode) { agent, error in
                    self.queue.async {
                        guard self.joinGeneration == generation, self.pendingPrepare != nil else { agent?.dispose(); return }
                        let reply = self.pendingPrepare
                        self.pendingPrepare = nil
                        if let agent, error == nil {
                            self.preparedAgent = agent
                            self.preparedToken = token
                            self.preparedIdentityMode = identityMode
                            reply?(.success(self.snapshotLocked()))
                        } else {
                            agent?.dispose()
                            self.preparedClient = nil
                            reply?(.failure(error ?? AcsMeetingError("ACS returned no call agent")))
                        }
                    }
                }
                self.queue.asyncAfter(deadline: .now() + 30) {
                    guard self.joinGeneration == generation, self.pendingPrepare != nil else { return }
                    self.leaveLocked()
                }
            } catch {
                self.pendingPrepare = nil
                self.preparedClient = nil
                completion(.failure(error))
            }
        }
    }

    func join(token: String, identityMode: String = "guest", meetingUrl: String?, calleeTeamsUserId: String? = nil,
              sourceConfig: SourceConfig, displayName: String?, dumpWav: Bool,
              audioSource: String = "glasses", video: AcsOutgoingVideo = .hd, audioDelayMs: Int? = nil,
              completion: @escaping (Result<[String: Any], Error>) -> Void)
    {
        queue.async {
            guard self.cleanup.wait(timeout: .now()) == .success, self.pendingPrepare == nil, self.pendingJoin == nil, self.call == nil, self.media == nil else {
                completion(.failure(AcsMeetingError("Previous call cleanup is still pending"))); return
            }
            let prepared = self.preparedToken == token && self.preparedIdentityMode == identityMode ? self.preparedAgent : nil
            let preparedClient = self.preparedClient
            if prepared != nil { self.preparedAgent = nil; self.preparedClient = nil; self.preparedToken = nil }
            self.leaveLocked(emitIdle: false)
            let generation = self.joinGeneration
            self.pendingJoin = completion
            self.sourceConfig = sourceConfig
            self.audioSource = AcsAudioPolicy.parseSource(audioSource) == .phone ? "phone" : "glasses"
            self.meetingUrl = meetingUrl
            self.personCall = calleeTeamsUserId != nil
            self.personCallAnswered = false
            self.lastError = nil
            self.callEndReason = nil
            self.emit("connecting")
            let useAgent: (CommonCallAgent) -> Void = { agent in
                do { try self.joinWithAgentLocked(agent, generation: generation, meetingUrl: meetingUrl,
                                                  calleeTeamsUserId: calleeTeamsUserId, sourceConfig: sourceConfig, dumpWav: dumpWav, video: video,
                                                  audioDelayMs: audioDelayMs) } catch { self.failJoinLocked(error, generation: generation) }
            }
            if let prepared {
                MediaLog.log("ACS-SPIKE iOS agent reused generation=\(generation)")
                self.callClient = preparedClient
                useAgent(prepared)
            } else {
                do {
                    let credential = try CommunicationTokenCredential(token: token)
                    let client = CallClient()
                    self.callClient = client
                    let options = CallAgentOptions()
                    options.displayName = displayName ?? "Mentra Call"
                    let agentStartedAt = ProcessInfo.processInfo.systemUptime
                    MediaLog.log("ACS-SPIKE iOS agent creation started generation=\(generation)")
                    createMeetingAgent(client: client, credential: credential, guestOptions: options, identityMode: identityMode) { agent, error in
                        self.queue.async {
                            let elapsedMs = Int((ProcessInfo.processInfo.systemUptime - agentStartedAt) * 1000)
                            MediaLog.log("ACS-SPIKE iOS agent creation completed generation=\(generation) elapsedMs=\(elapsedMs) success=\(agent != nil && error == nil)")
                            guard self.joinGeneration == generation else { agent?.dispose(); return }
                            guard let agent, error == nil else {
                                agent?.dispose()
                                self.failJoinLocked(error ?? AcsMeetingError("ACS returned no call agent"), generation: generation)
                                return
                            }
                            useAgent(agent)
                        }
                    }
                } catch { self.failJoinLocked(error, generation: generation) }
            }
            self.queue.asyncAfter(deadline: .now() + 40) {
                guard self.joinGeneration == generation, self.pendingJoin != nil else { return }
                self.failJoinLocked(AcsMeetingError("ACS join timed out"), generation: generation)
            }
        }
    }

    private func joinWithAgentLocked(
        _ agent: CommonCallAgent,
        generation: UInt64,
        meetingUrl: String?,
        calleeTeamsUserId: String?,
        sourceConfig: SourceConfig,
        dumpWav: Bool,
        video: AcsOutgoingVideo,
        audioDelayMs: Int?
    ) throws {
        callAgent = agent
        let diagnostics = AcsAudioDiagnostics()
        audioDiagnostics = diagnostics
        buildUplinkLocked(
            generation: generation,
            softap: sourceConfig.kind == .softap,
            dumpWav: dumpWav,
            audioDelayMs: audioDelayMs,
            diagnostics: diagnostics
        )

        let videoFormat = VideoStreamFormat()
        videoFormat.pixelFormat = .nv12
        videoFormat.width = Int32(video.width)
        videoFormat.height = Int32(video.height)
        videoFormat.framesPerSecond = Float(video.fps)
        let videoOptions = RawOutgoingVideoStreamOptions()
        videoOptions.formats = [videoFormat]
        let videoStream = VirtualOutgoingVideoStream(videoStreamOptions: videoOptions)
        self.videoStream = videoStream
        frameSender = AcsFrameSender()
        frameSender.attach(videoStream)

        let outAudioProperties = RawOutgoingAudioStreamProperties()
        outAudioProperties.sampleRate = .hz48000
        outAudioProperties.channelMode = .mono
        outAudioProperties.format = .pcm16Bit
        outAudioProperties.bufferDuration = .ms20
        let outAudioOptions = RawOutgoingAudioStreamOptions()
        outAudioOptions.properties = outAudioProperties
        let outgoing = RawOutgoingAudioStream(options: outAudioOptions)
        outgoing.events.onStateChanged = { [weak self, weak outgoing] _ in
            guard let outgoing else { return }
            diagnostics.record("outgoing_state_\(outgoing.state)")
            self?.handleOutgoingAudioStateChange(outgoing)
        }
        audioOut = outgoing

        let desired: AudioSourceKind = audioSource == "phone" ? .phone : .glasses
        let plan = AcsAudioPolicy.planJoin(
            desired: desired,
            userMuted: muted,
            glassesRequiresUnmutedTransport: Self.glassesRequiresUnmutedTransport
        )

        // Virtual outgoing stays armed for phone and glasses. A LocalOutgoing
        // stream would make ACS own the phone route and open an echo loop.
        let local: LocalOutgoingAudioStream? = plan.armVirtual ? nil : LocalOutgoingAudioStream()
        localOut = local

        let inAudioProperties = RawIncomingAudioStreamProperties()
        inAudioProperties.sampleRate = .hz16000
        inAudioProperties.channelMode = .mono
        inAudioProperties.format = .pcm16Bit
        let inAudioOptions = RawIncomingAudioStreamOptions()
        inAudioOptions.properties = inAudioProperties
        let incoming = RawIncomingAudioStream(options: inAudioOptions)
        incoming.events.onMixedAudioBufferReceived = { [weak self] args in
            self?.handleIncomingAudio(args, diagnostics: diagnostics)
        }
        audioIn = incoming

        let joinOptions = JoinCallOptions()
        let outgoingVideo = OutgoingVideoOptions()
        outgoingVideo.streams = [videoStream]
        joinOptions.outgoingVideoOptions = outgoingVideo
        let outgoingAudio = OutgoingAudioOptions()
        outgoingAudio.stream = plan.armVirtual ? outgoing : local!
        outgoingAudio.muted = plan.transportMuted
        joinOptions.outgoingAudioOptions = outgoingAudio
        let incomingAudio = IncomingAudioOptions()
        incomingAudio.stream = incoming
        // Return audio is ours to route (base64 → host → A2DP on the glasses), so
        // the raw incoming stream must actually deliver buffers.
        incomingAudio.muted = false
        joinOptions.incomingAudioOptions = incomingAudio

        // Cancellation reserves cleanup and retains the agent until the late join result
        // can be hung up. The retirement deadline still handles an SDK callback that is lost.
        let joinRetirement = CallJoinRetirement<CommonCall>(group: cleanup, queue: queue, dispose: { agent.dispose() }) { call, finished in
            call.hangUp(options: nil) { error in
                if let error { MediaLog.log("ACS-SPIKE cancelled join hangUp failed: \(error)") }
                finished()
            }
        }
        cancelPendingCallJoin = { joinRetirement.cancel() }
        let target: CallTarget = calleeTeamsUserId.map { .teamsUser($0) } ?? .meeting(meetingUrl ?? "")
        joinMeeting(agent: agent, target: target, guestOptions: joinOptions) { call, error in
            self.queue.async {
                guard joinRetirement.receive(call) else { return }
                guard self.callAgent === agent, self.joinGeneration == generation else {
                    call?.hangUp(options: nil) { _ in }
                    return
                }
                self.cancelPendingCallJoin = nil
                if let error {
                    self.failJoinLocked(error, generation: generation)
                    return
                }
                guard let call else {
                    self.failJoinLocked(AcsMeetingError("ACS returned no call"), generation: generation)
                    return
                }
                self.finishJoinLocked(
                    call,
                    generation: generation,
                    sourceConfig: sourceConfig,
                    dumpWav: dumpWav,
                    video: video,
                    plan: plan
                )
            }
        }
    }

    private func finishJoinLocked(
        _ call: CommonCall,
        generation: UInt64,
        sourceConfig: SourceConfig,
        dumpWav: Bool,
        video: AcsOutgoingVideo,
        plan: JoinAudioPlan
    ) {
        guard joinGeneration == generation else {
            call.hangUp(options: nil) { _ in }
            return
        }
        self.call = call
        (call as? Call)?.delegate = callDelegateProxy
        (call as? TeamsCall)?.delegate = teamsCallDelegateProxy
        refreshRosterLocked(call)
        attachCapabilities(call)

        phoneMic.onPcm = { [weak self] pcm, rate, channels in
            self?.feedOutgoingPcm(pcm, sampleRate: rate, channels: channels, generation: generation)
        }
        let source: DecodedGlassesMediaSource = sourceConfig.kind == .softap ? LocalWhipIngestSource() : WhepVideoSource()
        source.onFrame = { [weak self] buffer in
            guard let self else { return }
            // A photo card or still owns the tile. Glasses frames stay off it until that hold ends.
            if self.holdingOutgoing { return }
            if let luma = AcsFrameSender.meanLuma(buffer) { self.avSync.onVideoLuma(luma) }
            DecodedFrameTap.shared.offer(buffer, from: .acs)
            if self.frameSender.send(buffer) { DecodedFrameTap.shared.recordAcsSend() }
        }
        source.onPcm = { [weak self] pcm, rate, channels in
            self?.feedOutgoingPcm(pcm, sampleRate: rate, channels: channels, generation: generation)
        }
        mediaRestartAttempts = 0
        source.onStateChange = { [weak self, weak source] state, reason in
            // Fired from WebRTC/URLSession threads; hop to the session queue so it
            // serializes with join/leave/policy like everything else.
            self?.queue.async {
                guard let self, let source, self.media === source else { return }
                self.onMediaSourceState(state, reason: reason)
            }
        }
        media = source
        applyAudioPolicyOnQueue("join")
        let ready: (Result<String, Error>) -> Void = { result in
            self.queue.async {
                guard self.joinGeneration == generation, self.media === source else { return }
                switch result {
                case .success:
                    // The SDK may have changed state before its delegate was attached.
                    // Reading it here also makes the join result reflect admission already granted.
                    self.refreshCallStateLocked(call)
                    let reply = self.pendingJoin
                    self.pendingJoin = nil
                    reply?(.success(self.snapshotLocked()))
                case let .failure(error): self.failJoinLocked(error, generation: generation)
                }
            }
        }
        if let local = source as? LocalWhipIngestSource {
            local.prepare(config: sourceConfig, completion: ready)
        } else {
            source.start(config: sourceConfig)
            ready(.success(""))
        }
        MediaLog.log("ACS-SPIKE iOS ACS join started source=\(audioSource) profile=\(video.width)x\(video.height)@\(video.fps) armVirtual=\(plan.armVirtual) transportMuted=\(plan.transportMuted)")
    }

    private func failJoinLocked(_ error: Error, generation: UInt64) {
        guard joinGeneration == generation else { return }
        // Record failure before teardown: lastError makes late call callbacks no-ops,
        // and emitIdle=false preserves the terminal error rather than resetting idle.
        let reply = pendingJoin
        pendingJoin = nil
        lastError = error.localizedDescription
        leaveLocked(emitIdle: false)
        emit("error")
        reply?(.failure(error))
    }

    func updateVideoSource(_ whepUrl: String) {
        queue.async {
            // The host has a fresher opinion about where the glasses publish; drop any
            // automatic retry against the old URL.
            guard self.sourceConfig.kind == .whep else { return }
            self.cancelMediaRestart()
            self.media?.restart(config: SourceConfig(url: whepUrl))
        }
    }

    /// Destroy the current SoftAP listener generation and bind a new one on the
    /// address the hotspot verified *now*. The caller rejoins first, then asks for this.
    func rebindSoftApIngest(address: String?, completion: @escaping (Result<String, Error>) -> Void) {
        queue.async {
            guard MediaDiagnostics.softapRecoveryEnabled else {
                completion(.failure(AcsMeetingError("SoftAP ingest rebind is disabled")))
                return
            }
            guard self.sourceConfig.kind == .softap, let source = self.media as? LocalWhipIngestSource else {
                completion(.failure(AcsMeetingError("rebindSoftApIngest is only valid for a SoftAP call")))
                return
            }
            guard let address else {
                completion(.failure(AcsMeetingError("scoped network has no IPv4 address after rejoin")))
                return
            }
            let config = SourceConfig(url: "", kind: .softap, bindAddress: address)
            source.rebindIngest(config: config, completion: completion)
        }
    }

    /// Rebuild the WHEP subscription on the current URL even when it looks healthy.
    /// The host calls this when the phone changed networks.
    func restartVideoSource() {
        queue.async {
            guard self.sourceConfig.kind == .whep else { return }
            self.cancelMediaRestart()
            self.media?.forceRestart()
        }
    }

    private func onMediaSourceState(_ state: SourceState, reason: String) {
        let previous = mediaSource
        mediaSource = state
        mediaSourceReason = reason
        if state == .live { mediaRestartAttempts = 0 }
        if state == .failed { scheduleMediaRestart(reason: reason) }
        // start() emits idle then connecting back to back; one snapshot per real change.
        if previous != state, call != nil, phase != "idle" { onState(snapshotLocked()) }
    }

    /// Native owns first-line recovery: nothing above this layer can see ICE fail, and a
    /// Teams call with a frozen last frame looks healthy from every other angle.
    /// Exponential backoff capped at mediaRestartMaxMs, for as long as the call is alive.
    private func scheduleMediaRestart(reason: String) {
        guard sourceConfig.kind == .whep, call != nil, !["idle", "disconnected", "error"].contains(phase) else { return }
        guard mediaRestartTask == nil else { return }
        let attempt = mediaRestartAttempts
        mediaRestartAttempts += 1
        let delayMs = min(Self.mediaRestartBaseMs << min(attempt, 4), Self.mediaRestartMaxMs)
        MediaLog.log("ACS-SPIKE glasses media source failed (\(reason)); WHEP rebuild #\(attempt + 1) in \(delayMs)ms")
        let task = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.mediaRestartTask = nil
            guard self.call != nil, self.mediaSource == .failed else { return }
            self.media?.forceRestart()
        }
        mediaRestartTask = task
        queue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: task)
    }

    private func cancelMediaRestart() {
        mediaRestartTask?.cancel()
        mediaRestartTask = nil
        mediaRestartAttempts = 0
    }

    func setMuted(_ next: Bool, completion: @escaping ([String: Any]) -> Void) {
        // Before the queue hop, not after it. Muting is the one audio operation whose latency the
        // wearer can hear as a mistake, and the queue can be several ACS round trips deep.
        uplink.setMuted(next)
        queue.async {
            self.muted = next
            self.applyAudioPolicyOnQueue("set-muted")
            completion(self.snapshotLocked())
        }
    }

    /// Stop or resume the camera Teams receives without leaving the call. The glasses source, the
    /// preview tap and the WHEP/WHIP transport keep running; `AcsFrameSender` drops frames while
    /// ACS reports the stream stopped. `videoEnabled` only moves once ACS accepts the change.
    func setVideoEnabled(_ next: Bool, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        queue.async {
            guard let call = self.call, let stream = self.videoStream else {
                completion(.failure(AcsMeetingError("No active meeting")))
                return
            }
            guard self.videoEnabled != next else {
                completion(.success(self.snapshotLocked()))
                return
            }
            let generation = self.joinGeneration
            let finished: (Error?) -> Void = { error in
                self.queue.async {
                    guard self.joinGeneration == generation, self.call === call else {
                        completion(.failure(AcsMeetingError("The meeting ended before the camera changed")))
                        return
                    }
                    if let error {
                        MediaLog.log("ACS-SPIKE setVideoEnabled=\(next) failed: \(error)")
                        completion(.failure(error))
                        return
                    }
                    MediaLog.log("ACS-SPIKE setVideoEnabled=\(next)")
                    self.videoEnabled = next
                    let snapshot = self.snapshotLocked()
                    self.onState(snapshot)
                    completion(.success(snapshot))
                }
            }
            if next {
                call.startVideo(stream: stream, completionHandler: finished)
            } else {
                call.stopVideo(stream: stream, completionHandler: finished)
            }
        }
    }

    func setAudioSource(_ source: String, completion: @escaping ([String: Any]) -> Void) {
        queue.async {
            if AcsAudioPolicy.parseSource(source) == nil {
                MediaLog.log("ACS-SPIKE unknown audioSource=\(source) ignored; source is locked for this call")
            } else {
                MediaLog.log("ACS-SPIKE setAudioSource=\(source) ignored; audio source is locked for this call at \(self.audioSource)")
            }
            completion(self.snapshotLocked())
        }
    }

    private var holdingOutgoing = false
    private var holdTimer: DispatchSourceTimer?
    private var holdBuffer: CVPixelBuffer?

    /// Drop glasses frames and keep sending a full-frame card so Teams does not freeze the last picture.
    func setOutgoingHold(kind: String, imageBase64: String?) -> Bool {
        if kind == "live" {
            stopOutgoingHold()
            return true
        }
        stopOutgoingHold()
        // Render at the size ACS negotiated, not the profile ceiling: ACS renegotiates below the
        // ceiling under load, and a hold frame built at 1280x720 would be dropped for a mismatch.
        let size = frameSender.negotiatedSize() ?? (width: AcsOutgoingVideo.hd.width, height: AcsOutgoingVideo.hd.height)
        guard let buffer = outgoingHoldPixelBuffer(kind: kind, imageBase64: imageBase64, width: size.width, height: size.height) else {
            return false
        }
        holdBuffer = buffer
        holdingOutgoing = true
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(100))
        timer.setEventHandler { [weak self] in
            guard let self, let buffer = self.holdBuffer, self.holdingOutgoing else { return }
            _ = self.frameSender.send(buffer)
        }
        holdTimer = timer
        timer.resume()
        return frameSender.send(buffer)
    }

    private func stopOutgoingHold() {
        holdingOutgoing = false
        holdTimer?.cancel()
        holdTimer = nil
        holdBuffer = nil
    }

    func leave() {
        queue.async {
            self.stopOutgoingHold()
            self.leaveLocked()
        }
    }

    func leaveAndAwait(timeout: TimeInterval, completion: @escaping (Bool) -> Void) {
        queue.async {
            self.leaveLocked()
            DispatchQueue.global(qos: .userInitiated).async {
                completion(self.cleanup.wait(timeout: .now() + max(0, min(timeout, 60))) == .success)
            }
        }
    }

    /**
     End the meeting for everyone, then tear this device down.

     Local teardown runs whether or not ACS accepted the hang-up, and the error is reported after
     it. The wearer is out of the call either way; what the caller learns from a rejection is only
     that the others may still be in it.

     A known-denied capability is refused locally rather than sent. Teams only lets a presenter end
     a meeting for everyone, ACS rejects the attempt with an opaque error, and the wearer would have
     sat through a confirm sheet for nothing. An *unknown* capability is not a refusal: it is the
     ordinary state before the first capabilities event, and letting ACS answer is more honest than
     guessing.
     */
    func endForEveryone(completion: @escaping (Error?) -> Void) {
        queue.async { [weak self] in
            guard let self else { return }
            if let refusal = self.hangUpForEveryoneRefusal() {
                completion(NSError(
                    domain: "MentraAcsMeeting",
                    code: 3,
                    userInfo: [NSLocalizedDescriptionKey: refusal]
                ))
                return
            }
            guard let active = self.call else {
                self.leaveLocked()
                completion(NSError(
                    domain: "MentraAcsMeeting",
                    code: 3,
                    userInfo: [NSLocalizedDescriptionKey: "No active meeting to end"]
                ))
                return
            }
            let options = HangUpOptions()
            options.forEveryone = true
            active.hangUp(options: options) { [weak self] error in
                guard let self else {
                    completion(error)
                    return
                }
                if let error {
                    MediaLog.log("ACS-SPIKE endForEveryone failed: \(error)")
                }
                self.queue.async {
                    self.leaveLocked()
                    completion(error)
                }
            }
        }
    }

    /// The refusal to report, or nil when the End should be attempted.
    private func hangUpForEveryoneRefusal() -> String? {
        guard let capability = readHangUpForEveryone(), !capability.allowed else { return nil }
        return "hang_up_for_everyone_not_allowed:\(capability.reason)"
    }

    /// Ring one more Teams user into this call to a person. Completes once they join, or with Teams' end code once they
    /// don't; the call itself goes on either way.
    func addTeamsUser(_ teamsUserId: String, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        queue.async { [weak self] in
            guard let self, self.personCall, let active = self.call as? TeamsCall, active.state == .connected else {
                completion(.failure(AcsMeetingError("No connected call to add a person to")))
                return
            }
            let threadId = self.groupThreadId ?? groupCallThreadId(existing: active.callInfo.meetingThreadId)
            self.groupThreadId = threadId
            do {
                let participant: RemoteParticipant? = try active.add(
                    participant: MicrosoftTeamsUserIdentifier(userId: teamsUserId),
                    options: AddTeamsParticipantOptions(threadId: threadId)
                )
                guard let participant else { throw AcsMeetingError("Teams did not ring this person") }
                // Its own events too: the roster may not list them until they answer.
                participant.delegate = self.participantDelegateProxy
                self.addedUsers.append(AddedTeamsUser(participant) { outcome in
                    MediaLog.log("ACS-SPIKE added person settled \(outcome)")
                    completion(outcome)
                })
                self.refreshAddedUsersLocked(active)
            } catch {
                MediaLog.log("ACS-SPIKE adding a person failed \(error)")
                completion(.failure(error))
            }
        }
    }

    private func refreshAddedUsersLocked(_ active: CommonCall) {
        dispatchPrecondition(condition: .onQueue(queue))
        let listed = Set(active.remoteParticipants.map(\.identifier.rawId))
        addedUsers.forEach { $0.refresh(listed: listed) }
        addedUsers.removeAll(where: \.settled)
    }

    /// Nobody is being rung into a call that is over.
    private func endAddedUsersLocked() {
        dispatchPrecondition(condition: .onQueue(queue))
        addedUsers.forEach { $0.callEnded() }
        addedUsers.removeAll()
        groupThreadId = nil
    }

    /// Admit only the selected guest from this call. Never changes meeting policy.
    func admitParticipant(_ participantId: String, completion: @escaping (Error?) -> Void) {
        queue.async { [weak self] in
            guard let self, let active = self.call, active.state == .connected else {
                completion(AcsMeetingError("No connected meeting"))
                return
            }
            guard self.readCapability(.manageLobby)?.allowed == true else {
                completion(AcsMeetingError("This meeting does not allow you to admit guests"))
                return
            }
            guard let guest = active.callLobby.participants.first(where: {
                $0.identifier.rawId == participantId && $0.state == .inLobby
            }) else {
                completion(AcsMeetingError("This guest is no longer waiting in the lobby"))
                return
            }
            active.callLobby.admit(identifiers: [guest.identifier]) { [weak self] result, error in
                guard let self else {
                    completion(error ?? AcsMeetingError("The meeting ended"))
                    return
                }
                self.queue.async {
                    guard self.call === active else {
                        completion(AcsMeetingError("The meeting changed before admission completed"))
                        return
                    }
                    if let error { completion(error); return }
                    guard result?.successCount == 1, result?.failedParticipants.isEmpty == true else {
                        completion(AcsMeetingError("Teams did not admit this guest"))
                        return
                    }
                    self.refreshRosterLocked(active)
                    self.onState(self.snapshotLocked())
                    completion(nil)
                }
            }
        }
    }

    /**
     Subscribe to the runtime capability that decides whether End is offered.

     Subscribed rather than read once: Teams can grant the capability after admission (a wearer
     promoted to presenter mid-call), and an End button that never turns on is the same bug as one
     that lies about what it does.
     */
    private func attachCapabilities(_ call: CommonCall) {
        let feature = call.feature(Features.capabilities)
        capabilitiesFeature = feature
        feature.delegate = capabilitiesDelegateProxy
        refreshCapabilities()
    }

    fileprivate func refreshCapabilities() {
        queue.async { [weak self] in
            guard let self else { return }
            let next = self.readHangUpForEveryone()
            let lobby = self.readCapability(.manageLobby)
            guard next?.allowed != self.hangUpForEveryone?.allowed
                || next?.reason != self.hangUpForEveryone?.reason
                || lobby?.allowed != self.manageLobby?.allowed
                || lobby?.reason != self.manageLobby?.reason else { return }
            self.hangUpForEveryone = next
            self.manageLobby = lobby
            MediaLog.log("ACS-SPIKE hangUpForEveryone allowed=\(next?.allowed.description ?? "unknown") reason=\(next?.reason ?? "-")")
            self.onState(self.snapshotLocked())
        }
    }

    /// Drop the capability so the next call starts unknown instead of inheriting the last one's.
    private func detachCapabilities() {
        capabilitiesFeature?.delegate = nil
        capabilitiesFeature = nil
        hangUpForEveryone = nil
        manageLobby = nil
    }

    private func readHangUpForEveryone() -> (allowed: Bool, reason: String)? {
        readCapability(.hangUpForEveryone)
    }

    private func readCapability(_ type: ParticipantCapabilityType) -> (allowed: Bool, reason: String)? {
        guard let feature = capabilitiesFeature else { return nil }
        guard let capability = feature.capabilities.first(where: { $0.type == type }) else { return nil }
        return (capability.isAllowed, String(describing: capability.reason))
    }

    fileprivate func applyAudioPolicy(_ reason: String) {
        queue.async { self.applyAudioPolicyOnQueue(reason) }
    }

    private func applyAudioPolicyOnQueue(_ reason: String) {
        dispatchPrecondition(condition: .onQueue(queue))
        let desired: AudioSourceKind = audioSource == "phone" ? .phone : .glasses
        lastSafety = applier.apply(desired: desired, userMuted: muted, reason: reason)
        if lastSafety == .unsafe {
            MediaLog.log("ACS-SPIKE audioSafety=unsafe — mute and stopAudio both failed; unintended mic may be live")
        }
        onState(snapshotLocked())
    }

    /// Build this call's uplink: the chain that delays and resamples, sized for its producer.
    private func buildUplinkLocked(generation: UInt64, softap: Bool, dumpWav: Bool, audioDelayMs: Int?, diagnostics: AcsAudioDiagnostics) {
        dispatchPrecondition(condition: .onQueue(queue))
        let bridge = PcmBridge(dumpWav: dumpWav)
        pcmBridge = bridge
        let delayMs = min(max(audioDelayMs ?? 0, 0), PcmUplinkChain.maxDelayMs)
        configuredAudioDelayMs = delayMs
        // BLE LC3 arrives in 90–130 ms bursts; WHEP and the phone microphone do not.
        let headroom = softap && audioSource != "phone" ? UplinkPacer.lc3TargetMs : UplinkPacer.targetMs
        pacer.configureTarget(headroom)
        // Move delay into a jitter buffer that can absorb BLE bursts, rather than adding latency.
        let chainDelayMs = max(0, delayMs - (headroom - UplinkPacer.targetMs))
        avSync.reset()
        let avSync = avSync
        let chain = PcmUplinkChain(
            pacer: pacer,
            delayMs: chainDelayMs,
            onIngest: { pcm, rate, channels in
                bridge.observe(pcm16Le: pcm, sampleRate: rate, channels: channels)
                avSync.onAudio(pcm)
            }
        )
        uplink.attach(chain: chain, generation: generation, diagnostics: diagnostics)
        MediaLog.log("ACS-SPIKE uplink targetMs=\(headroom) audioDelayMs=\(delayMs) chainDelayMs=\(chainDelayMs)")
    }

    /// Accept one buffer of microphone PCM from the host: the BLE LC3 path, where the glasses
    /// encode their microphone, the Bluetooth SDK decodes it on the phone, and the host forwards it
    /// here instead of the wearer's voice riding the WHIP track. A hard drop rather than a buffer
    /// when there is no call to feed: a frame kept for a session that is going away is a frame
    /// played into the next call. Runs on the JavaScript thread and never touches `queue`.
    ///
    /// - Returns: true when the buffer entered the uplink
    func pushOutgoingPcm(_ base64: String, sampleRate: Int, channels: Int) -> Bool {
        guard let generation = uplink.acceptingExternalPcm() else { return false }
        guard let pcm = Data(base64Encoded: base64), !pcm.isEmpty else {
            MediaLog.log("ACS-SPIKE pushOutgoingPcm got undecodable base64 len=\(base64.count)")
            return false
        }
        feedOutgoingPcm(pcm, sampleRate: sampleRate, channels: channels, generation: generation)
        return true
    }

    /// Resample here, but do not touch ACS: sending from the producer's thread hands ACS the
    /// glasses' audio clock in bursts. The pacer decides when.
    private func feedOutgoingPcm(_ pcm: Data, sampleRate: Int, channels: Int, generation: UInt64) {
        uplink.ingest(pcm, sampleRate: sampleRate, channels: channels, generation: generation)
    }

    private func startUplinkLocked(_ stream: RawOutgoingAudioStream) {
        dispatchPrecondition(condition: .onQueue(queue))
        guard uplinkSender == nil else { return }
        pacer.reset()
        let uplink = uplink
        let bridge = pcmBridge
        let sender = UplinkSender(
            pacer: pacer,
            transport: AcsUplinkTransport(stream: stream, diagnostics: audioDiagnostics),
            muted: { uplink.isMuted },
            pcmMeanAbs: { bridge?.lastMeanAbs ?? -1 },
            log: { MediaLog.log("ACS-SPIKE \($0)") },
            logError: { message, error in MediaLog.log("ACS-SPIKE \(message): \(error.map { "\($0)" } ?? "-")") }
        )
        uplinkSender = sender
        sender.start()
        // The A/V configuration this call ran with, stated once so a receiver recording can be
        // attributed to it. The measured ingest offset is the separate `AVSYNC clap audioLeadMs`
        // line: a delay that is configured is not an offset that was observed.
        MediaLog.log("ACS-SPIKE P8 audio-up config configuredDelayMs=\(configuredAudioDelayMs) audioTimestamps=true")
    }

    private func stopUplinkLocked() {
        dispatchPrecondition(condition: .onQueue(queue))
        uplinkSender?.stop()
        uplinkSender = nil
        pacer.reset()
    }

    private func emit(_ next: String) {
        phase = next
        uplink.setCallLive(!["idle", "disconnected", "error"].contains(next))
        onState(snapshotLocked())
    }

    private func leaveLocked(emitIdle: Bool = true) {
        dispatchPrecondition(condition: .onQueue(queue))
        stopOutgoingHold()
        audioDiagnostics?.finish()
        audioDiagnostics = nil
        joinGeneration &+= 1
        let joinReply = pendingJoin
        pendingJoin = nil
        joinReply?(.failure(AcsMeetingError("Meeting join cancelled")))
        let prepareReply = pendingPrepare
        pendingPrepare = nil
        prepareReply?(.failure(AcsMeetingError("Meeting preparation cancelled or timed out")))
        preparedAgent?.dispose()
        preparedAgent = nil
        preparedClient = nil
        preparedToken = nil
        phoneMic.setEnabled(false)
        phoneMic.onPcm = nil
        stopUplinkLocked()
        applier.reset()
        scheduler.cancelPending()
        // Drop buffered voice before the dump: whatever is still in the chain belongs to a call
        // that is over, and the next call builds its own chain rather than inheriting this one.
        uplink.detach()
        pcmBridge?.finishDump()
        // Detach before stop so the teardown's own idle transition does not emit a
        // snapshot (or schedule a rebuild) for a call that is going away.
        cancelMediaRestart()
        detachCapabilities()
        detachRoster()
        media?.onStateChange = nil
        media?.onFrame = nil
        media?.onPcm = nil
        mediaSource = .idle
        mediaSourceReason = nil
        if let local = media as? LocalWhipIngestSource {
            cleanup.enter()
            local.stop { self.cleanup.leave() }
        } else { media?.stop() }
        frameSender.detach()
        let leavingCall = call
        let leavingAgent = callAgent
        let cancelJoin = cancelPendingCallJoin
        cancelPendingCallJoin = nil
        (leavingCall as? Call)?.delegate = nil
        (leavingCall as? TeamsCall)?.delegate = nil
        if let leavingCall {
            // CallAgent.dispose releases all local SDK resources. The retirement deadline
            // also disposes the agent if hangUp loses its callback, before opening the barrier.
            let retirement = CallAgentRetirement(group: cleanup, queue: queue) { leavingAgent?.dispose() }
            leavingCall.hangUp(options: nil) { error in
                self.queue.async {
                    if let error { MediaLog.log("ACS-SPIKE leave hangUp failed: \(error)") }
                    retirement.finish()
                }
            }
        } else if let cancelJoin {
            // Keep the agent alive while awaiting the cancelled join and its hang-up.
            cancelJoin()
        } else {
            // Agent creation has no call to retire; its callback disposes any late agent.
            leavingAgent?.dispose()
        }
        callAgent = nil
        callClient = nil
        call = nil
        media = nil
        audioOut = nil
        audioIn = nil
        localOut = nil
        pcmBridge = nil
        muted = false
        uplink.setMuted(false)
        videoEnabled = true
        videoStream = nil
        audioSource = "glasses"
        lastSafety = .degraded
        meetingUrl = nil
        endAddedUsersLocked()
        personCall = false
        personCallAnswered = false
        // Clearing lastError is scoped to the clean idle reset. A failed join tears down
        // with emitIdle=false and relies on lastError staying set so emit("error") still
        // carries it and the call delegate keeps ignoring late disconnected callbacks.
        if emitIdle {
            lastError = nil
            callEndReason = nil
            emit("idle")
        }
    }

    fileprivate func currentCall() -> CommonCall? {
        call
    }

    fileprivate func setPhonePcmEnabled(_ enabled: Bool) {
        phoneMic.setEnabled(enabled)
    }

    /// Route the wearer's voice from exactly one place: BLE LC3 pushed by the host on a SoftAP
    /// call, the relay's decoded track otherwise.
    fileprivate func setGlassesPcmEnabled(_ enabled: Bool) {
        dispatchPrecondition(condition: .onQueue(queue))
        let routing = GlassesPcmRouting.decide(softap: sourceConfig.kind == .softap, enabled: enabled)
        uplink.setExternalPcmEnabled(routing.externalPcm)
        media?.setPcmDeliveryEnabled(routing.relayPcm)
    }

    private func handleCallStateChange(_ changedCall: CommonCall) {
        queue.async {
            guard self.call === changedCall, self.lastError == nil else { return }
            self.refreshCallStateLocked(changedCall)
        }
    }

    private func refreshCallStateLocked(_ changedCall: CommonCall) {
        switch changedCall.state {
        case .connecting: emit("connecting")
        // A 1:1 call: the callee's Teams is ringing.
        case .ringing, .earlyMedia: emit("ringing")
        case .inLobby: emit("lobby")
        case .connected:
            personCallAnswered = true
            emit("connected")
            applyAudioPolicyOnQueue("call-connected")
        case .disconnected:
            let reason = changedCall.callEndReason
            callEndReason = (Int(reason.code), Int(reason.subcode))
            // A call to a person that ends unanswered (declined, busy, no answer) ended; it didn't
            // fail. The host reads why from the end code.
            let unanswered = personCall && !personCallAnswered
            if !unanswered && (phase == "connecting" || phase == "lobby") {
                let error = AcsMeetingError("The Teams call ended before admission (ACS \(reason.code)/\(reason.subcode))")
                if pendingJoin != nil {
                    failJoinLocked(error, generation: joinGeneration)
                    return
                }
                lastError = error.localizedDescription
            }
            endAddedUsersLocked()
            emit("disconnected")
        // The final reason is only available at disconnected. Reporting disconnecting as
        // terminal makes the host dispose the call before that diagnostic can arrive.
        case .disconnecting: break
        default: break
        }
    }

    private func handleOutgoingAudioStateChange(_ stream: RawOutgoingAudioStream) {
        queue.async {
            guard self.audioOut === stream else { return }
            let ready = stream.state == .started
            self.uplink.setOutgoingReady(ready)
            MediaLog.log("ACS-SPIKE iOS raw outgoing audio state=\(stream.state)")
            if ready { self.startUplinkLocked(stream) } else { self.stopUplinkLocked() }
            self.applyAudioPolicyOnQueue("virtual-stream-state")
        }
    }

    private func handleCallMuteChange(_ changedCall: CommonCall) {
        queue.async {
            guard self.call === changedCall, self.lastError == nil else { return }
            self.applyAudioPolicyOnQueue("outgoing-audio-state")
        }
    }

    private func refreshRoster(_ changedCall: CommonCall) {
        queue.async {
            guard self.call === changedCall else { return }
            self.refreshRosterLocked(changedCall)
            self.onState(self.snapshotLocked())
        }
    }

    private func refreshRosterLocked(_ changedCall: CommonCall) {
        dispatchPrecondition(condition: .onQueue(queue))
        let current = Dictionary(uniqueKeysWithValues: changedCall.remoteParticipants.map {
            (ObjectIdentifier($0), $0)
        })
        for (id, participant) in remoteParticipants where current[id] == nil {
            participant.delegate = nil
        }
        remoteParticipants = current
        for participant in current.values {
            participant.delegate = participantDelegateProxy
        }
        refreshAddedUsersLocked(changedCall)
    }

    private func detachRoster() {
        dispatchPrecondition(condition: .onQueue(queue))
        for participant in remoteParticipants.values {
            participant.delegate = nil
        }
        remoteParticipants.removeAll()
    }

    private static func describeParticipant(_ participant: RemoteParticipant) -> [String: Any] {
        let state: String
        switch participant.state {
        case .connected: state = "connected"
        case .connecting, .ringing, .earlyMedia: state = "connecting"
        case .inLobby: state = "lobby"
        case .hold: state = "hold"
        case .disconnected: state = "disconnected"
        case .idle: state = "idle"
        @unknown default: state = "idle"
        }
        return [
            "id": participant.identifier.rawId,
            "displayName": participant.displayName,
            "state": state,
            "isMuted": participant.isMuted,
            "isSpeaking": participant.isSpeaking,
        ]
    }

    private func handleIncomingAudio(_ args: IncomingMixedAudioEventArgs, diagnostics: AcsAudioDiagnostics) {
        let rawBuffer = args.audioBuffer
        defer { rawBuffer.dispose() }
        guard let pcmBuffer = rawBuffer.buffer as? AVAudioPCMBuffer,
              let data = PcmBridge.pcm16Data(from: pcmBuffer)
        else {
            diagnostics.record("incoming_unreadable")
            return
        }
        diagnostics.record("incoming_pcm", pcm: data)
        onIncomingPcm(
            data.base64EncodedString(),
            Int(args.streamProperties.sampleRate.valueInHz),
            Int(args.streamProperties.channelMode.channelCount)
        )
    }
}

final class SessionAudioController: AudioStreamController {
    private weak var session: AcsMeetingSession?

    init(session: AcsMeetingSession) {
        self.session = session
    }

    func readActive() -> ActiveStreamKind {
        guard let call = session?.currentCall() else { return .none }
        let stream = call.activeOutgoingAudioStream
        guard stream.state == .started else { return .none }
        switch stream.type {
        case .virtualOutgoing: return .virtual
        case .localOutgoing: return .local
        default: return .none
        }
    }

    func isPhysicallyMuted() -> Bool? {
        session?.currentCall()?.isOutgoingAudioMuted
    }

    func setGlassesPcmEnabled(_ enabled: Bool) {
        session?.setGlassesPcmEnabled(enabled)
    }

    func setPhonePcmEnabled(_ enabled: Bool) {
        session?.setPhonePcmEnabled(enabled)
    }

    func mutePhysical() -> Result<Void, Error> {
        switch CallGuard.require(session?.currentCall()) {
        case let .failure(error): return .failure(error)
        case let .success(call):
            return waitForAcsOperation { completion in
                call.muteOutgoingAudio(completionHandler: completion)
            }
        }
    }

    func unmutePhysical() -> Result<Void, Error> {
        switch CallGuard.require(session?.currentCall()) {
        case let .failure(error): return .failure(error)
        case let .success(call):
            return waitForAcsOperation { completion in
                call.unmuteOutgoingAudio(completionHandler: completion)
            }
        }
    }

    func stopActive() -> Result<Void, Error> {
        switch CallGuard.require(session?.currentCall()) {
        case let .failure(error): return .failure(error)
        case let .success(call):
            let stream = call.activeOutgoingAudioStream
            return waitForAcsOperation { completion in
                call.stopAudio(stream: stream, completionHandler: completion)
            }
        }
    }
}

private final class AcsCallDelegateProxy: NSObject, CallDelegate {
    private let onStateChange: (CommonCall) -> Void
    private let onMuteChange: (CommonCall) -> Void
    private let onRosterChange: (CommonCall) -> Void

    init(onStateChange: @escaping (CommonCall) -> Void, onMuteChange: @escaping (CommonCall) -> Void,
         onRosterChange: @escaping (CommonCall) -> Void)
    {
        self.onStateChange = onStateChange
        self.onMuteChange = onMuteChange
        self.onRosterChange = onRosterChange
    }

    func call(_ call: Call, didChangeState _: PropertyChangedEventArgs) {
        onStateChange(call)
    }

    func call(_ call: Call, didUpdateOutgoingAudioState _: PropertyChangedEventArgs) {
        onMuteChange(call)
    }

    func call(_ call: Call, didUpdateRemoteParticipant _: ParticipantsUpdatedEventArgs) {
        onRosterChange(call)
    }
}

private final class AcsTeamsCallDelegateProxy: NSObject, TeamsCallDelegate {
    private let onStateChange: (CommonCall) -> Void
    private let onMuteChange: (CommonCall) -> Void
    private let onRosterChange: (CommonCall) -> Void

    init(onStateChange: @escaping (CommonCall) -> Void, onMuteChange: @escaping (CommonCall) -> Void,
         onRosterChange: @escaping (CommonCall) -> Void)
    {
        self.onStateChange = onStateChange
        self.onMuteChange = onMuteChange
        self.onRosterChange = onRosterChange
    }

    func teamsCall(_ call: TeamsCall, didChangeState _: PropertyChangedEventArgs) {
        onStateChange(call)
    }

    func teamsCall(_ call: TeamsCall, didUpdateOutgoingAudioState _: PropertyChangedEventArgs) {
        onMuteChange(call)
    }

    func teamsCall(_ call: TeamsCall, didUpdateRemoteParticipant _: ParticipantsUpdatedEventArgs) {
        onRosterChange(call)
    }
}

private final class AcsParticipantDelegateProxy: NSObject, RemoteParticipantDelegate {
    private let onChanged: (RemoteParticipant) -> Void

    init(onChanged: @escaping (RemoteParticipant) -> Void) {
        self.onChanged = onChanged
    }

    func remoteParticipant(_ participant: RemoteParticipant, didChangeState _: PropertyChangedEventArgs) {
        onChanged(participant)
    }

    func remoteParticipant(_ participant: RemoteParticipant, didChangeMuteState _: PropertyChangedEventArgs) {
        onChanged(participant)
    }

    func remoteParticipant(_ participant: RemoteParticipant, didChangeSpeakingState _: PropertyChangedEventArgs) {
        onChanged(participant)
    }

    func remoteParticipant(_ participant: RemoteParticipant, didChangeDisplayName _: PropertyChangedEventArgs) {
        onChanged(participant)
    }
}

private final class AcsCapabilitiesDelegateProxy: NSObject, CapabilitiesCallFeatureDelegate {
    private let onChanged: () -> Void

    init(onChanged: @escaping () -> Void) {
        self.onChanged = onChanged
    }

    func capabilitiesCallFeature(
        _: CapabilitiesCallFeature,
        didChangeCapabilities _: CapabilitiesChangedEventArgs
    ) {
        onChanged()
    }
}

struct AcsMeetingError: LocalizedError {
    let message: String

    init(_ message: String) {
        self.message = message
    }

    var errorDescription: String? {
        message
    }
}

private func waitForAcsOperation(
    _ start: (@escaping (Error?) -> Void) -> Void
) -> Result<Void, Error> {
    do {
        try CallbackOperation<Void>().wait(timeout: 10) { completion in
            start { completion((), $0) }
        }
        return .success(())
    } catch {
        return .failure(error)
    }
}

struct AcsOutgoingVideo {
    let width: Int
    let height: Int
    let fps: Int
    let maxBitrateBps: Int

    static let hd = AcsOutgoingVideo(width: 1280, height: 720, fps: 15, maxBitrateBps: 3_000_000)
    static let allowedSizes: Set<String> = ["1280x720", "960x540"]
}

private func requireString(_ options: [String: Any], _ key: String) throws -> String {
    guard let value = options[key] as? String, !value.isEmpty else {
        throw NSError(domain: "MentraAcsMeeting", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(key) is required"])
    }
    return value
}

private func parseMediaSource(_ options: [String: Any]) throws -> SourceConfig {
    try SourceConfig.fromBridge(options["videoSource"] as? [String: Any], legacyWhepUrl: options["whepUrl"] as? String)
}

private func parseAcsOutgoingVideo(_ raw: Any?) throws -> AcsOutgoingVideo {
    guard let raw else { return .hd }
    guard let map = raw as? [String: Any] else {
        throw NSError(domain: "MentraAcsMeeting", code: 1, userInfo: [NSLocalizedDescriptionKey: "video must be an object"])
    }
    guard
        let width = (map["width"] as? NSNumber)?.intValue,
        let height = (map["height"] as? NSNumber)?.intValue,
        let fps = (map["fps"] as? NSNumber)?.intValue,
        let bitrate = (map["maxBitrateBps"] as? NSNumber)?.intValue
    else {
        throw NSError(domain: "MentraAcsMeeting", code: 1, userInfo: [NSLocalizedDescriptionKey: "video requires width, height, fps, and maxBitrateBps"])
    }
    guard AcsOutgoingVideo.allowedSizes.contains("\(width)x\(height)"), fps >= 1, fps <= 30, bitrate > 0 else {
        throw NSError(domain: "MentraAcsMeeting", code: 1, userInfo: [NSLocalizedDescriptionKey: "unsupported ACS video \(width)x\(height)@\(fps)"])
    }
    return AcsOutgoingVideo(width: width, height: height, fps: fps, maxBitrateBps: bitrate)
}

/// Both identity modes use the same raw media and lifecycle code. Only agent creation and
/// join options differ; the authenticated Teams display name is supplied by Microsoft.
private func createMeetingAgent(client: CallClient, credential: CommunicationTokenCredential,
                                guestOptions: CallAgentOptions, identityMode: String,
                                completion: @escaping (CommonCallAgent?, Error?) -> Void)
{
    switch identityMode {
    case "guest":
        client.createCallAgent(userCredential: credential, options: guestOptions) { completion($0, $1) }
    case "teams-user":
        client.createTeamsCallAgent(userCredential: credential, options: TeamsCallAgentOptions()) { completion($0, $1) }
    default:
        completion(nil, AcsMeetingError("Unsupported meeting identity mode"))
    }
}

/// What a call reaches: a Teams meeting by its link, or one Teams user, rung in their own Teams.
private enum CallTarget {
    case meeting(String)
    case teamsUser(String)
}

private func joinMeeting(agent: CommonCallAgent, target: CallTarget,
                         guestOptions: JoinCallOptions,
                         completion: @escaping (CommonCall?, Error?) -> Void)
{
    let link: String
    switch target {
    case let .teamsUser(objectId):
        // A 1:1 call needs the caller's own Teams identity; a guest agent can't ring a Teams user.
        guard let teams = agent as? TeamsCallAgent else {
            completion(nil, AcsMeetingError("Calling a Teams user needs a Teams identity"))
            return
        }
        let options = StartTeamsCallOptions()
        options.outgoingVideoOptions = guestOptions.outgoingVideoOptions
        options.outgoingAudioOptions = guestOptions.outgoingAudioOptions
        options.incomingAudioOptions = guestOptions.incomingAudioOptions
        teams.startCall(participant: MicrosoftTeamsUserIdentifier(userId: objectId), options: options) { completion($0, $1) }
        return
    case let .meeting(url):
        link = url
    }
    let locator = TeamsMeetingLinkLocator(meetingLink: link)
    if let teams = agent as? TeamsCallAgent {
        let options = JoinTeamsCallOptions()
        options.outgoingVideoOptions = guestOptions.outgoingVideoOptions
        options.outgoingAudioOptions = guestOptions.outgoingAudioOptions
        options.incomingAudioOptions = guestOptions.incomingAudioOptions
        teams.join(with: locator, joinTeamsCallOptions: options) { completion($0, $1) }
    } else if let guest = agent as? CallAgent {
        guest.join(with: locator, joinCallOptions: guestOptions) { completion($0, $1) }
    } else {
        completion(nil, AcsMeetingError("Unsupported meeting agent"))
    }
}

/// Card or still for the outgoing tile. A missing still falls back to the card, never the last live frame.
func outgoingHoldPixelBuffer(kind: String, imageBase64: String?, width: Int, height: Int) -> CVPixelBuffer? {
    let w = max(16, width)
    let h = max(16, height)
    if kind == "image",
       let imageBase64,
       let data = Data(base64Encoded: imageBase64),
       let source = CGImageSourceCreateWithData(data as CFData, nil),
       let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
       let buffer = nv12PixelBuffer(image: image, width: w, height: h) {
        return buffer
    }
    return takingPhotoCardPixelBuffer(width: w, height: h) ?? takingPhotoPixelBuffer(width: w, height: h)
}

func takingPhotoCardPixelBuffer(width: Int, height: Int) -> CVPixelBuffer? {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    context.setFillColor(red: 18 / 255, green: 18 / 255, blue: 22 / 255, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let font = CTFontCreateWithName("Helvetica" as CFString, CGFloat(max(24, height / 12)), nil)
    let attrs = [
        kCTFontAttributeName: font,
        kCTForegroundColorAttributeName: CGColor(gray: 1, alpha: 1),
    ] as CFDictionary
    guard let attributed = CFAttributedStringCreate(nil, "Taking a photo..." as CFString, attrs) else { return nil }
    let line = CTLineCreateWithAttributedString(attributed)
    var ascent: CGFloat = 0
    let lineWidth = CGFloat(CTLineGetTypographicBounds(line, &ascent, nil, nil))
    context.textPosition = CGPoint(x: (CGFloat(width) - lineWidth) / 2, y: (CGFloat(height) - ascent) / 2)
    CTLineDraw(line, context)
    guard let image = context.makeImage() else { return nil }
    return nv12PixelBuffer(image: image, width: width, height: height)
}

func nv12PixelBuffer(image: CGImage, width: Int, height: Int) -> CVPixelBuffer? {
    var rgba = [UInt8](repeating: 0, count: width * height * 4)
    let drew = rgba.withUnsafeMutableBytes { raw -> Bool in
        guard let base = raw.baseAddress else { return false }
        guard let context = CGContext(
            data: base,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return false }
        context.setFillColor(red: 18 / 255, green: 18 / 255, blue: 22 / 255, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let scale = min(CGFloat(width) / CGFloat(image.width), CGFloat(height) / CGFloat(image.height))
        let drawWidth = CGFloat(image.width) * scale
        let drawHeight = CGFloat(image.height) * scale
        context.interpolationQuality = .high
        context.draw(
            image,
            in: CGRect(
                x: (CGFloat(width) - drawWidth) / 2,
                y: (CGFloat(height) - drawHeight) / 2,
                width: drawWidth,
                height: drawHeight
            )
        )
        return true
    }
    guard drew else { return nil }
    let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
    var buffer: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        width,
        height,
        kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
        attrs,
        &buffer
    )
    guard status == kCVReturnSuccess, let buffer else { return nil }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let yPlane = CVPixelBufferGetBaseAddressOfPlane(buffer, 0),
          let uvPlane = CVPixelBufferGetBaseAddressOfPlane(buffer, 1) else { return nil }
    let yRow = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
    let uvRow = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
    let y = yPlane.assumingMemoryBound(to: UInt8.self)
    let uv = uvPlane.assumingMemoryBound(to: UInt8.self)
    for row in 0..<height {
        for col in 0..<width {
            let pixel = (row * width + col) * 4
            let alpha = Int(rgba[pixel + 3])
            var r = Int(rgba[pixel])
            var g = Int(rgba[pixel + 1])
            var b = Int(rgba[pixel + 2])
            if alpha != 0 && alpha != 255 {
                r = min(255, r * 255 / alpha)
                g = min(255, g * 255 / alpha)
                b = min(255, b * 255 / alpha)
            }
            y[row * yRow + col] = UInt8(clamping: ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16)
            if row % 2 == 0 && col % 2 == 0 {
                let index = (row / 2) * uvRow + col
                uv[index] = UInt8(clamping: ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128)
                uv[index + 1] = UInt8(clamping: ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128)
            }
        }
    }
    return buffer
}

/// Full-frame card sent while the glasses camera is busy with a photo. Dark, not the last live picture.
func takingPhotoPixelBuffer(width: Int, height: Int) -> CVPixelBuffer? {
    let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
    var buffer: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        width,
        height,
        kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
        attrs,
        &buffer
    )
    guard status == kCVReturnSuccess, let buffer else { return nil }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    if let yPlane = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) {
        let rowBytes = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
        let yHeight = CVPixelBufferGetHeightOfPlane(buffer, 0)
        memset(yPlane, 18, rowBytes * yHeight)
        let band = yHeight / 5
        let bandY = (yHeight - band) / 2
        let y = yPlane.assumingMemoryBound(to: UInt8.self)
        for row in bandY..<(bandY + band) {
            memset(y.advanced(by: row * rowBytes), 235, rowBytes)
        }
    }
    if let uvPlane = CVPixelBufferGetBaseAddressOfPlane(buffer, 1) {
        let rowBytes = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
        let uvHeight = CVPixelBufferGetHeightOfPlane(buffer, 1)
        memset(uvPlane, 128, rowBytes * uvHeight)
    }
    return buffer
}
