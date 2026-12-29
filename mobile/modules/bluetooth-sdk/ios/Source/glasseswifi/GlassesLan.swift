import CryptoKit
import Foundation
import Network
import Security

/// Paired Bluetooth supplies the peer, per-session certificate pin and bearer credential.
/// Consumers receive only a non-resolving name. A URL retained across a restore cannot
/// accidentally send a request to an old DHCP address, even outside the SDK.
struct GlassesLanEndpoint {
    let gateway: String
    let address: String
    private let token: String
    private let fingerprint: String

    init?(_ status: [String: Any], id: String) {
        guard status["request_id"] as? String == id, status["state"] as? String == "ready" else { return nil }
        self.init(reply: status, id: id)
    }

    /// Live 2 matches the reply by envelope id. The lease id identifies the listener to stop.
    init?(reply status: [String: Any], id: String) {
        guard status["port"] as? Int == 8090, let address = status["address"] as? String,
              HotspotAddressPolicy.isPrivate(address),
              HotspotAddressPolicy.ipv4(address)?.map(String.init).joined(separator: ".") == address,
              let token = status["token"] as? String, let fingerprint = status["certificate_sha256"] as? String,
              [token, fingerprint].allSatisfy({ $0.utf8.count == 64 && $0.allSatisfy { $0.isHexDigit && !$0.isUppercase } })
        else { return nil }
        self.address = address
        self.token = token
        self.fingerprint = fingerprint
        gateway = "mentra-\(id).invalid"
    }

    func matches(_ der: Data) -> Bool {
        SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined() == fingerprint
    }

    func authorize(_ request: inout URLRequest) -> Bool {
        guard let url = request.url, var target = URLComponents(url: url, resolvingAgainstBaseURL: false),
              target.host == gateway, target.port == 8089, target.user == nil, target.password == nil,
              target.scheme == "http" || target.scheme == "ws" else { return false }
        target.host = address
        target.port = 8090
        target.scheme = target.scheme == "ws" ? "wss" : "https"
        guard let secured = target.url else { return false }
        request.url = secured
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return true
    }
}

/// Use a distinct session for each lease. Never reuse TLS connections or credentials across pairs.
class GlassesSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let endpoint: GlassesLanEndpoint?

    init(endpoint: GlassesLanEndpoint?) { self.endpoint = endpoint }

    func configure(_ config: URLSessionConfiguration) {
        guard endpoint != nil else { return }
        config.allowsCellularAccess = false
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
    }

    func authorize(_ request: inout URLRequest) -> Bool {
        if let endpoint { return endpoint.authorize(&request) }
        return request.url?.host?.hasSuffix(".invalid") != true
    }

    func urlSession(_: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void)
    {
        guard let endpoint else { completionHandler(.performDefaultHandling, nil); return }
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == endpoint.address, space.port == 8090, let trust = space.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              endpoint.matches(SecCertificateCopyData(leaf) as Data)
        else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void)
    {
        completionHandler(endpoint == nil ? request : nil)
    }
}

/// Only a TCP path over existing Wi-Fi may reach the glasses. A blocked local-network
/// permission is distinct from an unreachable peer: don't respond by asking to switch Wi-Fi.
private final class LanPathProbe: @unchecked Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "com.mentra.bluetoothsdk.lan-probe")
    private var reply: CheckedContinuation<String?, Error>?
    private var denied = false

    init(address: String) {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .wifi
        connection = NWConnection(host: NWEndpoint.Host(address), port: 8090, using: parameters)
    }

    func localAddress() async throws -> String? {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    self.reply = continuation
                    self.connection.stateUpdateHandler = { [weak self] state in
                        guard let self else { return }
                        if self.connection.currentPath?.unsatisfiedReason == .localNetworkDenied { self.denied = true }
                        switch state {
                        case .ready:
                            self.denied = false
                            guard case let .hostPort(.ipv4(ip), _) = self.connection.currentPath?.localEndpoint else {
                                self.finish(.success(nil)); return
                            }
                            self.finish(.success(ip.debugDescription))
                        case .failed, .cancelled: self.finish(.success(nil))
                        default: break
                        }
                    }
                    self.connection.pathUpdateHandler = { [weak self] path in
                        if path.unsatisfiedReason == .localNetworkDenied { self?.denied = true }
                    }
                    self.connection.start(queue: self.queue)
                    self.queue.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                        guard let self, self.reply != nil else { return }
                        // iOS uses localNetworkDenied while asking for consent, too.
                        if self.denied {
                            self.queue.asyncAfter(deadline: .now() + 15) { [weak self] in self?.finish(.success(nil)) }
                        } else { self.finish(.success(nil)) }
                    }
                }
            }
        } onCancel: {
            self.queue.async { self.finish(.failure(CancellationError())) }
        }
    }

    private func finish(_ result: Result<String?, Error>) {
        guard let reply else { return }
        self.reply = nil
        let denied = self.denied || connection.currentPath?.unsatisfiedReason == .localNetworkDenied
        connection.cancel()
        if denied {
            reply.resume(throwing: GlassesWifiCodedError(code: "WIFI_PERMISSION_DENIED", message: "Allow Local Network access to connect to the glasses"))
        } else {
            reply.resume(with: result)
        }
    }
}

/// The link can be ready before the version reply. Wait only while support is unknown.
/// A late version reply still applies to the next hold after a timeout.
@MainActor
final class GlassesLanCapability {
    private var reported: Bool?
    private var reply = GlassesWifiDeferred<Void>()

    func report(_ supported: Bool) {
        reported = supported
        reply.complete()
    }

    func reset() {
        reply.complete(.failure(CancellationError()))
        reported = nil
        reply = GlassesWifiDeferred<Void>()
    }

    func supported(timeoutNs: UInt64 = 3_000_000_000, requireVersion: Bool = false) async throws -> Bool {
        if let reported { return reported }
        let current = reply
        let timeout = Task {
            try await Task.sleep(nanoseconds: timeoutNs)
            current.complete()
        }
        defer { timeout.cancel() }
        try await current.value()
        guard current === reply else { throw CancellationError() }
        // A timed-out wait may skip the LAN probe, but cannot identify pre-LAN firmware.
        if requireVersion, reported == nil {
            throw BluetoothSdkError(code: "glasses_not_ready", message: "Waiting for the glasses software version.")
        }
        return reported == true
    }
}

/// One lease on the station listener. Closing it never changes either device's Wi-Fi association.
@MainActor
final class GlassesLanLease {
    private let id = UUID().uuidString.lowercased()
    private weak var glasses: MentraLiveBase?
    private var refresh: Task<Void, Never>?
    private var waiting: CheckedContinuation<GlassesLanEndpoint?, Never>?
    private var closed = false
    private(set) var initialHealth: GlassesWifiNetwork.LanHealth = .unreachable

    init(glasses: MentraLiveBase) { self.glasses = glasses }

    func start(network: GlassesWifiNetwork, mode: GlassesWifiNetwork.LanProbe, lost: @escaping @MainActor () -> Void) async throws -> GlassesWifiBinding? {
        let endpoint = await withTaskCancellationHandler {
            await requestEndpoint()
        } onCancel: { Task { @MainActor in self.close() } }
        try Task.checkCancellation()
        guard let endpoint, !closed, let local = try await LanPathProbe(address: endpoint.address).localAddress(), !closed else { return nil }
        try Task.checkCancellation()
        initialHealth = await network.probe(endpoint, mode: mode)
        try Task.checkCancellation()
        guard initialHealth.accepts(mode), !closed else { return nil }
        network.useLan(endpoint)
        LocalRtcSignaling.setLan((local, endpoint.address))
        refresh = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
                guard let self, !self.closed else { return }
                let health = await network.probe(endpoint, mode: .renewal)
                guard !self.closed else { return }
                if case .unreachable = health { lost(); return }
            }
        }
        return GlassesWifiBinding(ssid: "", password: "", gateway: endpoint.gateway, phoneIpv4: local, kind: .lan)
    }

    private func requestEndpoint() async -> GlassesLanEndpoint? {
        guard !closed, let glasses else { return nil }
        if let live = glasses as? MentraLive2 {
            guard let reply = try? await live.requestAsg(.wifiLanStart, ["lease_id": id], timeoutMs: 3000) else { return nil }
            return GlassesLanEndpoint(reply: reply, id: id)
        }

        // Only Live 1 needs a timer and a matching wifi_lan_status event.
        let timeout = Task {
            try await Task.sleep(nanoseconds: 3_000_000_000)
            answer(nil)
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { reply in
            waiting = reply
            glasses.lanStatus = { [weak self] status in
                guard let self, status["request_id"] as? String == self.id else { return }
                self.answer(GlassesLanEndpoint(status, id: self.id))
            }
            send(.wifiLanStart)
        }
    }

    private func answer(_ value: GlassesLanEndpoint?) {
        waiting?.resume(returning: value)
        waiting = nil
    }

    private func send(_ type: MessageType) {
        glasses?.sendAsgMessage(["type": type.rawValue, "request_id": id], as: type)
    }

    func close() {
        guard !closed else { return }
        closed = true
        refresh?.cancel()
        answer(nil)
        if let live = glasses as? MentraLive2 {
            _ = live.requestLive2(Nodes.asg, .wifiLanStop, ["lease_id": id]) { _ in }
        } else {
            glasses?.lanStatus = nil
            send(.wifiLanStop)
        }
    }
}
