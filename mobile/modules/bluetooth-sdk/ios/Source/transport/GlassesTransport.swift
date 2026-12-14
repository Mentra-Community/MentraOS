import Foundation

/// The glasses transport's wire format, the same on every link and on both ends: one JSON object
/// per frame, which a link carries whole. A message is `{type:"transport", v, endpoint, session,
/// seq, message}`; its acknowledgement `{type:"transport_ack", v, endpoint, session, seq}`.
///
/// Version 1. It changes only with a new version both sides announce in `version_info`.
struct TransportFrame {
    static let version = 1
    static let messageType = "transport"
    static let ackType = "transport_ack"

    let ack: Bool
    let endpoint: String
    let session: String
    let seq: Int64
    /// The message itself; nil for an acknowledgement.
    let message: [String: Any]?

    static func message(_ endpoint: String, session: String, seq: Int64, message: [String: Any]) -> TransportFrame {
        TransportFrame(ack: false, endpoint: endpoint, session: session, seq: seq, message: message)
    }

    /// Whether `type` is one of the transport's own frames.
    static func isFrameType(_ type: String?) -> Bool {
        type == messageType || type == ackType
    }

    func ackFrame() -> TransportFrame {
        TransportFrame(ack: true, endpoint: endpoint, session: session, seq: seq, message: nil)
    }

    func encode() -> String {
        var json: [String: Any] = [
            "type": ack ? Self.ackType : Self.messageType,
            "v": Self.version,
            "endpoint": endpoint,
            "session": session,
            "seq": seq,
        ]
        if !ack, let message { json["message"] = message }
        guard let data = try? JSONSerialization.data(withJSONObject: json) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    /// The frame in `text`, or nil when it isn't one this version reads.
    static func decode(_ text: String) -> TransportFrame? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return nil }
        return decode(object)
    }

    static func decode(_ json: [String: Any]) -> TransportFrame? {
        // A later version only adds fields, which this one ignores: it reads any v from 1 up.
        guard let v = (json["v"] as? NSNumber)?.intValue, v >= version,
              let session = json["session"] as? String,
              let endpoint = json["endpoint"] as? String, GlassesTransport.endpoints.contains(endpoint),
              let seqNumber = json["seq"] as? NSNumber, seqNumber.int64Value >= 1
        else { return nil }
        let seq = seqNumber.int64Value
        switch json["type"] as? String {
        case ackType:
            return TransportFrame(ack: true, endpoint: endpoint, session: session, seq: seq, message: nil)
        case messageType:
            guard let message = json["message"] as? [String: Any], message["type"] is String else { return nil }
            return TransportFrame(ack: false, endpoint: endpoint, session: session, seq: seq, message: message)
        default:
            return nil
        }
    }
}

/// Repeats of a peer's messages: one retried on the other link after its first try landed arrives
/// twice. Remembers the last `window` sequence numbers of the peer's current session.
struct RepeatFilter {
    private let window: Int
    private var session: String?
    private var seen = Set<Int64>()
    private var order: [Int64] = []

    init(window: Int = 512) {
        self.window = window
    }

    /// True the first time `seq` of `session` arrives. A new session forgets the last one.
    mutating func firstTime(_ session: String, _ seq: Int64) -> Bool {
        if session != self.session {
            self.session = session
            seen.removeAll()
            order.removeAll()
        }
        guard seen.insert(seq).inserted else { return false }
        order.append(seq)
        if order.count > window { seen.remove(order.removeFirst()) }
        return true
    }
}

/// A link's way to carry whole frames.
protocol TransportMessageLink: AnyObject {
    var name: String { get }
    func isUp() -> Bool
    /// Hands one frame to the link; false when it can't take it now.
    func send(_ frame: String) -> Bool
}

/// Time, and work later. Tests drive it by hand.
protocol TransportClock {
    func now() -> Int64
    /// Runs `work` after `delayMs`; the returned closure cancels it.
    func schedule(_ delayMs: Int64, _ work: @escaping () -> Void) -> () -> Void
}

/// The phone's end of the glasses transport (design_docs/platform/connectivity/glasses-transport),
/// the Swift port of the Android SDK's `transport/GlassesTransport.kt`: the same shape, and the
/// same cases (test-cases/glasses-transport.json).
///
/// Messages go over the first link of the endpoint that is up (Bluetooth, then Wi-Fi). Each
/// carries a sequence number in this side's session. A send ends when the glasses acknowledge it;
/// one nobody acknowledged is tried again after `ackMs` on whichever link is up then, until
/// `giveUpMs`. The glasses' messages are acknowledged on the link they came on, every copy, and
/// delivered once. An endpoint is reachable only while the connected glasses serve the transport.
final class GlassesTransport: @unchecked Sendable {
    static let asg = "asg"
    static let besUpdater = "bes-updater"
    static let endpoints: Set<String> = [asg, besUpdater]
    static let bluetooth = "bluetooth"
    static let wifi = "wifi"

    /// How a send ended: acknowledged over `link`, or failed for `reason`.
    struct Result {
        let acked: Bool
        let link: String?
        let reason: String?
    }

    private final class Pending {
        let frame: TransportFrame
        let deadline: Int64
        let done: (Result) -> Void
        var cancelRetry: (() -> Void)?

        init(frame: TransportFrame, deadline: Int64, done: @escaping (Result) -> Void) {
            self.frame = frame
            self.deadline = deadline
            self.done = done
        }
    }

    private let clock: TransportClock
    private let ackMs: Int64
    private let giveUpMs: Int64
    private let session: String
    private let lock = NSLock()
    private var links: [String: [TransportMessageLink]] = [:]
    private var nextSeq: Int64 = 0
    private var pending: [Int64: Pending] = [:]
    private var peer: String?
    private var repeats: [String: RepeatFilter] = [:]
    private var listener: ((String, [String: Any], String) -> Void)?

    /// Whether the connected glasses serve the transport now; set by the device that connects them.
    var served: () -> Bool = { false }

    init(clock: TransportClock, ackMs: Int64 = 3000, giveUpMs: Int64 = 30000,
         session: String = String(UInt64.random(in: 0 ... UInt64.max), radix: 16))
    {
        self.clock = clock
        self.ackMs = ackMs
        self.giveUpMs = giveUpMs
        self.session = session
    }

    /// The links that reach `endpoint`, first choice first.
    func setLinks(_ endpoint: String, _ routes: [TransportMessageLink]) {
        lock.withLock { links[endpoint] = routes }
    }

    /// Hears each of the glasses' messages once: its endpoint, the message, and its link.
    func setListener(_ listener: ((String, [String: Any], String) -> Void)?) {
        lock.withLock { self.listener = listener }
    }

    private func linksOf(_ endpoint: String) -> [TransportMessageLink] {
        lock.withLock { links[endpoint] ?? [] }
    }

    /// The links up now to `endpoint`, for status.
    func routes(_ endpoint: String) -> [String] {
        guard served() else { return [] }
        return linksOf(endpoint).filter { $0.isUp() }.map(\.name)
    }

    /// Sends `message` to `endpoint`; `done` hears once whether the glasses acknowledged it.
    func send(_ endpoint: String, _ message: [String: Any], done: @escaping (Result) -> Void) {
        guard served() else {
            done(Result(acked: false, link: nil, reason: "the glasses don't serve the transport"))
            return
        }
        let entry: Pending = lock.withLock {
            nextSeq += 1
            let entry = Pending(
                frame: .message(endpoint, session: session, seq: nextSeq, message: message),
                deadline: clock.now() + giveUpMs,
                done: done
            )
            pending[nextSeq] = entry
            return entry
        }
        attempt(entry)
    }

    private func attempt(_ entry: Pending) {
        enum Next { case gone, gaveUp, send }
        let next: Next = lock.withLock {
            guard pending[entry.frame.seq] === entry else { return .gone } // acknowledged meanwhile
            if clock.now() >= entry.deadline {
                pending[entry.frame.seq] = nil
                return .gaveUp
            }
            // Waits for the acknowledgement, or for a link to come up, then tries again.
            entry.cancelRetry = clock.schedule(ackMs) { [weak self] in self?.attempt(entry) }
            return .send
        }
        switch next {
        case .gone:
            return
        case .gaveUp:
            Bridge.log("GlassesTransport: no acknowledgement for \(entry.frame.message?["type"] ?? "?") (seq \(entry.frame.seq))")
            entry.done(Result(acked: false, link: nil, reason: "no acknowledgement"))
        case .send:
            // Outside the lock: a link may call back into the transport.
            let encoded = entry.frame.encode()
            _ = linksOf(entry.frame.endpoint).first { $0.isUp() && $0.send(encoded) }
        }
    }

    /// The glasses the links reach: their id when a link comes up to them, nil when the device is
    /// disposed (forgotten, disconnected on purpose). A message never reaches other glasses than the
    /// ones it was sent to: what waits fails when the device is disposed or other glasses come up,
    /// as on a line that connects pair after pair.
    func peer(_ id: String?) {
        let failed: [Pending] = lock.withLock {
            let changed = id == nil || (peer != nil && peer != id)
            peer = id
            guard changed else { return [] }
            let all = Array(pending.values)
            all.forEach { $0.cancelRetry?() }
            pending.removeAll()
            return all
        }
        failed.sorted { $0.frame.seq < $1.frame.seq }
            .forEach { $0.done(Result(acked: false, link: nil, reason: "the glasses changed")) }
    }

    /// A link came up: what waits goes now rather than at its next retry. Links call it on each edge.
    func linkChanged() {
        let waiting: [Pending] = lock.withLock {
            let all = Array(pending.values)
            for entry in all {
                entry.cancelRetry?()
                entry.cancelRetry = nil
            }
            return all
        }
        waiting.sorted { $0.frame.seq < $1.frame.seq }.forEach(attempt)
    }

    /// The text of a frame `link` carried: the glasses' message, acknowledged there and delivered
    /// once, or their acknowledgement of ours. False when it isn't a transport frame.
    @discardableResult
    func receive(_ text: String, on link: TransportMessageLink) -> Bool {
        guard let frame = TransportFrame.decode(text) else { return false }
        receive(frame, on: link)
        return true
    }

    func receive(_ frame: TransportFrame, on link: TransportMessageLink) {
        if frame.ack {
            guard frame.session == session else { return } // ours from before a restart
            guard let entry = lock.withLock({ pending.removeValue(forKey: frame.seq) }) else { return }
            entry.cancelRetry?()
            entry.done(Result(acked: true, link: link.name, reason: nil))
            return
        }
        // Acknowledge every copy, so a sender retrying one whose ack was lost stops; deliver once.
        _ = link.send(frame.ackFrame().encode())
        let (first, listener): (Bool, ((String, [String: Any], String) -> Void)?) = lock.withLock {
            var filter = repeats[frame.endpoint] ?? RepeatFilter()
            let first = filter.firstTime(frame.session, frame.seq)
            repeats[frame.endpoint] = filter
            return (first, self.listener)
        }
        guard first, let message = frame.message else { return }
        listener?(frame.endpoint, message, link.name)
    }

    /// The transport version the connected glasses' ASG client last reported, readable on any
    /// thread: the transport asks whether the glasses serve it off the main actor.
    static var reportedVersion: Int {
        get { versionLock.withLock { version } }
        set { versionLock.withLock { version = newValue } }
    }

    private static let versionLock = NSLock()
    private nonisolated(unsafe) static var version = 0

    /// Whether the glasses serve the transport: Mentra Live 2 while connected, and the glasses that
    /// reported a transport version, until they report another or are forgotten. Bluetooth dropping
    /// leaves the second: their Wi-Fi link and its socket outlive it.
    static func glassesServe(liveTwoConnected: Bool, transportVersion: Any?) -> Bool {
        liveTwoConnected || ((transportVersion as? NSNumber)?.intValue ?? 0) >= 1
    }

    /// The process's one transport to the connected glasses.
    static let shared = GlassesTransport(clock: realClock())

    /// Real time, with the work on one background queue.
    static func realClock() -> TransportClock {
        RealClock()
    }

    private struct RealClock: TransportClock {
        let queue = DispatchQueue(label: "GlassesTransport")

        func now() -> Int64 {
            Int64(Date().timeIntervalSince1970 * 1000)
        }

        func schedule(_ delayMs: Int64, _ work: @escaping () -> Void) -> () -> Void {
            let item = DispatchWorkItem(block: work)
            queue.asyncAfter(deadline: .now() + .milliseconds(Int(delayMs)), execute: item)
            return { item.cancel() }
        }
    }
}
