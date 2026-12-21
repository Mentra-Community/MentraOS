import Foundation
import WebRTC

// Exercise the production receiver in isolation by driving the same callback as an incoming file.
final class LocalRtcSignaling {
    typealias Negotiator = (String, String, @escaping (Result<String, Error>) -> Void) -> Void
    static var addresses: (local: String, peer: String)? { nil }
    static var negotiate: Negotiator?
    let url = "mentra://webrtc/" + UUID().uuidString.lowercased()
    init(negotiate: @escaping Negotiator) { Self.negotiate = negotiate }
    func close() { Self.negotiate = nil }
}

@main enum ReceiverProbe {
    static let source = LocalWhipIngestSource()
    static var factory: RTCPeerConnectionFactory!
    static var sender: RTCPeerConnection!
    static var existingFactory: RTCPeerConnectionFactory!
    static var existingPeer: RTCPeerConnection!
    static var endpoint = ""
    static let address = ProcessInfo.processInfo.environment["WHIP_TEST_ADDRESS"]!
    static let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    static func main() {
        RTCSetMinDebugLogLevel(.warning)
        // Match LiveKit's initialization order: enable the legacy global trial and create
        // a factory/peer before GlassesPeerFactory supplies its own M144 environment.
        RTCInitFieldTrialDictionary([kRTCFieldTrialUseNWPathMonitor: kRTCFieldTrialEnabledValue])
        RTCInitializeSSL()
        existingFactory = RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory(), audioDevice: ReceiveOnlyAudioDevice())
        existingPeer = existingFactory.peerConnection(with: RTCConfiguration(), constraints: constraints, delegate: nil)!
        source.onStateChange = { state, reason in print("SOURCE \(state): \(reason)") }
        source.prepare(config: SourceConfig(url: "", kind: .softap, bindAddress: address)) { result in
            switch result {
            case let .failure(error): finish("prepare: \(error)", 1)
            case let .success(url): endpoint = url; makeOffer()
            }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) { finish("timeout", 2) }
        dispatchMain()
    }

    static func makeOffer() {
        factory = RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory(), audioDevice: ReceiveOnlyAudioDevice())
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        sender = factory.peerConnection(with: config, constraints: constraints, delegate: nil)!
        let sendOnly = RTCRtpTransceiverInit()
        sendOnly.direction = .sendOnly
        sender.addTransceiver(with: factory.videoTrack(with: factory.videoSource(), trackId: "video"), init: sendOnly)
        sender.addTransceiver(with: factory.audioTrack(with: factory.audioSource(with: constraints), trackId: "audio"), init: sendOnly)
        sender.offer(for: constraints) { offer, error in
            guard let offer, error == nil else { finish("offer: \(String(describing: error))", 1); return }
            sender.setLocalDescription(offer) { error in
                guard error == nil else { finish("setLocal: \(String(describing: error))", 1); return }
                postWhenGathered()
            }
        }
    }

    static func postWhenGathered() {
        guard sender.iceGatheringState == .complete else {
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { postWhenGathered() }
            return
        }
        guard sender.localDescription!.sdp.contains(address) else { finish("FAIL sender has no local candidate", 1); return }
        if let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "enableMissingWifiPath") {
            unsafeBitCast(symbol, to: (@convention(c) () -> Void).self)()
            print("PROBE default internet path now omits Wi-Fi")
        } else { finish("FAIL network shim missing", 1); return }
        print("PROBE offer has hotspot candidate: \(sender.localDescription!.sdp.contains(address))")
        postOffer(warmup: true)
    }

    static func postOffer(warmup: Bool) {
        guard let negotiate = LocalRtcSignaling.negotiate else { finish("No receiver", 1); return }
        negotiate(endpoint, sender.localDescription!.sdp) { response in
            let expected = ProcessInfo.processInfo.environment["WHIP_TEST_EXPECT_FAILURE"] == "1"
            let passed: Bool
            switch response {
            case let .success(sdp): passed = !expected && sdp.contains(address)
            case let .failure(error):
                passed = expected && error.localizedDescription.contains("Phone answer has no host ICE candidate")
            }
            if warmup {
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.25) { postOffer(warmup: false) }
                return
            }
            sender.close()
            existingPeer.close()
            source.stop { finish(passed ? "PASS stop complete" : "FAIL negotiation", passed ? 0 : 1) }
        }
    }

    static func finish(_ message: String, _ status: Int32) {
        print(message); fflush(stdout); exit(status)
    }
}
