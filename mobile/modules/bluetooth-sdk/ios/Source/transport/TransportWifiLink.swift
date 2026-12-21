import Foundation

/// One socket to the glasses.
protocol TransportWifiSocket: AnyObject {
    /// False when the socket can't take it: it is closing or gone.
    func send(_ text: String) -> Bool
    /// Ends it here, telling the glasses nothing.
    func cancel()
}

/// Opens sockets over the glasses Wi-Fi link.
protocol TransportWifiSockets: AnyObject {
    /// Opens `url`. `opened` hears once: the socket, or nil when it didn't open. Once open,
    /// `onMessage` hears its text frames, `onData` its binary frames and `onClosed` its end, once.
    func open(_ url: String, onMessage: @escaping (String) -> Void, onData: @escaping (Data) -> Void,
              onClosed: @escaping (String) -> Void, opened: @escaping (TransportWifiSocket?) -> Void)
}

/// Posts files over the glasses Wi-Fi link.
protocol TransportWifiFiles: AnyObject {
    /// Posts `file` to `path` on the glasses' camera server with `headers`, holding the link
    /// meanwhile. `done` hears once: nil when the glasses answered 2xx, or why it failed.
    func post(_ path: String, _ file: TransportOutgoingFile, headers: [String: String],
              progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
}

/// The transport's Wi-Fi link, the Swift port of the Android SDK's `transport/TransportWifiLink.kt`:
/// one WebSocket to the glasses' camera server (`ws://<gateway>:8089/transport`) while the glasses
/// Wi-Fi link is up and the glasses serve the transport over it. It rides the link without holding
/// it: whoever brought the link up decides when it goes down, and the socket goes with it. A socket
/// that closes while the link stays up is opened again, backing off from `retryMs` to `retryMaxMs`.
/// Each socket has a name, in its URL: when one ends, the phone names it to the glasses in a
/// `wifi_link_lost` message.
///
/// It carries files too, while the socket is up: to the glasses, one POST of the whole file, or of
/// the range sent, to the camera server (`/transport/file`), holding the glasses Wi-Fi link for its
/// duration so it isn't taken down under it; from the glasses, the socket's binary frames, a file's
/// header and then its bytes, which go to the transport's `incomingFiles`. It never brings the link
/// up itself.
///
/// Every edge is reported to the transport, which then tries its waiting sends again.
final class TransportWifiLink: MessageLink, TransportFileLink, @unchecked Sendable {
    static let port = 8089
    static let path = "/transport"
    static let filePath = "/transport/file"
    static let retryMs: Int64 = 5000
    static let retryMaxMs: Int64 = 60000

    /// The phone's one Wi-Fi link, for `GlassesTransport.shared`.
    static let shared = TransportWifiLink(transport: .shared, clock: GlassesTransport.realClock())

    let name = GlassesTransport.wifi

    private let transport: GlassesTransport
    private let clock: MessageClock
    private let lock = NSLock()
    private var sockets: TransportWifiSockets?
    private var files: TransportWifiFiles?
    private var gateway: String?
    private var socket: (id: String, socket: TransportWifiSocket)?
    private var opening = false
    private var nextRetryMs = TransportWifiLink.retryMs
    private var cancelRetry: (() -> Void)?
    /// Bumped on every change of gateway, so a late open or close of an older socket is ignored.
    private var generation = 0

    init(transport: GlassesTransport, clock: MessageClock) {
        self.transport = transport
        self.clock = clock
    }

    func isUp() -> Bool {
        locked { socket != nil }
    }

    func send(_ frame: String) -> Bool {
        locked { socket }?.socket.send(frame) ?? false
    }

    func carries(_: TransportOutgoingFile) -> Bool {
        true
    }

    func sendFile(_ to: String, _ file: TransportOutgoingFile,
                  progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
    {
        guard let from = locked({ files }) else { return done("the glasses Wi-Fi service isn't running") }
        guard isUp() else { return done("the Wi-Fi link went down") }
        let headers = [
            "X-Transport-Endpoint": to, "X-File-Name": file.name, "X-File-Sha256": file.sha256,
            "X-File-Offset": String(file.offset),
        ]
        from.post(Self.filePath, file, headers: headers, progress: progress, done: done)
    }

    /// Where file posts go: the glasses Wi-Fi service, once it exists.
    func attachFiles(_ files: TransportWifiFiles) {
        locked { self.files = files }
    }

    /// Where sockets come from: the glasses Wi-Fi service's network, once it exists.
    func attach(_ sockets: TransportWifiSockets) {
        locked { self.sockets = sockets }
        refresh()
    }

    /// The glasses Wi-Fi link went up at `gateway`, or down (nil).
    func linkChanged(_ gateway: String?) {
        let dropped: (id: String, socket: TransportWifiSocket)? = locked {
            guard gateway != self.gateway else { return nil }
            self.gateway = gateway
            generation += 1
            nextRetryMs = Self.retryMs
            cancelRetry?()
            cancelRetry = nil
            opening = false
            defer { socket = nil }
            return socket
        }
        if let dropped {
            dropped.socket.cancel()
            tellGlasses(dropped.id)
            transport.incomingFiles.linkClosed(name)
            transport.linkChanged()
        }
        refresh()
    }

    /// The glasses hear that socket `id` ended as a message, over Bluetooth once Wi-Fi is gone: a close
    /// sent on the socket after the phone left their network never arrives, and they'd wait on it.
    private func tellGlasses(_ id: String) {
        transport.send(Nodes.asg, MessageType.wifiLinkLost.rawValue, ["socket": id]) { _ in }
    }

    /// Opens the socket if it can.
    private func refresh() {
        let id = UUID().uuidString
        let start: (String, Int, TransportWifiSockets)? = locked {
            guard let from = sockets, let at = gateway, socket == nil, !opening, cancelRetry == nil else {
                return nil
            }
            opening = true
            return ("ws://\(at):\(Self.port)\(Self.path)?socket=\(id)", generation, from)
        }
        guard let (url, mine, from) = start else { return }
        from.open(
            url,
            onMessage: { [weak self] text in
                guard let self, self.locked({ self.generation == mine }) else { return }
                _ = self.transport.receive(text, on: self)
            },
            onData: { [weak self] data in
                guard let self, self.locked({ self.generation == mine }) else { return }
                self.transport.incomingFiles.add(self.name, [UInt8](data))
            },
            onClosed: { [weak self] reason in self?.closed(mine, reason) },
            opened: { [weak self] socket in self?.opened(mine, socket.map { (id, $0) }) }
        )
    }

    private func opened(_ mine: Int, _ opened: (id: String, socket: TransportWifiSocket)?) {
        let kept: Bool = locked {
            guard generation == mine else { return false }
            opening = false
            guard opened != nil else {
                retryLater()
                return false
            }
            socket = opened
            nextRetryMs = Self.retryMs
            return true
        }
        if kept {
            NSLog("TransportWifiLink: the transport's Wi-Fi socket is open")
            transport.linkChanged()
        } else if let opened {
            opened.socket.cancel()
            tellGlasses(opened.id)
        }
    }

    private func closed(_ mine: Int, _ reason: String) {
        let ended: String? = locked {
            guard generation == mine, let id = socket?.id else { return nil }
            socket = nil
            retryLater()
            return id
        }
        guard let ended else { return }
        NSLog("TransportWifiLink: the transport's Wi-Fi socket closed: \(reason)")
        tellGlasses(ended)
        transport.incomingFiles.linkClosed(name)
        transport.linkChanged()
    }

    /// Under `lock`: try again later, for as long as the link stays up.
    private func retryLater() {
        let delay = nextRetryMs
        nextRetryMs = min(nextRetryMs * 2, Self.retryMaxMs)
        let mine = generation
        cancelRetry = clock.schedule(delay) { [weak self] in
            guard let self else { return }
            let current: Bool = self.locked {
                guard self.generation == mine else { return false }
                self.cancelRetry = nil
                return true
            }
            if current { self.refresh() }
        }
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }
}

/// `TransportWifiSockets` over the glasses Wi-Fi service's network.
final class GlassesWifiSockets: TransportWifiSockets {
    private static let openTimeoutMs = 5000
    private let network: GlassesWifiNetwork

    init(network: GlassesWifiNetwork) {
        self.network = network
    }

    private final class Socket: TransportWifiSocket {
        let id: String
        let network: GlassesWifiNetwork

        init(id: String, network: GlassesWifiNetwork) {
            self.id = id
            self.network = network
        }

        func send(_ text: String) -> Bool {
            network.socketSend(id, text)
        }

        func cancel() {
            network.cancelSocket(id)
        }
    }

    func open(_ url: String, onMessage: @escaping (String) -> Void, onData: @escaping (Data) -> Void,
              onClosed: @escaping (String) -> Void, opened: @escaping (TransportWifiSocket?) -> Void)
    {
        let id = "transport-\(UUID().uuidString)"
        network.openSocket(socketId: id, url: url, timeoutMs: Self.openTimeoutMs, onMessage: onMessage, onData: onData,
                           onClosed: onClosed) {
            [network] result in
            switch result {
            case .success: opened(Socket(id: id, network: network))
            case .failure: opened(nil)
            }
        }
    }
}

/// `TransportWifiFiles` over the glasses Wi-Fi service: a hold for the post, if the link is up.
final class GlassesWifiFiles: TransportWifiFiles {
    private weak var wifi: GlassesWifi?

    init(wifi: GlassesWifi) {
        self.wifi = wifi
    }

    func post(_ path: String, _ file: TransportOutgoingFile, headers: [String: String],
              progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
    {
        Task { @MainActor [weak wifi] in
            guard let wifi else { return done("the glasses Wi-Fi service isn't running") }
            let hold: GlassesWifiHold?
            do {
                hold = try await wifi.holdIfUp(consumer: "transport \(file.name)")
            } catch {
                return done(glassesWifiMessage(error))
            }
            guard let hold else { return done("the Wi-Fi link went down") }
            let url = "http://\(hold.binding.gateway):\(TransportWifiLink.port)\(path)"
            wifi.network.upload(
                requestId: "transport-\(UUID().uuidString)", url: url, source: file.path, headers: headers,
                readTimeoutMs: 60000, range: file.whole ? nil : (file.offset, file.count), onProgress: progress
            ) { result in
                Task { @MainActor in
                    await hold.release()
                    switch result {
                    case let .success(answer) where (200 ... 299).contains(answer.statusCode):
                        done(nil)
                    case let .success(answer):
                        done("the glasses answered \(answer.statusCode): \(answer.body)")
                    case let .failure(error):
                        done(error.message)
                    }
                }
            }
        }
    }
}
