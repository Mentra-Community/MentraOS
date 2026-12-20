import CryptoKit
import Foundation

/// The file channel under `BluetoothFileLink`.
protocol BluetoothFileChannel: AnyObject {
    func isUp() -> Bool
    /// Queues `bytes` for the channel; false when it is closed or full for now.
    func send(_ bytes: Data) -> Bool
}

/// Mentra Live 2's files over Bluetooth, both ways. A `file` request on the message channel
/// announces each file, {id, name, size, sha256 (hex)}; its bytes follow as raw SDUs on the file
/// channel (PSM 0xC9), with no header, until `size` bytes have arrived. The receiver checks size and
/// sha256, then answers ok, or err `file_size`, `file_sha256`, `file_timeout` (no bytes for
/// `stallMs`) or `busy` (a file is already coming). One file at a time each way. The Swift twin of
/// the Android SDK's `transport/BluetoothFileLink.kt`.
final class BluetoothFileLink: TransportFileLink, @unchecked Sendable {
    static let busy = "busy"
    static let fileSize = "file_size"
    static let fileSha256 = "file_sha256"
    static let fileTimeout = "file_timeout"
    static let stallMs: Int64 = 10000
    static let maxSize: Int64 = 64 * 1024 * 1024
    /// Bytes per channel write, between progress reports.
    private static let slice = 16 * 1024
    /// The slowest Bluetooth rate the answer's wait allows for: 5 KB/s.
    private static let bytesPerMs = 5

    let name = GlassesTransport.bluetooth
    let receiver: Receiver
    private let node: MessageNode
    private let channel: BluetoothFileChannel
    private let sendQueue = DispatchQueue(label: "BluetoothFileLink")

    init(node: MessageNode, clock: MessageClock, channel: BluetoothFileChannel,
         onFile: @escaping (String, String, Data) -> Void)
    {
        self.node = node
        self.channel = channel
        receiver = Receiver(clock: clock, onFile: onFile)
        node.handle(MessageType.file.rawValue) { [receiver] request in
            receiver.begin(from: request.from, body: request.body) { code in
                if let code {
                    request.fail(code, "file \(request.body["name"] as? String ?? ""): \(code)")
                } else {
                    request.ok()
                }
            }
        }
    }

    func isUp() -> Bool {
        channel.isUp()
    }

    func carries(_ file: TransportOutgoingFile) -> Bool {
        !file.needsFastLink && file.whole
    }

    func sendFile(_ to: String, _ file: TransportOutgoingFile,
                  progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
    {
        // One file at a time: the next waits for this one's answer.
        sendQueue.async { [self] in
            guard let bytes = FileManager.default.contents(atPath: file.path) else {
                done("can't read \(file.path)")
                return
            }
            let answered = DispatchSemaphore(value: 0)
            let state = NSLock()
            var error: String?
            var isAnswered = false
            let body: [String: Any] = [
                "id": Int64(Date().timeIntervalSince1970 * 1000), "name": file.name,
                "size": Int64(bytes.count), "sha256": file.sha256,
            ]
            // The answer comes once every byte arrived: allow for a slow link on top of the usual wait.
            let timeoutMs = MessageNode.requestTimeoutMs + Int64(bytes.count / Self.bytesPerMs)
            // The bytes go once the glasses hold the request, so they never get bytes before it.
            let delivered = DispatchSemaphore(value: 0)
            node.request(to, MessageType.file.rawValue, body, timeoutMs: timeoutMs, onDelivered: { delivered.signal() }) { answer in
                state.withLock {
                    if !answer.ok { error = "\(answer.code ?? ""): \(answer.message ?? "")" }
                    isAnswered = true
                }
                answered.signal()
                delivered.signal()
            }
            delivered.wait()
            var sent = 0
            var stalledSince: Date?
            while sent < bytes.count, !state.withLock({ isAnswered }) {
                let end = min(sent + Self.slice, bytes.count)
                if channel.send(bytes.subdata(in: sent ..< end)) {
                    sent = end
                    stalledSince = nil
                    progress(Int64(sent), Int64(bytes.count))
                    continue
                }
                // Full for now, or closed: wait for credits while the channel stays up.
                let since = stalledSince ?? Date()
                stalledSince = since
                if !channel.isUp() || Date().timeIntervalSince(since) * 1000 > Double(Self.stallMs) {
                    state.withLock { if error == nil { error = "the file channel closed" } }
                    done(state.withLock { error })
                    return
                }
                Thread.sleep(forTimeInterval: 0.02)
            }
            answered.wait()
            done(state.withLock { error })
        }
    }

    /// Files the glasses send: each announced by a `file` request, then its bytes.
    final class Receiver: @unchecked Sendable {
        private final class Incoming {
            let from: String
            let name: String
            let size: Int64
            let sha256: String
            let answer: (String?) -> Void
            var bytes = Data()
            var cancelStall: (() -> Void)?

            init(from: String, name: String, size: Int64, sha256: String, answer: @escaping (String?) -> Void) {
                self.from = from
                self.name = name
                self.size = size
                self.sha256 = sha256
                self.answer = answer
            }
        }

        private let clock: MessageClock
        private let onFile: (String, String, Data) -> Void
        private let lock = NSLock()
        private var current: Incoming?

        init(clock: MessageClock, onFile: @escaping (String, String, Data) -> Void) {
            self.clock = clock
            self.onFile = onFile
        }

        /// A `file` request: `answer` hears nil for ok, or the error code.
        func begin(from: String, body: [String: Any], answer: @escaping (String?) -> Void) {
            let size = (body["size"] as? NSNumber)?.int64Value ?? -1
            let incoming = Incoming(from: from, name: body["name"] as? String ?? "", size: size,
                                    sha256: (body["sha256"] as? String ?? "").lowercased(), answer: answer)
            let refuse: String? = lock.withLock {
                if current != nil { return BluetoothFileLink.busy }
                if size < 0 || size > BluetoothFileLink.maxSize { return BluetoothFileLink.fileSize }
                current = incoming
                armStall(incoming)
                return nil
            }
            if let refuse {
                answer(refuse)
                return
            }
            if size == 0 { finish(incoming) }
        }

        /// Bytes from the file channel, wherever its SDUs split the file.
        func add(_ bytes: [UInt8]) {
            let complete: Incoming? = lock.withLock {
                guard let incoming = current else {
                    Bridge.log("LIVE: L2CAP file: \(bytes.count) bytes with no file announced, dropped")
                    return nil
                }
                incoming.bytes.append(contentsOf: bytes)
                if Int64(incoming.bytes.count) < incoming.size {
                    armStall(incoming)
                    return nil
                }
                return incoming
            }
            if let complete { finish(complete) }
        }

        /// The file channel closed: the file coming is lost, and its sender hears so.
        func channelClosed() {
            guard let incoming = lock.withLock({ current.flatMap { end($0) } }) else { return }
            incoming.answer(BluetoothFileLink.fileTimeout)
        }

        private func finish(_ incoming: Incoming) {
            guard let data = lock.withLock({ end(incoming)?.bytes }) else { return }
            let code: String?
            if Int64(data.count) != incoming.size {
                code = BluetoothFileLink.fileSize
            } else if BluetoothFileLink.sha256Hex(data) != incoming.sha256 {
                code = BluetoothFileLink.fileSha256
            } else {
                code = nil
            }
            incoming.answer(code)
            if code == nil { onFile(incoming.from, incoming.name, data) }
        }

        /// Under `lock`: `incoming` stops being current; nil when it already had.
        private func end(_ incoming: Incoming) -> Incoming? {
            guard current === incoming else { return nil }
            current = nil
            incoming.cancelStall?()
            return incoming
        }

        private func armStall(_ incoming: Incoming) {
            incoming.cancelStall?()
            incoming.cancelStall = clock.schedule(BluetoothFileLink.stallMs) { [weak self] in
                guard let self, let stalled = lock.withLock({ self.end(incoming) }) else { return }
                stalled.answer(BluetoothFileLink.fileTimeout)
            }
        }
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
