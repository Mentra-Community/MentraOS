import CryptoKit
import Foundation

/// Files the glasses send to the phone: one receiver, whichever link carries them. Each link hands
/// over its bytes as they come, `FileRecords`: a file's header, then its data. Once `size` bytes
/// arrived and the sha256 matches, `onFile` takes the file. `answer` hears how each file ended, and
/// the link that carried it, for its sender: nil, or `file_size`, `file_sha256`, `file_timeout` (no bytes for `stallMs`, or the
/// link carrying them closed), `busy` (a file is already coming on another link) or `failed`
/// (nothing took it, or no room). One file at a time. The Swift twin of the shared Kotlin core's
/// `IncomingFiles.kt`.
///
/// A file streams to `directory`, so its size never weighs on memory.
final class IncomingFiles: @unchecked Sendable {
    static let busy = "busy"
    static let fileSize = "file_size"
    static let fileSha256 = "file_sha256"
    static let fileTimeout = "file_timeout"
    static let failed = "failed"
    static let stallMs: Int64 = 10000

    private final class Incoming {
        let link: String
        let id: String
        let name: String
        let size: Int64
        let sha256: String
        let file: URL
        let out: FileHandle
        var hasher = SHA256()
        var received: Int64 = 0
        var percent: Int64 = 0
        var lastProgress: Int64 = 0
        var cancelStall: (() -> Void)?

        init(link: String, id: String, name: String, size: Int64, sha256: String, file: URL, out: FileHandle) {
            self.link = link
            self.id = id
            self.name = name
            self.size = size
            self.sha256 = sha256
            self.file = file
            self.out = out
        }
    }

    private let clock: MessageClock
    private let directory: URL
    private let answer: (_ link: String, _ id: String, _ code: String?) -> Void
    private let lock = NSLock()
    private var readers: [String: FileRecords.Reader] = [:]
    private var current: Incoming?
    private var startHandler: (String) -> Void = { _ in }
    private var progressHandler: (String, Int64, Int64) -> Void = { _, _, _ in }
    private var fileHandler: (String, URL, String) -> Bool = { _, _, _ in false }

    /// The link carrying the current file, available when observing its header.
    var receivingLink: String? { lock.withLock { current?.link } }

    /// A file's header arrived: its bytes follow.
    var onStart: (_ name: String) -> Void {
        get { lock.withLock { startHandler } }
        set { lock.withLock { startHandler = newValue } }
    }

    /// Report each percent, or continued progress on a slow file before an observer times out.
    var onProgress: (_ name: String, _ received: Int64, _ size: Int64) -> Void {
        get { lock.withLock { progressHandler } }
        set { lock.withLock { progressHandler = newValue } }
    }

    /// A whole, checked file: its name, where it lies and its sha256. True when taken: it is then
    /// the listener's.
    var onFile: (_ name: String, _ file: URL, _ sha256: String) -> Bool {
        get { lock.withLock { fileHandler } }
        set { lock.withLock { fileHandler = newValue } }
    }

    init(clock: MessageClock,
         directory: URL = FileManager.default.temporaryDirectory.appendingPathComponent("glasses-files"),
         answer: @escaping (_ link: String, _ id: String, _ code: String?) -> Void)
    {
        self.clock = clock
        self.directory = directory
        self.answer = answer
        // Files left by an earlier process: nobody takes them now.
        try? FileManager.default.removeItem(at: directory)
    }

    /// The name of the file coming now, or nil.
    func receiving() -> String? {
        lock.withLock { current?.name }
    }

    /// Bytes `link` carried, in its order. Each link has one reading thread.
    func add(_ link: String, _ bytes: [UInt8]) {
        let reader = lock.withLock {
            let reader = readers[link] ?? FileRecords.Reader()
            readers[link] = reader
            return reader
        }
        for record in reader.add(bytes) {
            switch record {
            case let .header(fields): begin(link, fields)
            case let .data(data): append(link, data)
            case let .unreadable(what): Bridge.log("LIVE: files on \(link): \(what), dropped")
            }
        }
    }

    /// `link` closed, or starts a new stream: the file it carried is lost, and its sender hears so.
    func linkClosed(_ link: String) {
        lock.withLock { readers[link] = nil }
        if let lost = take(link) { fail(lost, Self.fileTimeout) }
    }

    private func begin(_ link: String, _ header: [String: Any]) {
        // One link carries one file at a time: what the last one misses won't come.
        if let last = take(link) { fail(last, Self.fileSize) }
        let id = header["id"] as? String ?? ""
        let name = header["name"] as? String ?? ""
        let size = (header["size"] as? NSNumber)?.int64Value ?? -1
        let refused: String? = lock.withLock {
            if current != nil { return Self.busy }
            if size < 0 || (name.hasPrefix("rtc-offer-") && (link != GlassesTransport.wifi || !(1...65536).contains(size))) {
                return Self.fileSize
            }
            let file = directory.appendingPathComponent(UUID().uuidString)
            guard (try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)) != nil,
                  FileManager.default.createFile(atPath: file.path, contents: nil),
                  let out = try? FileHandle(forWritingTo: file)
            else { return Self.failed }
            let incoming = Incoming(link: link, id: id, name: name, size: size,
                                    sha256: (header["sha256"] as? String ?? "").lowercased(), file: file, out: out)
            current = incoming
            armStall(incoming)
            return nil
        }
        if let refused {
            Bridge.log("LIVE: file \(name) refused: \(refused)")
            answer(link, id, refused)
            return
        }
        onStart(name)
        if size == 0 { finish(link) }
    }

    private func append(_ link: String, _ data: ArraySlice<UInt8>) {
        var broken: Incoming?
        var progress: Incoming?
        let complete: Bool = lock.withLock {
            // Data of a file refused or given up: it goes nowhere, up to the next header.
            guard let incoming = current, incoming.link == link else { return false }
            do {
                try incoming.out.write(contentsOf: data)
            } catch {
                end(incoming)
                broken = incoming
                return false
            }
            incoming.hasher.update(data: data)
            incoming.received += Int64(data.count)
            armStall(incoming)
            let percent = incoming.size > 0 ? incoming.received * 100 / incoming.size : 100
            let now = clock.now()
            if percent != incoming.percent || now - incoming.lastProgress >= Self.stallMs {
                incoming.lastProgress = now
                incoming.percent = percent
                progress = incoming
            }
            return incoming.received >= incoming.size
        }
        if let broken { fail(broken, Self.failed) }
        if let progress { onProgress(progress.name, progress.received, progress.size) }
        if complete { finish(link) }
    }

    private func finish(_ link: String) {
        guard let incoming = take(link) else { return }
        let sha256 = Self.hex(incoming.hasher.finalize())
        if incoming.received != incoming.size {
            fail(incoming, Self.fileSize)
        } else if sha256 != incoming.sha256 {
            fail(incoming, Self.fileSha256)
        } else if onFile(incoming.name, incoming.file, sha256) {
            answer(link, incoming.id, nil)
        } else {
            fail(incoming, Self.failed)
        }
    }

    private func fail(_ incoming: Incoming, _ code: String) {
        Bridge.log("LIVE: file \(incoming.name): \(code) after \(incoming.received) of \(incoming.size) bytes")
        try? FileManager.default.removeItem(at: incoming.file)
        answer(incoming.link, incoming.id, code)
    }

    /// The file coming on `link`, which stops being the current one; nil when there is none.
    private func take(_ link: String) -> Incoming? {
        lock.withLock {
            guard let incoming = current, incoming.link == link else { return nil }
            end(incoming)
            return incoming
        }
    }

    /// Under `lock`: `incoming`, the current file, stops being it.
    private func end(_ incoming: Incoming) {
        current = nil
        incoming.cancelStall?()
        try? incoming.out.close()
    }

    private func armStall(_ incoming: Incoming) {
        incoming.cancelStall?()
        incoming.cancelStall = clock.schedule(Self.stallMs) { [weak self] in
            guard let self else { return }
            let stalled = lock.withLock {
                guard self.current === incoming else { return false }
                self.end(incoming)
                return true
            }
            if stalled { fail(incoming, Self.fileTimeout) }
        }
    }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    static func sha256Hex(_ data: Data) -> String {
        hex(SHA256.hash(data: data))
    }
}
