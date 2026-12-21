import CryptoKit
import Foundation

/// An offer is a normal transport file, since full SDP cannot fit in a message. Its name
/// identifies the receiver generation and the publisher's negotiation within it.
public final class LocalRtcSignaling: @unchecked Sendable {
    public typealias Negotiator = (String, String, @escaping (Result<String, Error>) -> Void) -> Void
    private static let lock = NSLock()
    private static var receivers: [String: LocalRtcSignaling] = [:]
    private static var lan: (local: String, peer: String)?
    private static let limit = 64 * 1024
    private let id = UUID().uuidString.lowercased()
    private let negotiate: Negotiator
    public var url: String { "mentra://webrtc/\(id)" }

    public init(negotiate: @escaping Negotiator) {
        self.negotiate = negotiate
        Self.lock.withLock { Self.receivers[id] = self }
    }

    public func close() { Self.lock.withLock { Self.receivers[id] = nil } }

    static func setLan(_ addresses: (local: String, peer: String)?) {
        lock.withLock { lan = addresses }
    }

    public static var addresses: (local: String, peer: String)? { lock.withLock { lan } }

    static func receive(_ name: String, file: URL, transport: GlassesTransport) -> Bool {
        guard name.hasPrefix("rtc-offer-"), name.hasSuffix(".sdp") else { return false }
        let parts = name.dropFirst(10).dropLast(4)
        let id = String(parts.prefix(36)), nonce = String(parts.suffix(36))
        guard parts == "\(id)-\(nonce)", UUID(uuidString: nonce)?.uuidString.lowercased() == nonce,
              let receiver = lock.withLock({ receivers[id] }), let offer = try? String(contentsOf: file, encoding: .utf8),
              (1...limit).contains(offer.utf8.count) else { return false }
        try? FileManager.default.removeItem(at: file)
        receiver.negotiate(receiver.url, offer) { [weak receiver] result in
            guard let receiver, lock.withLock({ receivers[id] === receiver }),
                  let answer = try? result.get(), (1...limit).contains(answer.utf8.count) else { return }
            let data = Data(answer.utf8)
            let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            do { try data.write(to: temp, options: .atomic) } catch { return }
            let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            let reply = TransportOutgoingFile(path: temp.path, name: "rtc-answer-\(id)-\(nonce).sdp",
                                              size: Int64(data.count), sha256: hash, needsFastLink: true)
            transport.sendFile(Nodes.asg, reply, progress: { _, _ in }) { _ in
                try? FileManager.default.removeItem(at: temp)
            }
        }
        return true
    }
}
