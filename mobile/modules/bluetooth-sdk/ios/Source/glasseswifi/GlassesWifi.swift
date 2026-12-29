import Foundation

/// The glasses Wi-Fi link, owned by the SDK: hold it, and reach the glasses over it through
/// `network`. One per `MentraBluetoothSDK`, as `sdk.glassesWifi`.
///
/// ```swift
/// let hold = try await sdk.glassesWifi.hold(consumer: "my-app")
/// sdk.glassesWifi.network.download(requestId: "1", url: "http://\(hold.binding.gateway):8089/…", …)
/// await hold.release()
/// ```
@MainActor
public final class GlassesWifi {
    private let service: GlassesWifiService
    private let platform: AppleGlassesWifiPlatform
    /// Downloads, uploads and sockets to the glasses over the link.
    public let network = GlassesWifiNetwork()

    init(sdk: MentraBluetoothSDK) {
        platform = AppleGlassesWifiPlatform(sdk: sdk, network: network)
        service = GlassesWifiService(platform: platform)
        platform.onLost = { [weak service] reason in service?.onNetworkLost(reason) }
    }

    #if os(macOS) && DEBUG
    /// The native lab must never start a hotspot, even on a later automatic reconnect.
    func requireLanForBenchmark() { platform.lanOnly = true }
    var benchmarkProbe: GlassesWifiNetwork.LanHealth? { platform.lease?.initialHealth }
    #endif

    /// The link as it is now, whoever holds it, or nil when it is down.
    public var link: GlassesWifiBinding? { service.link }

    /// Hold the glasses Wi-Fi link, bringing it up if nobody holds it yet. Cancelling the calling
    /// task gives the hold back.
    public func hold(_ options: GlassesWifiHoldOptions) async throws -> GlassesWifiHold {
        try await service.hold(options)
    }

    public func hold(consumer: String) async throws -> GlassesWifiHold {
        try await service.hold(GlassesWifiHoldOptions(consumer: consumer))
    }

    /// Hold the link only if someone else holds it up now; nil otherwise.
    public func holdIfUp(consumer: String) async throws -> GlassesWifiHold? {
        try await service.holdIfUp(consumer)
    }

    /// Hear the link go up and down, whoever holds it. Returns a remover.
    @discardableResult
    public func addLinkListener(_ listener: @escaping @MainActor (GlassesWifiBinding?) -> Void) -> () -> Void {
        service.addLinkListener(listener)
    }

    /// Hear every Wi-Fi Direct join that fails while the link is held. Returns a remover.
    @discardableResult
    public func addWifiDirectJoinFailureListener(_ listener: @escaping @MainActor (WifiDirectJoinFailure) -> Void) -> () -> Void {
        service.addWifiDirectJoinFailureListener(listener)
    }

    /// Whether the OS reports the phone's own internet now, beside the glasses' Wi-Fi.
    public func phoneHasInternet() async -> Bool {
        await platform.phoneHasInternet()
    }

    /// Whether it does within `timeoutMs`; at once when it already does.
    public func awaitPhoneInternet(timeoutMs: Int64) async -> Bool {
        await platform.awaitPhoneInternet(timeoutMs: timeoutMs)
    }

    // Inputs from the SDK.

    func onGlassesChanged(_ glasses: GlassesRuntimeState) {
        service.onGlassesLink(GlassesWifiGlassesLink(connected: glasses.connected, ready: glasses.ready))
    }

    func onHotspotStatus(_ event: HotspotStatusEvent) {
        if case .enabled = event.status {
            service.onHotspotReport("enabled")
        } else {
            service.onHotspotReport("disabled")
        }
    }

    func close() {
        service.close()
        network.invalidate()
        platform.close()
    }
}

/// The phone and glasses as the service sees them on Apple platforms: the glasses' hotspot
/// through the SDK, and the one join through `GlassesHotspotNetwork.shared`. iOS has no Wi-Fi
/// Direct, and asks for Local Network access during the join itself.
@MainActor
final class AppleGlassesWifiPlatform: GlassesWifiPlatform {
    private weak var sdk: MentraBluetoothSDK?
    private let network: GlassesWifiNetwork
    fileprivate var lease: GlassesLanLease?
    /// Whether the phone's Wi-Fi is the glasses' now, joined or joining.
    private var onGlassesWifi = false
    var onLost: ((String) -> Void)?
    // Set for this launch only by the lab. An ordinary iOS app on Mac follows the same policy as an iPhone.
    fileprivate var lanOnly = isLanOnlyLab(isIOSAppOnMac: ProcessInfo.processInfo.isiOSAppOnMac,
                                           environment: ProcessInfo.processInfo.environment)

    static func isLanOnlyLab(isIOSAppOnMac: Bool, environment: [String: String]) -> Bool {
        isIOSAppOnMac && environment["MENTRA_LAB_LAN_ONLY"] == "1"
    }

    init(sdk: MentraBluetoothSDK, network: GlassesWifiNetwork) {
        self.network = network
        self.sdk = sdk
        // Watch the path from the start, so the first question has an answer.
        _ = PhoneInternetPath.shared
    }

    func wifiPermissionGranted() async -> Bool { true }

    /// iOS does not tell apps whether Wi-Fi is on; a join with it off fails and says so.
    func phoneWifiEnabled() async -> Bool { true }

    func chooseLink() async -> GlassesWifiLinkChoice {
        GlassesWifiLinkChoice(kind: .hotspot, reason: "No Wi-Fi Direct on iOS, check shared LAN before hotspot")
    }

    func phoneHasInternet() async -> Bool {
        PhoneInternetPath.shared.hasInternet(onGlassesWifi: onGlassesWifi)
    }

    func hotspotLeavesNoInternet() async -> Bool {
        // Already on the glasses' Wi-Fi: the join takes nothing more.
        guard !onGlassesWifi else { return false }
        return !PhoneInternetPath.shared.keepsInternetOffWifi()
    }

    func awaitPhoneInternet(timeoutMs: Int64) async -> Bool {
        await PhoneInternetPath.shared.waitForInternet(onGlassesWifi: onGlassesWifi, timeoutMs: Int(timeoutMs))
    }

    func setHotspot(enabled: Bool, forOta: Bool) async throws -> GlassesWifiHotspot {
        guard !lanOnly else { throw GlassesWifiFailure("LAN unavailable; this lab run does not allow a hotspot") }
        guard let sdk else { throw GlassesWifiCodedError(code: "sdk_closed", message: "Bluetooth SDK is closed.") }
        let event: HotspotStatusEvent
        do {
            event = try await sdk.setHotspotState(enabled: enabled, allowLegacyOta: forOta)
        } catch let error as BluetoothSdkError {
            throw GlassesWifiCodedError(code: error.code, message: error.message)
        }
        switch event.status {
        case .disabled:
            return GlassesWifiHotspot(state: "disabled")
        case let .enabled(ssid, password, localIp, frequency):
            return GlassesWifiHotspot(state: "enabled", ssid: ssid, password: password, localIp: localIp, frequency: frequency)
        }
    }

    func joinHotspot(
        ssid: String, password: String, gateway: String?, frequency: Int?, purpose: GlassesWifiPurpose,
        onPermissionRequired: @escaping @MainActor (String) -> Void
    ) async throws -> String? {
        #if os(iOS)
            onGlassesWifi = true
            let network = GlassesHotspotNetwork.shared
            // The join waits while Local Network access is pending or denied; the holder explains it.
            network.onPermissionRequired = { answer in
                DispatchQueue.main.async { MainActor.assumeIsolated { onPermissionRequired(answer) } }
            }
            network.onLost = { [weak self] reason in
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.onLost?(reason) } }
            }
            let access: HotspotAccessPurpose = purpose == .incomingServer ? .incomingServer : .outgoingClient
            return try await withCheckedThrowingContinuation { continuation in
                network.join(ssid: ssid, passphrase: password, gateway: gateway, frequency: frequency, purpose: access) { result in
                    switch result {
                    case let .success(address): continuation.resume(returning: address)
                    case let .failure(error):
                        let failure = HotspotJoinFailure(error)
                        continuation.resume(throwing: GlassesWifiCodedError(code: failure.code, message: failure.message))
                    }
                }
            }
        #else
            throw GlassesWifiFailure("Joining the glasses hotspot needs iOS")
        #endif
    }

    func tryLan(purpose: GlassesWifiPurpose) async throws -> GlassesWifiBinding? {
        guard purpose == .outgoingClient, let glasses = DeviceManager.shared.sgc as? MentraLiveBase,
              glasses.connectionState == ConnTypes.CONNECTED,
              try await glasses.wifiLanCapability.supported() else { return nil }
        try Task.checkCancellation()
        guard (DeviceManager.shared.sgc as? MentraLiveBase) === glasses, glasses.connectionState == ConnTypes.CONNECTED else { throw CancellationError() }
        let attempt = GlassesLanLease(glasses: glasses)
        lease = attempt
        var adopted = false
        defer { if !adopted, lease === attempt { leaveLan() } }
        let link = try await attempt.start(network: network, mode: lanOnly ? .lab : .selection) { [weak self] in
            self?.onLost?("The glasses stopped answering on the local network")
        }
        try Task.checkCancellation()
        guard lease === attempt else { throw CancellationError() }
        adopted = link != nil
        return link
    }

    private func leaveLan() {
        guard let lease else { return }
        self.lease = nil
        network.useLan(nil)
        LocalRtcSignaling.setLan(nil)
        lease.close()
    }

    func joinWifiDirect(purpose _: GlassesWifiPurpose) async throws -> GlassesWifiDirectJoin {
        throw GlassesWifiFailure("Wi-Fi Direct needs Android")
    }

    func leave(_ done: @escaping @MainActor (Error?) -> Void) {
        if lease != nil { leaveLan(); done(nil); return }
        guard onGlassesWifi else { done(nil); return }
        #if os(iOS)
            GlassesHotspotNetwork.shared.leave { result in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        if case .success = result { self.onGlassesWifi = false }
                        if case let .failure(error) = result { done(error) } else { done(nil) }
                    }
                }
            }
        #else
            done(nil)
        #endif
    }

    func glassesLink() -> GlassesWifiGlassesLink {
        guard let glasses = sdk?.glasses else { return GlassesWifiGlassesLink(connected: false, ready: false) }
        return GlassesWifiGlassesLink(connected: glasses.connected, ready: glasses.ready)
    }

    func close() {
        leaveLan()
        #if os(iOS)
            guard onGlassesWifi else { return }
            GlassesHotspotNetwork.shared.leave { _ in }
        #endif
    }
}
