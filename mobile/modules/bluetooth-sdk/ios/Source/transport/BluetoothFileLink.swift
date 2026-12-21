import Foundation

/// The file channel under `BluetoothFileLink`.
protocol BluetoothFileChannel: AnyObject {
    func isUp() -> Bool
    /// Queues `bytes` for the channel; false when it is closed or full for now.
    func send(_ bytes: Data) -> Bool
}

/// Mentra Live 2's files to the glasses over Bluetooth: `FileRecords` on the file channel (L2CAP,
/// PSM 0xC9), which keeps a file's header before its bytes. The glasses check size and sha256 and
/// answer with a `file_result` message. One file at a time. Files from the glasses on the same
/// channel go to the transport's `IncomingFiles`. The Swift twin of the Android SDK's
/// `transport/BluetoothFileLink.kt`.
final class BluetoothFileLink: TransportFileLink, @unchecked Sendable {
    /// Bytes per channel write, between progress reports.
    private static let slice = 16 * 1024
    private static let baseTimeoutMs = 15000
    /// The slowest Bluetooth rate the answer's wait allows for: 5 KB/s.
    private static let bytesPerMs = 5

    let name = GlassesTransport.bluetooth
    private let channel: BluetoothFileChannel
    private let sendQueue = DispatchQueue(label: "BluetoothFileLink")
    private let answered = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    /// The file being sent, and its answer once it came.
    private var sending: String?
    private var code: String?

    init(node: MessageNode, channel: BluetoothFileChannel) {
        self.channel = channel
        _ = node.addEventListener { [weak self] event in
            guard event.type == MessageType.fileResult.rawValue else { return }
            self?.answer(event.body)
        }
    }

    func isUp() -> Bool {
        channel.isUp()
    }

    func carries(_ file: TransportOutgoingFile) -> Bool {
        !file.needsFastLink && file.whole
    }

    func sendFile(_: String, _ file: TransportOutgoingFile,
                  progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
    {
        // The next file waits for this one's answer: the glasses take one at a time.
        sendQueue.async { [self] in done(send(file, progress)) }
    }

    /// Nil once the glasses have the whole file, or why it failed.
    private func send(_ file: TransportOutgoingFile, _ progress: (Int64, Int64) -> Void) -> String? {
        guard let bytes = FileManager.default.contents(atPath: file.path) else { return "can't read \(file.path)" }
        let id = UUID().uuidString
        let deadline = DispatchTime.now() + .milliseconds(Self.baseTimeoutMs + bytes.count / Self.bytesPerMs)
        lock.withLock {
            sending = id
            code = nil
        }
        guard write(FileRecords.header(id: id, name: file.name, size: Int64(bytes.count), sha256: file.sha256)) else {
            return stopped("the file channel closed")
        }
        var sent = 0
        while sent < bytes.count, lock.withLock({ sending == id }) {
            let end = min(sent + Self.slice, bytes.count)
            guard write(FileRecords.record(FileRecords.data, bytes.subdata(in: sent ..< end))) else {
                return stopped("the file channel closed")
            }
            sent = end
            progress(Int64(sent), Int64(bytes.count))
        }
        guard answered.wait(timeout: deadline) == .success else { return stopped("timeout") }
        return lock.withLock { code }
    }

    /// One record on the channel, waiting for credits while it stays up.
    private func write(_ record: Data) -> Bool {
        let since = Date()
        while !channel.send(record) {
            guard channel.isUp(), Date().timeIntervalSince(since) * 1000 < Double(IncomingFiles.stallMs) else { return false }
            Thread.sleep(forTimeInterval: 0.02)
        }
        return true
    }

    /// The file ends here for `reason`, unless the glasses already said how it ended.
    private func stopped(_ reason: String) -> String? {
        let answeredFirst = lock.withLock {
            defer { sending = nil }
            return sending == nil
        }
        guard answeredFirst else { return reason }
        answered.wait()
        return lock.withLock { code }
    }

    private func answer(_ body: [String: Any]) {
        let mine = lock.withLock {
            guard let id = body["id"] as? String, id == sending else { return false }
            sending = nil
            code = body["code"] as? String
            return true
        }
        if mine { answered.signal() }
    }
}
