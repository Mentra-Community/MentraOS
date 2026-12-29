import Foundation

/// A link's way to carry whole messages to the next node. The host implements it.
protocol MessageLink: AnyObject {
    var name: String { get }
    /// How many frames it holds at once, until `MessageNode.linkSent` frees them; a link that
    /// buffers on its own (a socket) takes any number.
    var window: Int { get }
    func isUp() -> Bool
    /// Hands one frame to the link; false when it can't take it now.
    func send(_ frame: String) -> Bool
}

extension MessageLink {
    var window: Int {
        Int.max
    }
}

/// Time, and work later. Tests drive it by hand.
protocol MessageClock {
    func now() -> Int64
    /// Runs `work` after `delayMs`; the returned closure cancels it.
    func schedule(_ delayMs: Int64, _ work: @escaping () -> Void) -> () -> Void
}

/// The error codes a send, a file or a request ends with (besides a node's own).
enum Codes {
    /// It never got there: no route, or nothing acknowledged it within 30 s.
    static let unreachable = "unreachable"
    static let timeout = "timeout"
    static let peerRestarted = "peer_restarted"
    static let unknownType = "unknown_type"
    static let failed = "failed"
    /// A newer message with the same destination and key replaced it while queued.
    static let superseded = "superseded"
    /// Its ttl passed while it was queued.
    static let expired = "expired"
    static let tooLarge = "too_large"
}

/// One node of the glasses messages (design_docs/platform/connectivity/glasses-messages): the Swift
/// port of the Kotlin module's `MessageNode.kt`, with the same cases
/// (test-cases/glasses-messages.json).
///
/// Messages wait in one queue per destination, served by priority and in order within one, by the
/// first route to the destination that is up, a window at a time. A message ends when its
/// destination acknowledges it; one its link lost goes back to the head of its queue for the next
/// route up, and one not acknowledged `giveUpMs` after it was queued fails `unreachable`. Requests
/// get zero or more progress answers, then one final; a request's timeout starts once it is
/// acknowledged, and each progress restarts it. Messages to another node pass on unchanged. A node
/// that comes back with a new session restarted: the requests waiting on its old one are rejected.
final class MessageNode: @unchecked Sendable {
    static let requestTimeoutMs: Int64 = 10000
    static let giveUpMs: Int64 = 30000

    /// What a message's sender may set; the rest comes from the type.
    struct Options {
        var pri: Int?
        var key: String?
        var ttl: Int64?
        /// The transport's own to set: this link takes the message ahead of the route while it is up.
        var link: String?
    }

    /// How a send ended: acknowledged over `link`, or failed with `code`.
    struct Result {
        let link: String?
        let code: String?
        let reason: String?
        var acked: Bool {
            code == nil
        }
    }

    /// How a request ended: `body` from its ok, or the error's `code` and `message`.
    struct Answer {
        let body: [String: Any]?
        let code: String?
        let message: String?
        var ok: Bool {
            code == nil
        }
    }

    /// An event from another node, and the link it came on.
    struct Event {
        let from: String
        let type: String
        let body: [String: Any]
        let link: String
    }

    /// A request from another node, with what it takes to answer it: hold it while the work goes
    /// on, on any thread. Its answers go back with its priority; after its final, nothing more does.
    final class Request: @unchecked Sendable {
        let from: String
        let type: String
        let body: [String: Any]
        fileprivate let rses: Int64
        /// The request's envelope id, which the legacy edge puts in its id field.
        let id: Int64
        fileprivate let pri: Int
        private weak var node: MessageNode?
        private let lock = NSLock()
        private var answered = false

        fileprivate init(from: String, type: String, body: [String: Any], rses: Int64, id: Int64, pri: Int, node: MessageNode) {
            self.from = from
            self.type = type
            self.body = body
            self.rses = rses
            self.id = id
            self.pri = pri
            self.node = node
        }

        func progress(_ body: [String: Any]) {
            if !lock.withLock({ answered }) { answer(Envelope.Kind.progress, body) }
        }

        func ok(_ body: [String: Any] = [:]) {
            if claim() { answer(Envelope.Kind.ok, body) }
        }

        func fail(_ code: String, _ message: String) {
            if claim() { answer(Envelope.Kind.error, ["code": code, "message": message]) }
        }

        /// An err whose body says more than its code.
        func fail(body: [String: Any]) {
            if claim() { answer(Envelope.Kind.error, body) }
        }

        private func claim() -> Bool {
            lock.withLock {
                if answered { return false }
                answered = true
                return true
            }
        }

        private func answer(_ kind: String, _ body: [String: Any]) {
            guard let node else { return }
            node.post(Envelope(to: from, from: node.selfNode, ses: node.ses, kind: kind, id: id, rses: rses, pri: pri, body: body),
                      options: nil) { _ in }
        }
    }

    private final class Entry {
        var message: Envelope
        let expiresAt: Int64?
        let done: ((Result) -> Void)?
        let forwarded: Bool
        /// The link it is on until acknowledged; nil while queued.
        var link: MessageLink?
        var cancelGiveUp: (() -> Void)?

        init(message: Envelope, expiresAt: Int64?, done: ((Result) -> Void)?, forwarded: Bool) {
            self.message = message
            self.expiresAt = expiresAt
            self.done = done
            self.forwarded = forwarded
        }
    }

    private final class Outstanding {
        let to: String
        let type: String
        let timeoutMs: Int64
        let onProgress: ([String: Any]) -> Void
        let done: (Answer) -> Void
        var cancelTimeout: (() -> Void)?
        /// The session of `to` that acknowledged it; a later one still answers it.
        var heardBy: Int64?

        init(to: String, type: String, timeoutMs: Int64, onProgress: @escaping ([String: Any]) -> Void, done: @escaping (Answer) -> Void) {
            self.to = to
            self.type = type
            self.timeoutMs = timeoutMs
            self.onProgress = onProgress
            self.done = done
        }
    }

    let selfNode: String
    /// This node's session: random, new each time its process starts.
    let ses: Int64
    private let clock: MessageClock
    private let giveUpMs: Int64
    private let lock = NSRecursiveLock()
    private var routes: [String: [MessageLink]] = [:]
    private var queueOrder: [String] = []
    private var queues: [String: [[Entry]]] = [:]
    /// Own messages not yet acknowledged, queued or on a link, by seq.
    private var pending: [Int64: Entry] = [:]
    private var load: [ObjectIdentifier: Int] = [:]
    private var nextSeq: Int64 = 0
    private var nextId: Int64 = 0
    private var requests: [Int64: Outstanding] = [:]
    private var sessions: [String: Int64] = [:]
    /// Each node's sessions before its current one: their late messages are dropped.
    private var retired: [String: [Int64]] = [:]
    private var repeats: [String: RepeatFilter] = [:]
    /// Per sender, the session of the last message forwarded from it.
    private var forwardedSessions: [String: Int64] = [:]
    private var eventListeners: [UUID: (Event) -> Void] = [:]
    private var sessionListeners: [UUID: (String) -> Void] = [:]
    private var handlers: [String: (Request) -> Void] = [:]
    private var pumping = false
    private var pumpAgain = false

    init(self node: String, clock: MessageClock, ses: Int64 = Int64(UInt32.random(in: 0 ... UInt32.max)),
         giveUpMs: Int64 = MessageNode.giveUpMs)
    {
        selfNode = node
        self.clock = clock
        self.ses = ses
        self.giveUpMs = giveUpMs
    }

    /// The links that reach `to`, first choice first.
    func setRoutes(_ to: String, _ links: [MessageLink]) {
        lock.withLock { routes[to] = links }
        pump()
    }

    /// Whether a route to `to` is up now.
    func reachable(_ to: String) -> Bool {
        lock.withLock { routes[to] ?? [] }.contains { $0.isUp() }
    }

    /// Hears other nodes' events until the returned closure is called.
    @discardableResult
    func addEventListener(_ listener: @escaping (Event) -> Void) -> () -> Void {
        let key = UUID()
        lock.withLock { eventListeners[key] = listener }
        return { [weak self] in self?.lock.withLock { self?.eventListeners[key] = nil } }
    }

    /// Told of each message for this node that nothing took: a request with no handler, an event
    /// with no listener, an answer for no pending request. By default it prints `unhandledLine`,
    /// which the lab's runs look for; a host sets its own log.
    var onUnhandled: (_ type: String, _ from: String, _ id: Int64) -> Void {
        get { lock.withLock { unhandled } }
        set { lock.withLock { unhandled = newValue } }
    }

    private var unhandled: (String, String, Int64) -> Void = { type, from, id in
        print(MessageNode.unhandledLine(type, from, id))
    }

    /// The line a message nothing took is logged as: the gate's runs fail on any.
    static func unhandledLine(_ type: String, _ from: String, _ id: Int64) -> String {
        "glasses message unhandled: \(type) from \(from) id \(id)"
    }

    /// `node`'s current session: the `ses` of its last message here; nil before one.
    func session(_ node: String) -> Int64? {
        lock.withLock { sessions[node] }
    }

    /// Hears a node that restarted, by name, until the returned closure is called.
    @discardableResult
    func addSessionListener(_ listener: @escaping (String) -> Void) -> () -> Void {
        let key = UUID()
        lock.withLock { sessionListeners[key] = listener }
        return { [weak self] in self?.lock.withLock { self?.sessionListeners[key] = nil } }
    }

    /// Answers requests of `type`; without a handler they fail `unknown_type`. Nil removes it.
    func handle(_ type: String, _ handler: ((Request) -> Void)?) {
        lock.withLock { handlers[type] = handler }
    }

    /// Sends event `type` to `to`; `done` hears once whether it was acknowledged.
    func send(_ to: String, _ type: String, _ body: [String: Any], options: Options = Options(), done: @escaping (Result) -> Void) {
        post(Envelope(to: to, from: selfNode, ses: ses, kind: Envelope.Kind.event, type: type, body: body), options: options, done: done)
    }

    /// Requests `type` of `to`; `done` hears once its ok or its error: `unreachable` when it never
    /// arrived, `timeout` when no answer came `timeoutMs` after it arrived or after its last progress.
    func request(_ to: String, _ type: String, _ body: [String: Any], options: Options = Options(),
                 timeoutMs: Int64 = MessageNode.requestTimeoutMs, onProgress: @escaping ([String: Any]) -> Void = { _ in },
                 done: @escaping (Answer) -> Void)
    {
        let (id, entry): (Int64, Outstanding) = lock.withLock {
            nextId += 1
            let entry = Outstanding(to: to, type: type, timeoutMs: timeoutMs, onProgress: onProgress, done: done)
            requests[nextId] = entry
            return (nextId, entry)
        }
        let message = Envelope(to: to, from: selfNode, ses: ses, kind: Envelope.Kind.request, type: type, id: id, body: body)
        post(message, options: options) { [weak self] result in
            if result.acked {
                self?.armTimeout(id, entry)
            } else {
                self?.finish(id, Answer(body: nil, code: result.code, message: result.reason))
            }
        }
    }

    /// A link sent `count` frames it took: its window has room again.
    func linkSent(_ link: MessageLink, _ count: Int) {
        lock.withLock { load[ObjectIdentifier(link)] = max(0, (load[ObjectIdentifier(link)] ?? 0) - count) }
        pump()
    }

    /// A link came up or went down; links call it on each edge. What a lost link held goes back to
    /// the head of its queue, and what waits goes on the routes up now.
    func linkChanged() {
        lock.withLock {
            let lost = pending.values.filter { $0.link.map { !$0.isUp() } ?? false }
            for entry in lost.sorted(by: { $0.message.seq! > $1.message.seq! }) {
                if let link = entry.link { load[ObjectIdentifier(link)] = 0 }
                entry.link = nil
                insert(entry, atHead: true)
            }
            for links in routes.values {
                for link in links where !link.isUp() {
                    load[ObjectIdentifier(link)] = 0
                }
            }
        }
        pump()
    }

    /// The text of a frame `link` carried: false when it isn't an envelope.
    @discardableResult
    func receive(_ text: String, on link: MessageLink) -> Bool {
        guard let message = try? Envelope.parse(text) else { return false }
        receive(message, on: link)
        return true
    }

    func receive(_ message: Envelope, on link: MessageLink) {
        if message.to != selfNode { return forward(message) }
        if message.kind == Envelope.Kind.ack {
            if message.rses == ses, let seq = message.ack { acked(seq, link, by: message.ses) }
            return
        }
        guard Envelope.Kind.known.contains(message.kind), let seq = message.seq else { return }
        // Acknowledge every copy, so a sender whose ack was lost stops; deliver once.
        _ = link.send(message.ack(ses: ses).encode())
        let seen: (first: Bool, restarted: Bool)? = lock.withLock {
            var gone = retired[message.from] ?? []
            if gone.contains(message.ses) { return nil } // a late copy from before the node restarted
            let before = sessions.updateValue(message.ses, forKey: message.from)
            let restarted = before != nil && before != message.ses
            if restarted, let before {
                gone.append(before)
                if gone.count > 8 { gone.removeFirst() }
                retired[message.from] = gone
            }
            var filter = repeats[message.from] ?? RepeatFilter()
            let first = filter.firstTime(message.ses, seq)
            repeats[message.from] = filter
            return (first, restarted)
        }
        guard let seen else { return }
        if seen.restarted { peerRestarted(message.from, now: message.ses) }
        if seen.first { deliver(message, link) }
    }

    /// Forgets the other nodes: what waits fails `unreachable` with `reason`. For when the glasses
    /// the links reach are others, or none.
    func reset(_ reason: String) {
        let (lost, answers): ([Entry], [Int64]) = lock.withLock {
            let lost = Array(pending.values)
            pending.removeAll()
            queues.removeAll()
            queueOrder.removeAll()
            load.removeAll()
            sessions.removeAll()
            retired.removeAll()
            repeats.removeAll()
            forwardedSessions.removeAll()
            return (lost, Array(requests.keys))
        }
        for entry in lost.sorted(by: { $0.message.seq! < $1.message.seq! }) {
            entry.cancelGiveUp?()
            entry.done?(Result(link: nil, code: Codes.unreachable, reason: reason))
        }
        answers.forEach { finish($0, Answer(body: nil, code: Codes.unreachable, message: reason)) }
    }

    /// Puts `message` in its queue, with this node's next sequence number.
    fileprivate func post(_ message: Envelope, options: Options?, done: ((Result) -> Void)?) {
        let typed = message.kind == Envelope.Kind.event || message.kind == Envelope.Kind.request
        let pri = options?.pri ?? (typed ? Priorities.of(selfNode, message.type) : message.pri)
        var replaced: [Entry] = []
        var direct: MessageLink?
        let entry: Entry? = lock.withLock {
            nextSeq += 1
            var numbered = message
            numbered.seq = nextSeq
            numbered.pri = pri
            numbered.key = options?.key
            numbered.ttl = options?.ttl
            if numbered.encode().utf8.count > Envelope.maxBytes { return nil }
            let entry = Entry(message: numbered, expiresAt: options?.ttl.map { clock.now() + $0 }, done: done, forwarded: false)
            if let key = numbered.key {
                replaced = removeQueued { !$0.forwarded && $0.message.to == numbered.to && $0.message.key == key }
            }
            if let name = options?.link {
                direct = (routes[numbered.to] ?? []).first { $0.name == name && hasRoom($0) }
            }
            enqueue(entry, on: direct)
            return entry
        }
        guard let entry else {
            done?(Result(link: nil, code: Codes.tooLarge, reason: "\(message.type ?? message.kind) is over \(Envelope.maxBytes) bytes"))
            return
        }
        replaced.forEach { $0.done?(Result(link: nil, code: Codes.superseded, reason: "replaced by a newer \($0.message.key ?? "")")) }
        if let direct, !direct.send(entry.message.encode()) { refused(entry, direct) }
        pump()
    }

    /// A sender's messages reach this node in order, so a new session from it means the old one is
    /// gone: its messages still queued here are dropped, so none goes out after the new session's
    /// and reads as a restart.
    private func forward(_ message: Envelope) {
        let queued: Bool = lock.withLock {
            guard routes[message.to] != nil else { return false }
            let before = forwardedSessions.updateValue(message.ses, forKey: message.from)
            if let before, before != message.ses {
                _ = removeQueued { $0.forwarded && $0.message.from == message.from && $0.message.ses != message.ses }
            }
            enqueue(Entry(message: message, expiresAt: nil, done: nil, forwarded: true))
            return true
        }
        if queued { pump() }
    }

    /// Under the lock: `entry` waits for its route, or is on `link` at once.
    private func enqueue(_ entry: Entry, on link: MessageLink? = nil) {
        if let link {
            entry.link = link
            load[ObjectIdentifier(link)] = (load[ObjectIdentifier(link)] ?? 0) + 1
        } else {
            insert(entry, atHead: false)
        }
        if !entry.forwarded { pending[entry.message.seq!] = entry }
        entry.cancelGiveUp = clock.schedule(giveUpMs) { [weak self, weak entry] in
            if let entry { self?.giveUp(entry) }
        }
    }

    /// Under the lock.
    private func insert(_ entry: Entry, atHead: Bool) {
        let to = entry.message.to
        if queues[to] == nil {
            queues[to] = [[], [], []]
            queueOrder.append(to)
        }
        if atHead {
            queues[to]![entry.message.pri].insert(entry, at: 0)
        } else {
            queues[to]![entry.message.pri].append(entry)
        }
    }

    /// Under the lock.
    private func removeFromQueue(_ entry: Entry) {
        queues[entry.message.to]?[entry.message.pri].removeAll { $0 === entry }
    }

    /// Under the lock: removes the queued entries `matches` picks.
    private func removeQueued(_ matches: (Entry) -> Bool) -> [Entry] {
        var removed: [Entry] = []
        for to in queueOrder {
            for level in 0 ..< 3 {
                queues[to]![level].removeAll { entry in
                    guard matches(entry) else { return false }
                    removed.append(entry)
                    return true
                }
            }
        }
        for entry in removed {
            entry.cancelGiveUp?()
            if !entry.forwarded { pending[entry.message.seq!] = nil }
        }
        return removed
    }

    private func giveUp(_ entry: Entry) {
        let report: Bool = lock.withLock {
            if entry.forwarded {
                removeFromQueue(entry)
                return false
            }
            guard pending[entry.message.seq!] === entry else { return false }
            pending[entry.message.seq!] = nil
            if entry.link == nil { removeFromQueue(entry) }
            return true
        }
        if report { entry.done?(Result(link: nil, code: Codes.unreachable, reason: "not acknowledged in \(giveUpMs / 1000) s")) }
    }

    private func acked(_ seq: Int64, _ link: MessageLink, by: Int64) {
        let entry: Entry? = lock.withLock {
            guard let entry = pending.removeValue(forKey: seq) else { return nil }
            if entry.link == nil { removeFromQueue(entry) }
            if !entry.forwarded, entry.message.kind == Envelope.Kind.request, let id = entry.message.id {
                requests[id]?.heardBy = by
            }
            return entry
        }
        guard let entry else { return }
        entry.cancelGiveUp?()
        entry.done?(Result(link: link.name, code: nil, reason: nil))
    }

    /// Hands queued messages to the links, one at a time: several threads may call it, and only
    /// one sends while the others' calls make it go round again.
    private func pump() {
        let start: Bool = lock.withLock {
            if pumping {
                pumpAgain = true
                return false
            }
            pumping = true
            return true
        }
        guard start else { return }
        var refused = Set<String>() // links that refused a frame this round
        while true {
            var expired: [Entry] = []
            var stop = false
            let next: (Entry, MessageLink)? = lock.withLock {
                let next = nextFrame(refused, &expired)
                if next == nil, expired.isEmpty {
                    if pumpAgain {
                        pumpAgain = false
                        refused.removeAll()
                    } else {
                        pumping = false
                        stop = true
                    }
                }
                return next
            }
            expired.forEach { $0.done?(Result(link: nil, code: Codes.expired, reason: "its ttl passed while queued")) }
            if stop { return }
            guard let (entry, link) = next else { continue }
            if !link.send(entry.message.encode()) {
                self.refused(entry, link)
                refused.insert(link.name)
            } else if entry.forwarded {
                entry.cancelGiveUp?()
            }
        }
    }

    /// `link` didn't take `entry`: it goes back to the head of its queue.
    private func refused(_ entry: Entry, _ link: MessageLink) {
        lock.withLock {
            load[ObjectIdentifier(link)] = max(0, (load[ObjectIdentifier(link)] ?? 1) - 1)
            if entry.forwarded || pending[entry.message.seq!] === entry {
                entry.link = nil
                insert(entry, atHead: true)
            }
        }
    }

    /// Under the lock: whether `link` is up with room in its window.
    private func hasRoom(_ link: MessageLink) -> Bool {
        link.isUp() && (load[ObjectIdentifier(link)] ?? 0) < link.window
    }

    /// Under the lock: the next frame and the link to take it, or nil. Collects `expired`.
    private func nextFrame(_ refused: Set<String>, _ expired: inout [Entry]) -> (Entry, MessageLink)? {
        for to in queueOrder {
            guard let link = (routes[to] ?? []).first(where: { $0.isUp() }) else { continue }
            if refused.contains(link.name) || !hasRoom(link) { continue }
            for level in 0 ..< 3 {
                while !queues[to]![level].isEmpty {
                    let entry = queues[to]![level].removeFirst()
                    if let expiresAt = entry.expiresAt, clock.now() >= expiresAt {
                        entry.cancelGiveUp?()
                        if !entry.forwarded, pending.removeValue(forKey: entry.message.seq!) != nil { expired.append(entry) }
                        continue
                    }
                    if !entry.forwarded { entry.link = link }
                    load[ObjectIdentifier(link)] = (load[ObjectIdentifier(link)] ?? 0) + 1
                    return (entry, link)
                }
            }
        }
        return nil
    }

    private func deliver(_ message: Envelope, _ link: MessageLink) {
        let body = message.body ?? [:]
        switch message.kind {
        case Envelope.Kind.event:
            let listeners = lock.withLock { Array(eventListeners.values) }
            let event = Event(from: message.from, type: message.type!, body: body, link: link.name)
            if listeners.isEmpty { onUnhandled(message.type!, message.from, message.seq ?? 0) }
            listeners.forEach { $0(event) }
        case Envelope.Kind.request:
            let request = Request(from: message.from, type: message.type!, body: body, rses: message.ses, id: message.id!,
                                  pri: message.pri, node: self)
            guard let handler = lock.withLock({ handlers[message.type!] }) else {
                onUnhandled(message.type!, message.from, message.id!)
                request.fail(body: ["code": Codes.unknownType, "type": message.type!])
                return
            }
            handler(request)
        default:
            guard message.rses == ses, let id = message.id else { return } // an answer to this node before it restarted
            switch message.kind {
            case Envelope.Kind.progress:
                guard let entry = lock.withLock({ requests[id] }) else { return onUnhandled(message.kind, message.from, id) }
                entry.onProgress(body)
                armTimeout(id, entry)
            case Envelope.Kind.ok:
                if !finish(id, Answer(body: body, code: nil, message: nil)) { onUnhandled(message.kind, message.from, id) }
            default:
                let answer = Answer(body: body, code: body["code"] as? String ?? Codes.failed, message: body["message"] as? String)
                if !finish(id, answer) { onUnhandled(message.kind, message.from, id) }
            }
        }
    }

    private func armTimeout(_ id: Int64, _ entry: Outstanding) {
        lock.withLock {
            guard requests[id] === entry else { return }
            entry.cancelTimeout?()
            entry.cancelTimeout = clock.schedule(entry.timeoutMs) { [weak self] in
                self?.finish(id, Answer(body: nil, code: Codes.timeout, message: "\(entry.type) got no answer in \(entry.timeoutMs) ms"))
            }
        }
    }

    /// Ends request `id` with `answer`; false when no such request waits.
    @discardableResult
    private func finish(_ id: Int64, _ answer: Answer) -> Bool {
        guard let entry = lock.withLock({ requests.removeValue(forKey: id) }) else { return false }
        entry.cancelTimeout?()
        entry.done(answer)
        return true
    }

    /// `node` came back with session `now`: what waited on an older one is lost there. A request
    /// `now` already acknowledged stays, since acks don't tell a node's session here: the new
    /// session's first message can be its answer.
    private func peerRestarted(_ node: String, now: Int64) {
        // What waited fails before the listeners hear of the restart, so what they ask the new session survives.
        let lost = lock.withLock { requests.filter { $0.value.to == node && $0.value.heardBy != now }.map(\.key) }
        lost.forEach { finish($0, Answer(body: nil, code: Codes.peerRestarted, message: "\(node) restarted")) }
        let listeners = lock.withLock { Array(sessionListeners.values) }
        listeners.forEach { $0(node) }
    }
}
