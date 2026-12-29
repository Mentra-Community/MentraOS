import Foundation

/// One HTTP GET whose raw s16le mono body is written into a `PcmStreamSink` as it arrives.
///
/// All state is touched only on the loader's serial queue, which is also the URLSession
/// delegate queue. Settles exactly once: with the played duration after the sink drained, or
/// with an error.
final class PcmUrlPlayback: @unchecked Sendable {
    fileprivate let url: URL
    /// The caller's request headers, such as a sign-in: never log them.
    fileprivate let headers: [String: String]
    fileprivate let sink: PcmStreamSink
    fileprivate let queue: DispatchQueue
    /// The most one write hands the sink, in whole samples. The sink refuses a write that would
    /// put its backlog past its limit, so what piled up behind a slow write goes in pieces.
    fileprivate let maxWriteBytes: Int
    fileprivate var task: URLSessionDataTask?
    /// Requests made for this playback: a second one is its single retry.
    fileprivate var attempts = 0
    fileprivate var carry = PcmByteCarry()
    fileprivate var pending = Data()
    fileprivate var writing = false
    fileprivate var suspended = false
    fileprivate var bodyComplete = false
    /// The server answered with headers. A failure before that played nothing.
    fileprivate var responded = false
    fileprivate var bodyError: Error?
    fileprivate var closing = false
    fileprivate var result: Result<Int64, Error>?
    fileprivate var waiters: [CheckedContinuation<Int64, Error>] = []
    fileprivate var onSettled: (() -> Void)?

    /// Times the transfer was paused for backpressure. For diagnostics and tests.
    private(set) var suspensions = 0

    fileprivate init(url: URL, headers: [String: String], sink: PcmStreamSink, queue: DispatchQueue, maxWriteBytes: Int) {
        self.url = url
        self.headers = headers
        self.sink = sink
        self.queue = queue
        self.maxWriteBytes = max(2, maxWriteBytes - maxWriteBytes % 2)
    }

    /// Wait for the body to finish playing. Throws `PcmStreamError.aborted` after `cancel()`.
    func wait() async throws -> Int64 {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                if let result = self.result {
                    continuation.resume(with: result)
                } else {
                    self.waiters.append(continuation)
                }
            }
        }
    }

    /// Stop downloading and settle with "aborted". The caller stops the sink.
    func cancel() {
        queue.async {
            self.settle(.failure(PcmStreamError.aborted))
        }
    }

    // MARK: Queue only

    fileprivate func settle(_ outcome: Result<Int64, Error>) {
        guard result == nil else { return }
        result = outcome
        if let task, task.state != .completed {
            task.cancel()
        }
        pending.removeAll()
        let pendingWaiters = waiters
        waiters.removeAll()
        pendingWaiters.forEach { $0.resume(with: outcome) }
        let callback = onSettled
        onSettled = nil
        callback?()
    }

    fileprivate func receive(_ data: Data, highWaterBytes: Int) {
        guard result == nil else { return }
        pending.append(carry.align(data))
        if pending.count > highWaterBytes, !suspended, let task {
            task.suspend()
            suspended = true
            suspensions += 1
        }
        pump()
    }

    fileprivate func complete(error: Error?) {
        guard result == nil else { return }
        bodyComplete = true
        bodyError = error
        // A trailing half sample left in `carry` can't be played and is dropped.
        pump()
    }

    /// Hand pending audio to the sink one write at a time, at most `maxWriteBytes` each. The
    /// sink's write suspends while its backlog is above its ceiling; meanwhile `pending` fills,
    /// and past the high-water mark the transfer is paused until writes have taken it back
    /// under. A paused transfer still delivers what it had already received, so `pending` can
    /// hold many seconds of a fast download: written whole, that would pass the sink's backlog
    /// limit and end the speech part-way. Once the body is complete and everything is written,
    /// close the sink.
    fileprivate func pump() {
        guard result == nil, !writing, !closing else { return }
        if !pending.isEmpty {
            let size = min(pending.count, maxWriteBytes)
            let chunk = Data(pending.prefix(size))
            pending = Data(pending.dropFirst(size))
            writing = true
            if suspended, pending.count <= maxWriteBytes, let task {
                task.resume()
                suspended = false
            }
            Task {
                do {
                    _ = try await self.sink.write(data: chunk)
                    self.queue.async {
                        self.writing = false
                        self.pump()
                    }
                } catch {
                    self.queue.async { self.settle(.failure(error)) }
                }
            }
            return
        }
        guard bodyComplete else { return }
        closing = true
        let failure = bodyError
        Task {
            // A dropped connection still ends cleanly: what arrived plays out, then the error.
            let outcome: Result<Int64, Error>
            do {
                let duration = try await self.sink.close()
                outcome = failure.map { .failure($0) } ?? .success(duration)
            } catch {
                outcome = .failure(failure ?? error)
            }
            self.queue.async { self.settle(outcome) }
        }
    }
}

/// Shared URLSession for `pcmStreamPlayUrl`. Requests reuse connections, which matters when a
/// spoken answer arrives as one request per sentence.
///
/// A pooled connection opened on a network the phone has since left can sit dead without
/// failing, so `InternetPathMonitor` calls `resetConnections` when the internet path changes:
/// later requests get a new session, and a request still waiting for its answer is sent again
/// on it. A request whose connection drops before any answer is also sent again, once.
final class PcmUrlLoader: NSObject, URLSessionDataDelegate {
    static let shared = PcmUrlLoader()

    /// Pause the transfer when this much audio is waiting for the sink (about 1.3 s at 24 kHz).
    static let defaultHighWaterBytes = 64 * 1024

    private static let compressedContentTypes = ["audio/mpeg", "audio/mp3", "audio/aac", "audio/ogg", "audio/opus", "audio/webm"]

    /// Compressed audio, a text page (a captive portal's sign-in page) or a JSON error would play
    /// as noise. Same rule as Android; anything else (audio/L16, audio/pcm, octet-stream) is PCM.
    static func isNotPcm(_ mimeType: String) -> Bool {
        compressedContentTypes.contains(mimeType) || mimeType.hasPrefix("text/") || mimeType == "application/json"
    }

    let queue = DispatchQueue(label: "com.mentra.pcm-url", qos: .userInitiated)
    private let highWaterBytes: Int
    private let configuration: URLSessionConfiguration
    // Queue only. The session is made on first use and replaced by `resetConnections`.
    private var currentSession: URLSession?
    /// Keyed by task object: task identifiers repeat across sessions.
    private var playbacks: [ObjectIdentifier: PcmUrlPlayback] = [:]

    init(configuration: URLSessionConfiguration = PcmUrlLoader.defaultConfiguration(), highWaterBytes: Int = PcmUrlLoader.defaultHighWaterBytes) {
        self.configuration = configuration
        self.highWaterBytes = max(2, highWaterBytes)
        super.init()
    }

    static func defaultConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.urlCache = nil
        // Speech is useless late: fail a stalled response instead of waiting a minute.
        configuration.timeoutIntervalForRequest = 20
        configuration.waitsForConnectivity = false
        return configuration
    }

    /// Start fetching `url` into `sink`. Never blocks the caller. A repeated request sends
    /// `headers` again.
    func start(url: URL, headers: [String: String] = [:], sink: PcmStreamSink) -> PcmUrlPlayback {
        let playback = PcmUrlPlayback(url: url, headers: headers, sink: sink, queue: queue, maxWriteBytes: highWaterBytes)
        queue.async {
            guard playback.result == nil else { return } // Cancelled before it started.
            playback.onSettled = { [weak self, weak playback] in
                if let task = playback?.task { self?.playbacks.removeValue(forKey: ObjectIdentifier(task)) }
            }
            self.send(playback)
        }
        return playback
    }

    /// Forget the pooled connections: requests from now on use a new session. A request still
    /// waiting for its answer goes again on the new session (its one retry); one already
    /// streaming finishes on the old session, which is let go once it has. Never blocks.
    func resetConnections(reason: String) {
        queue.async {
            guard let old = self.currentSession else { return }
            self.currentSession = nil
            var resent = 0
            var streaming = 0
            for (key, playback) in self.playbacks where playback.result == nil {
                guard !playback.responded, playback.attempts < 2, let oldTask = playback.task else {
                    streaming += 1
                    continue
                }
                self.playbacks.removeValue(forKey: key)
                oldTask.cancel()
                self.send(playback)
                resent += 1
            }
            old.finishTasksAndInvalidate()
            Bridge.log("PCM_URL reset connections (\(reason)): resent=\(resent) finishing=\(streaming)")
        }
    }

    // MARK: Queue only

    private func session() -> URLSession {
        if let currentSession { return currentSession }
        let delegateQueue = OperationQueue()
        delegateQueue.maxConcurrentOperationCount = 1
        delegateQueue.underlyingQueue = queue
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
        currentSession = session
        return session
    }

    private func send(_ playback: PcmUrlPlayback) {
        var request = URLRequest(url: playback.url)
        request.httpMethod = "GET"
        playback.headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        let task = session().dataTask(with: request)
        playback.attempts += 1
        task.taskDescription = String(playback.attempts)
        playback.task = task
        playbacks[ObjectIdentifier(task)] = playback
        task.resume()
    }

    /// The failures a changed or lost network path causes before any answer: the request never
    /// reached a server that could answer it, so sending it again cannot repeat any speech.
    static func isRetryable(_ error: Error) -> Bool {
        guard let error = error as? URLError else { return false }
        return error.code == .networkConnectionLost || error.code == .notConnectedToInternet
    }

    /// One line per request: whether it reused a pooled connection, where its time went and
    /// which network carried it. Host and path only: the query carries the spoken text.
    static func timingLine(task: URLSessionTask, metrics: URLSessionTaskMetrics) -> String {
        func ms(_ start: Date?, _ end: Date?) -> String {
            guard let start, let end else { return "-" }
            return "\(Int((end.timeIntervalSince(start) * 1000).rounded()))ms"
        }
        let url = task.originalRequest?.url
        var parts = [
            "PCM_URL timing",
            "attempt=\(task.taskDescription ?? "?")",
            "status=\((task.response as? HTTPURLResponse).map { String($0.statusCode) } ?? "-")",
        ]
        if let error = task.error as? URLError {
            parts.append("error=\(error.code.rawValue)")
        }
        if let t = metrics.transactionMetrics.last {
            parts += [
                "reused=\(t.isReusedConnection)",
                "dns=\(ms(t.domainLookupStartDate, t.domainLookupEndDate))",
                "connect=\(ms(t.connectStartDate, t.connectEndDate))",
                "tls=\(ms(t.secureConnectionStartDate, t.secureConnectionEndDate))",
                "ttfb=\(ms(t.requestStartDate, t.responseStartDate))",
            ]
        }
        parts.append("total=\(Int((metrics.taskInterval.duration * 1000).rounded()))ms")
        if let t = metrics.transactionMetrics.last {
            parts += [
                "cellular=\(t.isCellular)",
                "expensive=\(t.isExpensive)",
                "constrained=\(t.isConstrained)",
                "proto=\(t.networkProtocolName ?? "-")",
            ]
        }
        parts.append("host=\(url?.host ?? "-") path=\(url?.path ?? "-")")
        return parts.joined(separator: " ")
    }

    // MARK: URLSessionDataDelegate (on `queue`)

    func urlSession(
        _: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard let playback = playbacks[ObjectIdentifier(dataTask)] else {
            completionHandler(.cancel)
            return
        }
        if let http = response as? HTTPURLResponse, !(200 ..< 300).contains(http.statusCode) {
            completionHandler(.cancel)
            playback.settle(.failure(PcmStreamError.native("http_error: PCM stream request failed with HTTP \(http.statusCode)")))
            return
        }
        if let type = response.mimeType?.lowercased(), Self.isNotPcm(type) {
            completionHandler(.cancel)
            playback.settle(.failure(PcmStreamError.native("unsupported_format: PCM stream URL returned \(type), not raw PCM")))
            return
        }
        playback.responded = true
        completionHandler(.allow)
    }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        playbacks[ObjectIdentifier(dataTask)]?.receive(data, highWaterBytes: highWaterBytes)
    }

    func urlSession(_: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        Bridge.log(Self.timingLine(task: task, metrics: metrics))
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let playback = playbacks[ObjectIdentifier(task)] else { return }
        if let error, !playback.responded, playback.attempts < 2, Self.isRetryable(error) {
            Bridge.log("PCM_URL retrying once after \((error as? URLError)?.code.rawValue ?? 0) before any answer")
            playbacks.removeValue(forKey: ObjectIdentifier(task))
            send(playback)
            return
        }
        // No answer at all (DNS, TLS, refused connection) played nothing; a drop after it did.
        let code = playback.responded ? "network_error" : "unreachable"
        let failure = error.map { PcmStreamError.native("\(code): PCM stream download failed: \($0.localizedDescription)") as Error }
        playback.complete(error: failure)
    }

    func urlSession(
        _: URLSession,
        dataTask _: URLSessionDataTask,
        willCacheResponse _: CachedURLResponse,
        completionHandler: @escaping (CachedURLResponse?) -> Void
    ) {
        completionHandler(nil)
    }
}
