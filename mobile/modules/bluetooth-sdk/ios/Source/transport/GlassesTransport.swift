import Foundation

/// A file the phone sends to the glasses, or the range of it from `offset`, `length` bytes long:
/// `size` and `sha256` are the whole file's.
struct TransportOutgoingFile {
    let path: String
    let name: String
    let size: Int64
    let sha256: String
    /// Too big for Bluetooth, such as a system image: only Wi-Fi carries it.
    var needsFastLink = false
    var offset: Int64 = 0
    var length: Int64? = nil

    /// The bytes it carries: the whole file, or its range.
    var count: Int64 { length ?? size - offset }

    /// The whole file, not a range of it: the links that check a file's sha256 carry only these.
    var whole: Bool { offset == 0 && count == size }
}

/// A link's way to carry whole files.
protocol TransportFileLink: AnyObject, Sendable {
    var name: String { get }
    func isUp() -> Bool
    /// Whether it can carry `file` at all, up or not.
    func carries(_ file: TransportOutgoingFile) -> Bool
    /// Sends the whole file, off the caller's thread. `done` hears once: nil when the receiver has
    /// it all, or why it failed. `progress` hears bytes sent of the total.
    func sendFile(_ to: String, _ file: TransportOutgoingFile,
                  progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
}

/// The phone's end of the glasses messages (design_docs/platform/connectivity/glasses-messages):
/// the phone's `MessageNode` on the phone's links, plus whole files and whether the glasses are
/// reachable. The Swift port of the Android SDK's `transport/GlassesTransport.kt`, with the same
/// cases (test-cases/glasses-transport.json).
///
/// The transport owns each route, by type of send: messages take `messageRoute`, files
/// `fileRoute`, the first link up in the list. Devices only say which links reach a node; no
/// feature picks a link. Files go whole over the first link to their node that is up and carries
/// them, waiting up to `fileWaitMs` for one. A link that failed a file is passed over until a link
/// changes. Files from the glasses arrive in `incomingFiles`, whichever link carried their bytes.
final class GlassesTransport: @unchecked Sendable {
    static let bluetooth = "bluetooth"
    static let wifi = "wifi"
    static let besUpdate = "bes-update"
    /// Messages' route by priority: Bluetooth, then Wi-Fi while Bluetooth is down.
    static let messageRoute = [bluetooth, wifi]
    /// Files' route by priority, both directions: Wi-Fi, then Bluetooth while Wi-Fi is down.
    static let fileRoute = [wifi, bluetooth]

    /// A link's place in `route`; one not in it (the BES update channel) comes last.
    private static func routeIndex(_ route: [String], _ name: String) -> Int {
        route.firstIndex(of: name) ?? route.count
    }

    private final class FileSend: @unchecked Sendable {
        let to: String
        let file: TransportOutgoingFile
        let links: [TransportFileLink]
        let deadline: Int64
        let progress: @Sendable (Int64, Int64) -> Void
        let done: (MessageNode.Result) -> Void
        /// Links that failed it, with the `edges` count then: passed over until a link changes.
        var failed: [ObjectIdentifier: Int64] = [:]
        var lastError: String?
        var sending = false
        var cancelWait: (() -> Void)?

        init(to: String, file: TransportOutgoingFile, links: [TransportFileLink], deadline: Int64,
             progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping (MessageNode.Result) -> Void)
        {
            self.to = to
            self.file = file
            self.links = links
            self.deadline = deadline
            self.progress = progress
            self.done = done
        }
    }

    /// The phone's node: messages and requests to the glasses' nodes.
    let messages: MessageNode
    /// Files from the glasses: one receiver for every link's file bytes.
    let incomingFiles: IncomingFiles
    let clock: MessageClock
    private let fileWaitMs: Int64
    private let fileLookMs: Int64
    private let lock = NSLock()
    private var links: [String: [MessageLink]] = [:]
    private var fileLinks: [String: [TransportFileLink]] = [:]
    private var files: [FileSend] = []
    /// Counts link changes, so a link that failed a file is tried again once anything changed.
    private var edges: Int64 = 0
    private var peer: String?
    private var reachabilityListener: (() -> Void)?

    /// Whether the device's own link carries messages to the ASG client of glasses that don't speak
    /// the glasses messages (Mentra Live): set by the device that connects them.
    var ownLinkReady: () -> Bool = { false }

    /// The name prefix of gallery media from the glasses: `gallery/<their gallery name>`.
    static let galleryFiles = "gallery/"

    private static func isAppFile(_ name: String) -> Bool {
        name.hasPrefix(galleryFiles) || name.hasPrefix("recording/")
    }

    /// An incoming file as `appFiles` hears it: `path` is set once it arrived whole and checked.
    struct AppFile {
        let name: String
        let received: Int64
        let size: Int64
        let path: String?
        let sha256: String?
    }

    /// Gallery media and finished recordings go to the app on disk. The app receives their
    /// progress, then the whole file, which is then the listener's. Without a listener they're refused.
    var appFiles: ((AppFile) -> Void)? {
        get { lock.withLock { appFileListener } }
        set { lock.withLock { appFileListener = newValue } }
    }

    /// Every other file from the glasses, whole and checked, as bytes: the connected device's.
    var deviceFiles: (String, Data) -> Void {
        get { lock.withLock { deviceFileListener } }
        set { lock.withLock { deviceFileListener = newValue } }
    }

    private var appFileListener: ((AppFile) -> Void)?
    private var deviceFileListener: (String, Data) -> Void = { _, _ in }

    init(clock: MessageClock, fileWaitMs: Int64 = 180_000, fileLookMs: Int64 = 3000, ses: Int64? = nil) {
        self.clock = clock
        self.fileWaitMs = fileWaitMs
        self.fileLookMs = fileLookMs
        messages = ses.map { MessageNode(self: Nodes.phone, clock: clock, ses: $0) } ?? MessageNode(self: Nodes.phone, clock: clock)
        messages.onUnhandled = { type, from, id in Bridge.log(MessageNode.unhandledLine(type, from, id)) }
        let node = messages
        incomingFiles = IncomingFiles(clock: clock) { link, id, code in
            var body: [String: Any] = ["id": id]
            if let code { body["code"] = code }
            // On the link that carried the file: the glasses wait for it before the next one.
            node.send(Nodes.asg, MessageType.fileResult.rawValue, body, options: MessageNode.Options(link: link)) { _ in }
        }
        incomingFiles.onProgress = { [weak self] name, received, size in
            guard Self.isAppFile(name) else { return }
            self?.appFiles?(AppFile(name: name, received: received, size: size, path: nil, sha256: nil))
        }
        incomingFiles.onFile = { [weak self] name, file, sha256 in
            guard let self else { return false }
            if name.hasPrefix("rtc-offer-") {
                return LocalRtcSignaling.receive(name, file: file, transport: self)
            }
            if Self.isAppFile(name) {
                guard let listener = appFiles else { return false }
                let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value ?? 0
                listener(AppFile(name: name, received: size, size: size, path: file.path, sha256: sha256))
                return true
            }
            guard let data = try? Data(contentsOf: file) else { return false }
            try? FileManager.default.removeItem(at: file)
            deviceFiles(name, data)
            return true
        }
    }

    /// Whether a message reaches the glasses' ASG client now: over a route of the glasses messages,
    /// or over the device's own link. The glasses count as connected while it holds, and every
    /// feature asks it rather than a link's state.
    func reachable() -> Bool {
        messages.reachable(Nodes.asg) || ownLinkReady()
    }

    /// Hears every link change, after which `reachable()` may read otherwise.
    func setReachabilityListener(_ listener: (() -> Void)?) {
        lock.withLock { reachabilityListener = listener }
    }

    /// The links that carry messages to `to`; they are tried in `messageRoute`'s order.
    func setLinks(_ to: String, _ links: [MessageLink]) {
        let routes = Self.ordered(links, Self.messageRoute) { $0.name }
        lock.withLock { self.links[to] = routes }
        messages.setRoutes(to, routes)
    }

    /// The links that carry files to `to`; they are tried in `fileRoute`'s order.
    func setFileLinks(_ to: String, _ links: [TransportFileLink]) {
        let routes = Self.ordered(links, Self.fileRoute) { $0.name }
        lock.withLock { fileLinks[to] = routes }
    }

    /// `links` in `route`'s order, keeping the given order among equals.
    private static func ordered<L>(_ links: [L], _ route: [String], _ name: (L) -> String) -> [L] {
        links.enumerated()
            .sorted { (routeIndex(route, name($0.element)), $0.offset) < (routeIndex(route, name($1.element)), $1.offset) }
            .map(\.element)
    }

    /// The links up now to `to`, for status.
    func routes(_ to: String) -> [String] {
        lock.withLock { links[to] ?? [] }.filter { $0.isUp() }.map(\.name)
    }

    /// The file links up now to `to`, for status.
    func fileRoutes(_ to: String) -> [String] {
        lock.withLock { fileLinks[to] ?? [] }.filter { $0.isUp() }.map(\.name)
    }

    /// Sends event `type` to `to`; `done` hears once whether it was acknowledged.
    func send(_ to: String, _ type: String, _ body: [String: Any], options: MessageNode.Options = MessageNode.Options(),
              done: @escaping (MessageNode.Result) -> Void)
    {
        messages.send(to, type, body, options: options, done: done)
    }

    /// The text of a frame `link` carried: false when it isn't an envelope.
    @discardableResult
    func receive(_ text: String, on link: MessageLink) -> Bool {
        messages.receive(text, on: link)
    }

    func receive(_ message: Envelope, on link: MessageLink) {
        messages.receive(message, on: link)
    }

    /// Sends `file` to `to`; `done` hears once whether the glasses have it all, and over which link.
    /// It waits up to `fileWaitMs` for a link that is up and carries it.
    func sendFile(_ to: String, _ file: TransportOutgoingFile,
                  progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping (MessageNode.Result) -> Void)
    {
        let carrying = lock.withLock { fileLinks[to] ?? [] }.filter { $0.carries(file) }
        guard !carrying.isEmpty else {
            done(MessageNode.Result(link: nil, code: Codes.unreachable, reason: "no link carries \(file.name)"))
            return
        }
        let entry = FileSend(to: to, file: file, links: carrying, deadline: clock.now() + fileWaitMs, progress: progress, done: done)
        lock.withLock { files.append(entry) }
        tryFile(entry)
    }

    /// Starts `entry` on a link if one can take it, or waits for one until its deadline.
    private func tryFile(_ entry: FileSend) {
        enum Next { case gone, gaveUp, wait, send(TransportFileLink) }
        let next: Next = lock.withLock {
            guard files.contains(where: { $0 === entry }), !entry.sending else { return .gone }
            entry.cancelWait?()
            entry.cancelWait = nil
            if let ready = entry.links.first(where: { $0.isUp() && entry.failed[ObjectIdentifier($0)] != edges }) {
                entry.sending = true
                return .send(ready)
            }
            if clock.now() >= entry.deadline {
                files.removeAll { $0 === entry }
                return .gaveUp
            }
            // Waits for a link to change, looking again now and then in case one came up without
            // saying so.
            entry.cancelWait = clock.schedule(min(fileLookMs, entry.deadline - clock.now())) { [weak self] in
                self?.tryFile(entry)
            }
            return .wait
        }
        switch next {
        case .gone, .wait:
            return
        case .gaveUp:
            let waited = entry.links.map(\.name).joined(separator: " or ")
            let last = entry.lastError.map { " (last: \($0))" } ?? ""
            entry.done(MessageNode.Result(link: nil, code: Codes.unreachable,
                                          reason: "\(entry.file.name) waited \(fileWaitMs) ms for \(waited)\(last)"))
        case let .send(link):
            link.sendFile(entry.to, entry.file, progress: entry.progress) { [weak self] error in
                guard let self else { return }
                let finished: Bool? = self.lock.withLock {
                    guard self.files.contains(where: { $0 === entry }) else { return nil } // the glasses changed
                    entry.sending = false
                    if let error {
                        entry.failed[ObjectIdentifier(link)] = self.edges
                        entry.lastError = error
                        return false
                    }
                    self.files.removeAll { $0 === entry }
                    return true
                }
                switch finished {
                case nil:
                    return
                case true?:
                    entry.done(MessageNode.Result(link: link.name, code: nil, reason: nil))
                case false?:
                    Bridge.log("GlassesTransport: \(entry.file.name) over \(link.name) failed: \(error ?? "")")
                    self.tryFile(entry)
                }
            }
        }
    }

    /// The glasses the links reach: their id when a link comes up to them, nil when the device is
    /// disposed (forgotten, disconnected on purpose). A message never reaches other glasses than the
    /// ones it was sent to: what waits fails when the device is disposed or other glasses come up,
    /// as on a line that connects pair after pair.
    func peer(_ id: String?) {
        let waitingFiles: [FileSend]? = lock.withLock {
            let changed = id == nil || (peer != nil && peer != id)
            peer = id
            guard changed else { return nil }
            let waiting = files
            waiting.forEach { $0.cancelWait?() }
            files.removeAll()
            return waiting
        }
        guard let waitingFiles else { return }
        messages.reset("the glasses changed")
        waitingFiles.forEach { $0.done(MessageNode.Result(link: nil, code: Codes.unreachable, reason: "the glasses changed")) }
    }

    /// A link came up or went down; links call it on each edge.
    func linkChanged() {
        let waitingFiles: [FileSend] = lock.withLock {
            edges += 1
            return files.filter { !$0.sending }
        }
        messages.linkChanged()
        waitingFiles.forEach(tryFile)
        lock.withLock { reachabilityListener }?()
    }

    /// The transport version the connected glasses' ASG client last reported, readable on any
    /// thread: the transport asks whether the glasses serve it off the main actor.
    static var reportedVersion: Int {
        get { versionLock.withLock { version } }
        set { versionLock.withLock { version = newValue } }
    }

    private static let versionLock = NSLock()
    private nonisolated(unsafe) static var version = 0

    /// The process's one transport to the connected glasses.
    static let shared = GlassesTransport(clock: realClock())

    /// Real time, with the work on one background queue.
    static func realClock() -> MessageClock {
        RealClock()
    }

    private struct RealClock: MessageClock {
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
