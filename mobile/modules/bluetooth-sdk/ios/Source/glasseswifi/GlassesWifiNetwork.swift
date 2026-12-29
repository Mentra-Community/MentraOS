import Foundation

/// Traffic to the glasses over the glasses Wi-Fi link: file downloads and uploads, and WebSockets.
/// iOS routes the glasses' hotspot subnet directly. Shared LAN requests instead use a per-lease
/// HTTPS/WSS session, pinned to the certificate received over Bluetooth. Failures come as
/// `GlassesWifiCodedError` with `ERR_LOCAL_DOWNLOAD`, `ERR_LOCAL_UPLOAD` or `ERR_LOCAL_SOCKET`.
public final class GlassesWifiNetwork {
    public struct DownloadStart {
        public let requestId: String
        public let statusCode: Int
        public let contentLength: Int64
        public let headers: [String: String]
    }

    public struct Download {
        public let statusCode: Int
        public let bytesWritten: Int64
        public let headers: [String: String]
    }

    public struct Upload {
        public let statusCode: Int
        public let body: String
    }

    private let routes = NSLock()
    private var current = (GlassesDownloads(endpoint: nil), GlassesWifiConnections(endpoint: nil))
    private var downloads: GlassesDownloads { routes.locked { current.0 } }
    private var transport: GlassesWifiConnections { routes.locked { current.1 } }

    init() {}

    func useLan(_ endpoint: GlassesLanEndpoint?) {
        let previous = routes.locked {
            let old = current
            current = (GlassesDownloads(endpoint: endpoint), GlassesWifiConnections(endpoint: endpoint))
            return old
        }
        previous.0.invalidate()
        previous.1.invalidate()
    }

    enum LanProbe { case selection, lab, renewal }

    enum LanHealth {
        case unreachable
        case reachable
        case upload(mbps: Double?, elapsedMs: Double)

        func accepts(_ probe: LanProbe) -> Bool {
            switch self {
            case .unreachable: return false
            case .reachable: return true
            case let .upload(mbps, _):
                return probe == .lab || (mbps ?? 0) >= 20
            }
        }
    }

    @MainActor func probe(_ endpoint: GlassesLanEndpoint, mode: LanProbe) async -> LanHealth {
        let delegate = GlassesSessionDelegate(endpoint: endpoint)
        let config = URLSessionConfiguration.ephemeral
        delegate.configure(config)
        config.timeoutIntervalForResource = 2
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        return await Self.checkLan(endpoint, mode: mode) { try await session.data(for: $0) }
    }

    /// Reuse the pinned health connection for admission. Renewals only check reachability.
    @MainActor static func checkLan(_ endpoint: GlassesLanEndpoint, mode: LanProbe,
                                    send: (URLRequest) async throws -> (Data, URLResponse)) async -> LanHealth {
        guard let url = URL(string: "http://\(endpoint.gateway):8089/api/health") else { return .unreachable }
        var request = URLRequest(url: url)
        guard endpoint.authorize(&request),
              let (_, response) = try? await send(request), let http = response as? HTTPURLResponse,
              (200 ... 299).contains(http.statusCode), !Task.isCancelled else { return .unreachable }
        let bytes = 1024 * 1024
        guard mode != .renewal, http.value(forHTTPHeaderField: "X-Lan-Probe-Bytes") == String(bytes) else { return .reachable }
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(String(bytes), forHTTPHeaderField: "Content-Length")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        request.httpBody = Data(count: bytes)
        struct Timing: Decodable { let upload_us: Int64 }
        func upload() async -> LanHealth {
            let started = DispatchTime.now().uptimeNanoseconds
            let response = try? await send(request)
            let elapsed = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000
            guard let (data, result) = response, let reply = result as? HTTPURLResponse,
                  (200 ... 299).contains(reply.statusCode),
                  let timing = try? JSONDecoder().decode(Timing.self, from: data), timing.upload_us > 0
            else { return .upload(mbps: nil, elapsedMs: elapsed) }
            // The receiver excludes the first 128 KiB to let TCP ramp up.
            return .upload(mbps: Double((bytes - 128 * 1024) * 8) / Double(timing.upload_us), elapsedMs: elapsed)
        }
        let first = await upload()
        guard case .upload(.some, _) = first, !first.accepts(mode), !Task.isCancelled else { return first }
        return await upload()
    }

    /// Small HTTP responses such as gallery manifests. Files stream through download instead.
    public func request(requestId: String, url: String, method: String, headers: [String: String], body: String?, timeoutMs: Int,
                        completion: @escaping (Result<(Int, [String: String], Data), GlassesWifiCodedError>) -> Void) {
        transport.request(requestId: requestId, url: url, method: method, headers: headers, body: body, timeoutMs: timeoutMs,
                          completion: completion)
    }

    /// GETs `url` into the file at `destination`. A non-2xx status fails. `onBegin` gets the status
    /// and headers before the first body byte, `onProgress` the bytes written after every chunk.
    /// `connectTimeoutMs` bounds the wait for the response's headers, `readTimeoutMs` each wait for data.
    public func download(
        requestId: String, url: String, destination: String, headers: [String: String] = [:],
        connectTimeoutMs: Int, readTimeoutMs: Int,
        onBegin: @escaping (DownloadStart) -> Void = { _ in },
        onProgress: @escaping (_ bytesWritten: Int64, _ contentLength: Int64) -> Void = { _, _ in },
        completion: @escaping (Result<Download, GlassesWifiCodedError>) -> Void
    ) {
        downloads.start(requestId: requestId, url: url, destination: destination, headers: headers,
                        connectionTimeoutMs: connectTimeoutMs, readTimeoutMs: readTimeoutMs,
                        onBegin: onBegin, onProgress: onProgress, completion: completion)
    }

    /// POSTs the file at `source` to `url` as `application/octet-stream`.
    public func upload(
        requestId: String, url: String, source: String, headers: [String: String] = [:], readTimeoutMs: Int,
        range: (offset: Int64, length: Int64)? = nil,
        onProgress: @escaping (_ bytesSent: Int64, _ contentLength: Int64) -> Void = { _, _ in },
        completion: @escaping (Result<Upload, GlassesWifiCodedError>) -> Void
    ) {
        transport.upload(requestId: requestId, url: url, source: source, headers: headers, readTimeoutMs: readTimeoutMs,
                         range: range, onProgress: onProgress, completion: completion)
    }

    /// Opens a WebSocket and completes when the server accepts the upgrade. Its text messages come to
    /// `onMessage`, its binary ones to `onData`, its end to `onClosed`, once.
    public func openSocket(
        socketId: String, url: String, timeoutMs: Int,
        onMessage: @escaping (String) -> Void,
        onData: @escaping (Data) -> Void = { _ in },
        onClosed: @escaping (_ reason: String) -> Void,
        completion: @escaping (Result<Void, GlassesWifiCodedError>) -> Void
    ) {
        transport.openSocket(socketId: socketId, url: url, timeoutMs: timeoutMs, onMessage: onMessage, onData: onData,
                             onClosed: onClosed, completion: completion)
    }

    /// False when the socket is gone; a failed send ends the socket, which reports its close.
    public func socketSend(_ socketId: String, _ text: String) -> Bool {
        transport.socketSend(socketId, text)
    }

    public func closeSocket(_ socketId: String) {
        transport.closeSocket(socketId)
    }

    /// Ends a socket here, without a close to the other side.
    func cancelSocket(_ socketId: String) {
        transport.cancelSocket(socketId)
    }

    /// Stops a download or upload.
    public func cancel(_ requestId: String) {
        downloads.cancel(requestId)
        transport.cancel(requestId)
    }

    func invalidate() {
        downloads.invalidate()
        transport.invalidate()
    }
}

/// HTTP GETs to the glasses written straight to a file.
private final class GlassesDownloads: GlassesSessionDelegate, URLSessionDataDelegate, @unchecked Sendable {
    private final class Transfer {
        let requestId: String
        let destination: URL
        let onBegin: (GlassesWifiNetwork.DownloadStart) -> Void
        let onProgress: (Int64, Int64) -> Void
        let completion: (Result<GlassesWifiNetwork.Download, GlassesWifiCodedError>) -> Void
        var file: FileHandle?
        var statusCode = 0
        var headers: [String: String] = [:]
        var contentLength: Int64 = -1
        var bytesWritten: Int64 = 0
        var failure: String?
        var connectTimer: DispatchWorkItem?

        init(requestId: String, destination: URL, onBegin: @escaping (GlassesWifiNetwork.DownloadStart) -> Void,
             onProgress: @escaping (Int64, Int64) -> Void,
             completion: @escaping (Result<GlassesWifiNetwork.Download, GlassesWifiCodedError>) -> Void)
        {
            self.requestId = requestId
            self.destination = destination
            self.onBegin = onBegin
            self.onProgress = onProgress
            self.completion = completion
        }
    }

    private let delegateQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.name = "com.mentra.bluetoothsdk.glasses-download"
        return queue
    }()

    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configure(configuration)
        configuration.urlCache = nil
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
    }()

    private let lock = NSLock()
    private var tasks: [String: URLSessionDataTask] = [:]
    private var transfers: [Int: Transfer] = [:]

    private static func failure(_ message: String) -> GlassesWifiCodedError {
        GlassesWifiCodedError(code: "ERR_LOCAL_DOWNLOAD", message: message)
    }

    func start(requestId: String, url: String, destination: String, headers: [String: String],
               connectionTimeoutMs: Int, readTimeoutMs: Int,
               onBegin: @escaping (GlassesWifiNetwork.DownloadStart) -> Void,
               onProgress: @escaping (Int64, Int64) -> Void,
               completion: @escaping (Result<GlassesWifiNetwork.Download, GlassesWifiCodedError>) -> Void)
    {
        guard let source = URL(string: url), source.scheme == "http" || source.scheme == "https" else {
            completion(.failure(Self.failure("Invalid download URL"))); return
        }
        var request = URLRequest(url: source)
        request.httpMethod = "GET"
        // URLSession's request timeout is an idle timeout between packets: Android's read timeout.
        request.timeoutInterval = TimeInterval(max(1, readTimeoutMs)) / 1000
        headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        guard authorize(&request) else { completion(.failure(Self.failure("Inactive glasses endpoint"))); return }
        let task = session.dataTask(with: request)
        let transfer = Transfer(requestId: requestId, destination: URL(fileURLWithPath: destination),
                                onBegin: onBegin, onProgress: onProgress, completion: completion)
        // Android's connect timeout: no response headers by then fails the download.
        let timer = DispatchWorkItem { [weak self, weak task] in
            guard let self, let task else { return }
            self.delegateQueue.addOperation {
                guard let transfer = self.transfers[task.taskIdentifier], transfer.statusCode == 0 else { return }
                transfer.failure = "Connection timed out"
                task.cancel()
            }
        }
        transfer.connectTimer = timer
        lock.locked {
            tasks.removeValue(forKey: requestId)?.cancel()
            tasks[requestId] = task
        }
        delegateQueue.addOperation {
            self.transfers[task.taskIdentifier] = transfer
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(max(1, connectionTimeoutMs)), execute: timer)
            task.resume()
        }
    }

    func cancel(_ requestId: String) {
        lock.locked { tasks.removeValue(forKey: requestId) }?.cancel()
    }

    func invalidate() {
        session.invalidateAndCancel()
    }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void)
    {
        guard let transfer = transfers[dataTask.taskIdentifier] else { completionHandler(.cancel); return }
        transfer.connectTimer?.cancel()
        guard let http = response as? HTTPURLResponse else {
            transfer.failure = "Not an HTTP response"; completionHandler(.cancel); return
        }
        transfer.statusCode = http.statusCode
        guard (200 ... 299).contains(http.statusCode) else {
            transfer.failure = "HTTP \(http.statusCode)"; completionHandler(.cancel); return
        }
        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            if let key = key as? String { headers[key] = "\(value)" }
        }
        transfer.headers = headers
        transfer.contentLength = http.expectedContentLength
        do {
            try FileManager.default.createDirectory(at: transfer.destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard FileManager.default.createFile(atPath: transfer.destination.path, contents: nil) else {
                throw GlassesWifiFailure("Could not create \(transfer.destination.lastPathComponent)")
            }
            transfer.file = try FileHandle(forWritingTo: transfer.destination)
        } catch {
            transfer.failure = glassesWifiMessage(error); completionHandler(.cancel); return
        }
        transfer.onBegin(GlassesWifiNetwork.DownloadStart(
            requestId: transfer.requestId, statusCode: transfer.statusCode, contentLength: transfer.contentLength, headers: headers
        ))
        completionHandler(.allow)
    }

    func urlSession(_: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let transfer = transfers[dataTask.taskIdentifier], let file = transfer.file, transfer.failure == nil else { return }
        do {
            try file.write(contentsOf: data)
        } catch {
            transfer.failure = error.localizedDescription
            dataTask.cancel()
            return
        }
        transfer.bytesWritten += Int64(data.count)
        transfer.onProgress(transfer.bytesWritten, transfer.contentLength)
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
        transfer.connectTimer?.cancel()
        try? transfer.file?.close()
        lock.locked {
            if tasks[transfer.requestId] === task { tasks.removeValue(forKey: transfer.requestId) }
        }
        if let message = transfer.failure ?? error?.localizedDescription {
            transfer.completion(.failure(Self.failure(message)))
        } else {
            transfer.completion(.success(GlassesWifiNetwork.Download(
                statusCode: transfer.statusCode, bytesWritten: transfer.bytesWritten, headers: transfer.headers
            )))
        }
    }
}

/// File uploads to the glasses and WebSockets to them.
private final class GlassesWifiConnections: GlassesSessionDelegate, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var uploads: [Int: (Int64, Int64) -> Void] = [:]
    private var requests: [String: URLSessionTask] = [:]
    private var sockets: [String: URLSessionWebSocketTask] = [:]
    private var opening: [Int: (Error?) -> Void] = [:]
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configure(configuration)
        configuration.urlCache = nil
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }()

    func request(requestId: String, url: String, method: String, headers: [String: String], body: String?, timeoutMs: Int,
                 completion: @escaping (Result<(Int, [String: String], Data), GlassesWifiCodedError>) -> Void) {
        let failure = GlassesWifiCodedError(code: "ERR_LOCAL_HTTP", message: "Glasses HTTP request failed")
        guard endpoint != nil, let target = URL(string: url), target.scheme == "http" else {
            completion(.failure(failure)); return
        }
        var request = URLRequest(url: target)
        request.timeoutInterval = TimeInterval(max(1, timeoutMs)) / 1000
        request.httpMethod = method
        request.httpBody = body?.data(using: .utf8)
        headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        guard authorize(&request) else { completion(.failure(failure)); return }
        let task = session.dataTask(with: request) { [weak self] data, response, error in
            self?.lock.locked { _ = self?.requests.removeValue(forKey: requestId) }
            guard error == nil, let http = response as? HTTPURLResponse else { completion(.failure(failure)); return }
            var fields: [String: String] = [:]
            for (key, value) in http.allHeaderFields {
                if let key = key as? String { fields[key] = String(describing: value) }
            }
            completion(.success((http.statusCode, fields, data ?? Data())))
        }
        lock.locked { requests.updateValue(task, forKey: requestId) }?.cancel()
        task.resume()
    }

    /// `range`, when given, is the bytes of `source` the body carries: read into memory, so ranges stay small.
    func upload(requestId: String, url: String, source: String, headers: [String: String], readTimeoutMs: Int,
                range: (offset: Int64, length: Int64)? = nil,
                onProgress: @escaping (Int64, Int64) -> Void,
                completion: @escaping (Result<GlassesWifiNetwork.Upload, GlassesWifiCodedError>) -> Void)
    {
        guard let target = URL(string: url), target.scheme == "http" else {
            completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_UPLOAD", message: "Invalid upload URL"))); return
        }
        var request = URLRequest(url: target)
        request.httpMethod = "POST"
        request.timeoutInterval = TimeInterval(max(1, readTimeoutMs)) / 1000
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        guard authorize(&request) else {
            completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_UPLOAD", message: "Inactive glasses endpoint"))); return
        }
        let answered: @Sendable (Data?, URLResponse?, Error?) -> Void = { [weak self] data, response, error in
            self?.lock.locked { _ = self?.requests.removeValue(forKey: requestId) }
            if let error {
                completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_UPLOAD", message: error.localizedDescription))); return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            completion(.success(GlassesWifiNetwork.Upload(statusCode: status, body: String(data: data ?? Data(), encoding: .utf8) ?? "")))
        }
        let task: URLSessionUploadTask
        if let range {
            let body: Data
            do {
                let file = try FileHandle(forReadingFrom: URL(fileURLWithPath: source))
                defer { try? file.close() }
                try file.seek(toOffset: UInt64(range.offset))
                body = try file.read(upToCount: Int(range.length)) ?? Data()
            } catch {
                completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_UPLOAD", message: error.localizedDescription))); return
            }
            guard body.count == Int(range.length) else {
                completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_UPLOAD", message: "\(source) has no bytes \(range.offset)+\(range.length)")))
                return
            }
            task = session.uploadTask(with: request, from: body, completionHandler: answered)
        } else {
            task = session.uploadTask(with: request, fromFile: URL(fileURLWithPath: source), completionHandler: answered)
        }
        lock.locked {
            requests.removeValue(forKey: requestId)?.cancel()
            requests[requestId] = task
            uploads[task.taskIdentifier] = onProgress
        }
        task.resume()
    }

    func urlSession(_: URLSession, task: URLSessionTask, didSendBodyData _: Int64, totalBytesSent: Int64,
                    totalBytesExpectedToSend: Int64)
    {
        lock.locked { uploads[task.taskIdentifier] }?(totalBytesSent, totalBytesExpectedToSend)
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let pending = lock.locked {
            uploads.removeValue(forKey: task.taskIdentifier)
            return opening.removeValue(forKey: task.taskIdentifier)
        }
        pending?(error ?? URLError(.cannotConnectToHost))
    }

    // An unsolicited frame may precede the pong. Waiting for a ping before reading can then
    // stall forever. The successful upgrade itself is the point from which we can send and read.
    func urlSession(_: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol _: String?) {
        let pending = lock.locked { opening.removeValue(forKey: webSocketTask.taskIdentifier) }
        pending?(nil)
    }

    func cancel(_ requestId: String) {
        lock.locked { requests.removeValue(forKey: requestId) }?.cancel()
    }

    func openSocket(socketId: String, url: String, timeoutMs: Int, onMessage: @escaping (String) -> Void,
                    onData: @escaping (Data) -> Void, onClosed: @escaping (String) -> Void, completion: @escaping (Result<Void, GlassesWifiCodedError>) -> Void)
    {
        guard let target = URL(string: url), target.scheme == "ws" else {
            completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_SOCKET", message: "Invalid socket URL"))); return
        }
        var request = URLRequest(url: target)
        request.timeoutInterval = TimeInterval(max(1, timeoutMs)) / 1000
        guard authorize(&request) else {
            completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_SOCKET", message: "Inactive glasses endpoint"))); return
        }
        let socket = session.webSocketTask(with: request)
        lock.locked {
            sockets.removeValue(forKey: socketId)?.cancel(with: .goingAway, reason: nil)
            sockets[socketId] = socket
            opening[socket.taskIdentifier] = { [weak self] error in
                guard let self else { return }
                if let error {
                    self.drop(socketId, socket)
                    completion(.failure(GlassesWifiCodedError(code: "ERR_LOCAL_SOCKET", message: error.localizedDescription)))
                    return
                }
                completion(.success(()))
                self.receive(socketId, socket, onMessage, onData, onClosed)
            }
        }
        socket.resume()
    }

    private func receive(_ socketId: String, _ socket: URLSessionWebSocketTask, _ onMessage: @escaping (String) -> Void,
                         _ onData: @escaping (Data) -> Void, _ onClosed: @escaping (String) -> Void)
    {
        socket.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success(.string(text)):
                onMessage(text)
                self.receive(socketId, socket, onMessage, onData, onClosed)
            case let .success(.data(data)):
                onData(data)
                self.receive(socketId, socket, onMessage, onData, onClosed)
            case .success:
                self.receive(socketId, socket, onMessage, onData, onClosed)
            case let .failure(error):
                self.drop(socketId, socket)
                onClosed(error.localizedDescription)
            }
        }
    }

    private func drop(_ socketId: String, _ socket: URLSessionWebSocketTask) {
        lock.locked { if sockets[socketId] === socket { _ = sockets.removeValue(forKey: socketId) } }
        socket.cancel(with: .goingAway, reason: nil)
    }

    func socketSend(_ socketId: String, _ text: String) -> Bool {
        guard let socket = lock.locked({ sockets[socketId] }) else { return false }
        socket.send(.string(text)) { error in if error != nil { socket.cancel(with: .goingAway, reason: nil) } }
        return true
    }

    func closeSocket(_ socketId: String) {
        lock.locked { sockets.removeValue(forKey: socketId) }?.cancel(with: .normalClosure, reason: nil)
    }

    func cancelSocket(_ socketId: String) {
        lock.locked { sockets.removeValue(forKey: socketId) }?.cancel()
    }

    func invalidate() {
        session.invalidateAndCancel()
    }
}

private extension NSLock {
    /// `withLock` needs iOS 17.
    func locked<T>(_ body: () throws -> T) rethrows -> T {
        lock(); defer { unlock() }
        return try body()
    }
}
