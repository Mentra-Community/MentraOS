import Foundation

/// The glasses' gallery over the glasses transport: the same calls as the app's
/// `glassesGallery.ts` and the Android SDK's `GlassesGallery`. The list, fetches and acks are glasses
/// messages; each file comes as a transport file named `gallery/<name>`, over the transport's route
/// for files, by priority.
///
/// It takes every gallery file the glasses send: a file no fetch waits for any more (one cancelled
/// or failed) is deleted.
public final class GlassesGallery: @unchecked Sendable {
    /// One file of a capture: `primary`, or a sidecar such as its IMU data.
    public struct CaptureFile: Equatable, Sendable {
        public let name: String
        public let size: Int64
        public let role: String
    }

    /// A photo or video on the glasses. `requestId` is the photo request's, when it had one.
    public struct Capture: Sendable {
        public let captureId: String
        public let type: String
        public let timestamp: Int64
        public let totalSize: Int64
        public let files: [CaptureFile]
        public let requestId: String?
    }

    public struct Failure: Error, LocalizedError {
        public let code: String
        public let message: String
        public var errorDescription: String? { message }
    }

    typealias Request = (_ type: String, _ body: [String: Any], _ timeoutMs: Int64, _ done: @escaping (MessageNode.Answer) -> Void) -> Void

    private final class Waiter: @unchecked Sendable {
        let onProgress: (Int64) -> Void
        var continuation: CheckedContinuation<GlassesTransport.AppFile, Error>?
        var file: GlassesTransport.AppFile?
        var cancelled = false

        init(onProgress: @escaping (Int64) -> Void) {
            self.onProgress = onProgress
        }
    }

    private let request: Request
    private let lock = NSLock()
    private var waiting: [String: Waiter] = [:]

    init(transport: GlassesTransport, request: Request? = nil) {
        self.request = request ?? { type, body, timeoutMs, done in
            transport.messages.request(Nodes.asg, type, body, timeoutMs: timeoutMs, done: done)
        }
        transport.appFiles = { [weak self] file in self?.take(file) }
    }

    private func take(_ file: GlassesTransport.AppFile) {
        guard let path = file.path else {
            let waiter = lock.withLock { waiting[file.name] }
            waiter?.onProgress(file.received)
            return
        }
        let continuation: CheckedContinuation<GlassesTransport.AppFile, Error>?? = lock.withLock {
            guard let waiter = waiting.removeValue(forKey: file.name) else { return nil }
            waiter.file = file
            defer { waiter.continuation = nil }
            return .some(waiter.continuation)
        }
        switch continuation {
        case .none: try? FileManager.default.removeItem(atPath: path)
        case let .some(waiting): waiting?.resume(returning: file)
        }
    }

    /// Every capture on the glasses that may be synced, newest first.
    public func listCaptures() async throws -> [Capture] {
        var captures: [Capture] = []
        var cursor: String?
        repeat {
            let page = try await ask(MessageType.galleryList.rawValue, cursor.map { ["cursor": $0] } ?? [:])
            for capture in page["captures"] as? [[String: Any]] ?? [] {
                guard let captureId = capture["capture_id"] as? String else { continue }
                let files = (capture["files"] as? [[String: Any]] ?? []).compactMap { file -> CaptureFile? in
                    guard let name = file["name"] as? String else { return nil }
                    return CaptureFile(name: name, size: (file["size"] as? NSNumber)?.int64Value ?? 0, role: file["role"] as? String ?? "")
                }
                captures.append(Capture(
                    captureId: captureId,
                    type: capture["type"] as? String ?? "",
                    timestamp: (capture["timestamp"] as? NSNumber)?.int64Value ?? 0,
                    totalSize: (capture["total_size"] as? NSNumber)?.int64Value ?? 0,
                    files: files,
                    requestId: capture["request_id"] as? String
                ))
            }
            cursor = page["next_cursor"] as? String
        } while cursor != nil
        return captures
    }

    /// Asks the glasses for capture file `name` (of `size` bytes) and moves it to `destination`
    /// once it arrived whole and checked. Returns its sha256, in lowercase hex.
    public func fetchFile(name: String, size: Int64, to destination: URL, onProgress: @escaping (Int64) -> Void = { _ in }) async throws -> String {
        let key = GlassesTransport.galleryFiles + name
        let waiter = Waiter(onProgress: onProgress)
        lock.withLock { waiting[key] = waiter }
        var moved = false
        defer {
            // A file that arrived for a fetch that then failed or was cancelled is deleted; one that
            // arrives later finds no fetch waiting, and is deleted then.
            let unclaimed: GlassesTransport.AppFile? = lock.withLock {
                if waiting[key] === waiter { waiting.removeValue(forKey: key) }
                return waiter.file
            }
            if !moved, let path = unclaimed?.path { try? FileManager.default.removeItem(atPath: path) }
        }
        // The glasses answer once the file was taken, so it has arrived by then or is about to.
        _ = try await ask(MessageType.galleryFetch.rawValue, ["name": name], timeoutMs: 30000 + (size + 9) / 10)
        let file = try await arrival(of: waiter)
        try? FileManager.default.removeItem(at: destination)
        try FileManager.default.moveItem(at: URL(fileURLWithPath: file.path!), to: destination)
        moved = true
        return (file.sha256 ?? "").lowercased()
    }

    /// The capture is on the phone: the glasses move it to their trash.
    public func acknowledgeCapture(captureId: String, ackId: String) async throws {
        _ = try await ask(MessageType.galleryAck.rawValue, ["capture_id": captureId, "ack_id": ackId])
    }

    /// The file `waiter` waits for: at most 10 s after the glasses' answer, whose last event may
    /// come just after it.
    private func arrival(of waiter: Waiter) async throws -> GlassesTransport.AppFile {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<GlassesTransport.AppFile, Error>) in
                let ready: GlassesTransport.AppFile?? = lock.withLock {
                    if waiter.cancelled { return .some(nil) }
                    if let file = waiter.file { return .some(file) }
                    waiter.continuation = continuation
                    return nil
                }
                switch ready {
                case let .some(.some(file)): continuation.resume(returning: file)
                case .some(.none): continuation.resume(throwing: CancellationError())
                case .none:
                    DispatchQueue.global().asyncAfter(deadline: .now() + 10) { [weak self] in
                        self?.fail(waiter, Failure(code: "timeout", message: "The gallery file did not arrive"))
                    }
                }
            }
        } onCancel: {
            fail(waiter, CancellationError())
        }
    }

    private func fail(_ waiter: Waiter, _ error: Error) {
        let continuation = lock.withLock {
            waiter.cancelled = true
            defer { waiter.continuation = nil }
            return waiter.continuation
        }
        continuation?.resume(throwing: error)
    }

    private func ask(_ type: String, _ body: [String: Any], timeoutMs: Int64 = MessageNode.requestTimeoutMs) async throws -> [String: Any] {
        let answer = await withCheckedContinuation { continuation in
            request(type, body, timeoutMs) { continuation.resume(returning: $0) }
        }
        guard answer.ok else {
            throw Failure(code: answer.code ?? Codes.failed, message: "\(type) failed: \(answer.message ?? answer.code ?? "")")
        }
        return answer.body ?? [:]
    }
}
