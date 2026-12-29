import Foundation

/// One message between the phone, the BES and the ASG client
/// (design_docs/platform/connectivity/glasses-messages): the same JSON object on every link and
/// hop, at most `maxBytes` encoded. Anything bigger is a file. The Swift port of the Kotlin module's
/// `Envelope.kt`.
struct Envelope {
    /// The message channel's largest message.
    static let maxBytes = 2032

    enum Kind {
        static let request = "req"
        static let progress = "prog"
        static let ok = "ok"
        static let error = "err"
        static let event = "evt"
        static let ack = "ack"
        static let known: Set<String> = [request, progress, ok, error, event, ack]
    }

    /// Why a text isn't an envelope: the names the shared vectors use.
    struct Invalid: Error {
        let reason: String
    }

    /// The destination node: `Nodes.phone`, `.asg` or `.bes`.
    let to: String
    let from: String
    /// The sender's session: random, new each time its process starts.
    let ses: Int64
    /// One of `Kind`; a kind this version doesn't know still decodes, and is dropped.
    let kind: String
    /// The sender's message number in `ses`, from 1; nil on an acknowledgement.
    var seq: Int64?
    /// What a request or an event is.
    var type: String?
    /// The requester's request id, copied into every answer.
    var id: Int64?
    /// The session of the message answered or acknowledged.
    var rses: Int64?
    /// The sequence number acknowledged.
    var ack: Int64?
    /// 0 control, 1 interactive, 2 bulk: the order queues serve in.
    var pri = 1
    /// A queued message with the same destination and key is replaced by a newer one.
    var key: String?
    /// Milliseconds after queuing past which a still-queued message is dropped.
    var ttl: Int64?
    var body: [String: Any]?

    /// The acknowledgement of this message, from its destination in session `nodeSes`.
    func ack(ses nodeSes: Int64) -> Envelope {
        Envelope(to: from, from: to, ses: nodeSes, kind: Kind.ack, rses: ses, ack: seq, pri: 0)
    }

    func encode() -> String {
        var json: [String: Any] = ["to": to, "from": from, "ses": ses, "kind": kind, "pri": pri]
        if let seq { json["seq"] = seq }
        if let id { json["id"] = id }
        if let rses { json["rses"] = rses }
        if let ack { json["ack"] = ack }
        if let key { json["key"] = key }
        if let ttl { json["ttl"] = ttl }
        if let type { json["type"] = type }
        if let body { json["body"] = body }
        guard let data = try? JSONSerialization.data(withJSONObject: json) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    /// The envelope in `text`, or nil when it isn't one.
    static func decode(_ text: String) -> Envelope? {
        try? parse(text)
    }

    /// The envelope in `text`; throws `Invalid` naming why it isn't one.
    static func parse(_ text: String) throws -> Envelope {
        guard let json = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else {
            throw Invalid(reason: "not an object")
        }
        return try parse(json)
    }

    static func parse(_ json: [String: Any]) throws -> Envelope {
        let to = try node(json, "to")
        let from = try node(json, "from")
        guard let ses = number(json, "ses") else { throw Invalid(reason: "missing ses") }
        guard let kind = json["kind"] as? String else { throw Invalid(reason: "missing kind") }
        let seq = number(json, "seq")
        let id = number(json, "id")
        let rses = number(json, "rses")
        let ack = number(json, "ack")
        let type = json["type"] as? String
        switch kind {
        case Kind.ack:
            if rses == nil { throw Invalid(reason: "missing rses") }
            if (ack ?? 0) < 1 { throw Invalid(reason: "missing ack") }
        case Kind.request, Kind.event, Kind.progress, Kind.ok, Kind.error:
            if (seq ?? 0) < 1 { throw Invalid(reason: "missing seq") }
            if kind != Kind.event, id == nil { throw Invalid(reason: "missing id") }
            if kind == Kind.request || kind == Kind.event, type == nil { throw Invalid(reason: "missing type") }
            if kind != Kind.request, kind != Kind.event, rses == nil { throw Invalid(reason: "missing rses") }
        default:
            break
        }
        // Always on the wire: a message without it is refused, as every node does.
        guard let pri = (json["pri"] as? NSNumber)?.intValue, (0 ... 2).contains(pri) else { throw Invalid(reason: "bad pri") }
        return Envelope(to: to, from: from, ses: ses, kind: kind, seq: seq, type: type, id: id, rses: rses, ack: ack, pri: pri,
                        key: json["key"] as? String, ttl: number(json, "ttl"), body: json["body"] as? [String: Any])
    }

    private static func node(_ json: [String: Any], _ field: String) throws -> String {
        guard json[field] != nil else { throw Invalid(reason: "missing \(field)") }
        guard let name = json[field] as? String, Nodes.all.contains(name) else { throw Invalid(reason: "bad \(field)") }
        return name
    }

    private static func number(_ json: [String: Any], _ field: String) -> Int64? {
        (json[field] as? NSNumber)?.int64Value
    }
}

/// The nodes of the glasses messages.
enum Nodes {
    static let phone = "phone"
    static let asg = "asg"
    static let bes = "bes"
    static let all: Set<String> = [phone, asg, bes]
}

/// Each type's default priority, by the node that sends it (generated from the vectors' `priorities`).
enum Priorities {
    static let table: [String: [String: Int]] = MessagePriorities.byNode.mapValues { types in
        Dictionary(uniqueKeysWithValues: types.map { ($0.key.rawValue, $0.value) })
    }

    /// `type`'s priority when `node` sends it: 1 (interactive) for a type the table doesn't list.
    static func of(_ node: String, _ type: String?) -> Int {
        type.flatMap { table[node]?[$0] } ?? 1
    }
}

/// Repeats of one node's messages: one resent on another link after its first copy landed arrives
/// twice. Remembers the last `window` sequence numbers of the node's current session.
struct RepeatFilter {
    private let window: Int
    private var session: Int64?
    private var seen = Set<Int64>()
    private var order: [Int64] = []

    init(window: Int = 512) {
        self.window = window
    }

    /// True the first time `seq` of `session` arrives. A new session forgets the last one.
    mutating func firstTime(_ session: Int64, _ seq: Int64) -> Bool {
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
