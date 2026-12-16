import Foundation

/// The wire Mentra Live's glasses and phone speak on one BLE link: the wire epoch, the K900
/// length endianness, and the binary v2 handshake with its bounded retries. Every BLE session
/// and every glasses_ready starts a new epoch on legacy framing.
@MainActor
final class MentraLiveWireNegotiation {
    /// Grace before an unanswered v2 handshake is re-armed for retry.
    static let retryGrace: TimeInterval = 5
    /// Handshakes sent automatically per epoch.
    static let maxAttempts = 3

    private let scheduler: MentraLiveScheduler
    /// Bumped on every reset, so a write or timer from an earlier epoch can tell.
    private(set) var generation = 0
    /// Binary wire v2 is up.
    private(set) var binaryActive = false
    /// K900 STRING lengths are little-endian on this link. Legacy big-endian until the glasses
    /// advertise wire_caps.k900_le, a frame shows it, or v2 comes up (v2 implies LE).
    private(set) var k900Le = false
    private var peerProtocolVersion = 0
    private var peerAdvertisesBinary = false
    /// A handshake was sent and waits for its answer or its retry grace.
    private var handshakeQueued = false
    private var attempts = 0
    /// The epoch the last handshake was sent in; only an answer to one sent in the current
    /// epoch brings v2 up.
    private var handshakeSentGeneration = -1
    private var retryTimer: MentraLiveCancellable?

    init(scheduler: MentraLiveScheduler = MentraLiveMainScheduler.shared) {
        self.scheduler = scheduler
    }

    /// A new epoch: nothing negotiated, and timers from the old one stand down.
    func reset() {
        retryTimer?.cancel()
        retryTimer = nil
        peerProtocolVersion = 0
        binaryActive = false
        handshakeQueued = false
        attempts = 0
        generation += 1
        k900Le = false
        peerAdvertisesBinary = false
        handshakeSentGeneration = -1
    }

    /// The glasses advertised wire_caps.k900_le. Returns true when that is news.
    func peerAdvertisedK900Le() -> Bool {
        guard !k900Le else { return false }
        k900Le = true
        return true
    }

    /// The glasses advertised whether they speak binary wire v2 (wire_caps.binary).
    func peerAdvertisedBinary(_ supported: Bool) {
        peerAdvertisesBinary = supported
    }

    /// An incoming K900 frame showed the glasses' length endianness.
    func detectedK900Endianness(isLe: Bool) {
        k900Le = isLe
    }

    /// Whether to send the v2 handshake now: glasses new enough (`isNewVersion`) advertised
    /// binary, no handshake waits for an answer, and v2 is not up yet.
    func shouldSendHandshake(isNewVersion: Bool) -> Bool {
        isNewVersion && peerAdvertisesBinary && !handshakeQueued && peerProtocolVersion < BleWireProtocol.protocolV2
    }

    /// A handshake was queued in this epoch. The handshake and its answer are fire-and-forget
    /// frames, so if either is lost it is re-armed after `retryGrace`, and `onUnanswered` gets
    /// the attempt number and whether another may go (at most `maxAttempts` per epoch).
    func handshakeSent(onUnanswered: @escaping @MainActor (_ attempt: Int, _ mayRetry: Bool) -> Void) {
        handshakeQueued = true
        handshakeSentGeneration = generation
        attempts += 1
        let sentGeneration = generation
        retryTimer?.cancel()
        retryTimer = scheduler.schedule(after: Self.retryGrace) { [weak self] in
            guard let self, sentGeneration == self.generation else { return }
            self.retryTimer = nil
            guard self.handshakeQueued, self.peerProtocolVersion < BleWireProtocol.protocolV2 else { return }
            self.handshakeQueued = false
            onUnanswered(self.attempts, self.attempts < Self.maxAttempts)
        }
    }

    /// Whether a handshake answer from the glasses answers one sent in this epoch, and may
    /// bring v2 up.
    func answersCurrentHandshake() -> Bool {
        handshakeSentGeneration == generation
    }

    /// Binary wire v2 is up, by handshake or because the glasses sent a binary frame.
    func activate() {
        peerProtocolVersion = BleWireProtocol.protocolV2
        binaryActive = true
        handshakeQueued = false
        attempts = 0
        k900Le = true
    }
}
