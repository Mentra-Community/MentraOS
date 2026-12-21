import Foundation

/// The glasses' answer to a hotspot command.
public struct GlassesWifiHotspot: Equatable, Sendable {
    public let state: String
    public let ssid: String?
    public let password: String?
    public let localIp: String?
    public let frequency: Int?

    public init(state: String, ssid: String? = nil, password: String? = nil, localIp: String? = nil, frequency: Int? = nil) {
        self.state = state
        self.ssid = ssid
        self.password = password
        self.localIp = localIp
        self.frequency = frequency
    }

    public var enabled: Bool { state == "enabled" }
}

public struct GlassesWifiLinkChoice: Sendable {
    public let kind: GlassesWifiKind
    public let reason: String
    public init(kind: GlassesWifiKind, reason: String) {
        self.kind = kind
        self.reason = reason
    }
}

public struct GlassesWifiDirectJoin: Sendable {
    public let ssid: String
    public let localAddress: String?
    public let gateway: String?
    public init(ssid: String, localAddress: String?, gateway: String?) {
        self.ssid = ssid
        self.localAddress = localAddress
        self.gateway = gateway
    }
}

/// The glasses' Bluetooth connection.
public struct GlassesWifiGlassesLink: Equatable, Sendable {
    public let connected: Bool
    public let ready: Bool
    public init(connected: Bool, ready: Bool) {
        self.connected = connected
        self.ready = ready
    }
}

/// What the glasses Wi-Fi service needs from the phone and the glasses: their hotspot command,
/// the phone's joins and its network state. The SDK's own implementation is
/// `AppleGlassesWifiPlatform`; the shared test cases use a scripted one.
@MainActor
public protocol GlassesWifiPlatform: AnyObject {
    /// Whether the permission every join needs is granted.
    func wifiPermissionGranted() async -> Bool

    /// Whether the phone's Wi-Fi is on: with it off, the phone can join neither of the glasses' networks.
    func phoneWifiEnabled() async -> Bool

    /// Wi-Fi Direct when the glasses advertise it and the phone can hold a group, else their hotspot.
    func chooseLink() async -> GlassesWifiLinkChoice

    /// Probe the paired glasses on the current Wi-Fi. Nil means unavailable and cleaned up.
    /// A denial or cancellation must throw so that the service does not start a hotspot.
    func tryLan(purpose: GlassesWifiPurpose) async throws -> GlassesWifiBinding?

    /// Whether the OS reports the phone's own internet now.
    func phoneHasInternet() async -> Bool

    /// Whether joining the glasses' hotspot now would leave the phone with no internet: its
    /// internet rides the Wi-Fi the join takes over, and nothing else (cellular, a cable) can carry it.
    func hotspotLeavesNoInternet() async -> Bool

    /// Whether it does within `timeoutMs`; at once when it already does.
    func awaitPhoneInternet(timeoutMs: Int64) async -> Bool

    /// Sends the glasses a hotspot command. A failure carries the SDK's code as a `GlassesWifiCodedError`.
    func setHotspot(enabled: Bool, forOta: Bool) async throws -> GlassesWifiHotspot

    /// Joins the glasses' hotspot; returns the phone's address on it, when the platform reports it.
    func joinHotspot(
        ssid: String,
        password: String,
        gateway: String?,
        frequency: Int?,
        purpose: GlassesWifiPurpose,
        onPermissionRequired: @escaping @MainActor (String) -> Void
    ) async throws -> String?

    /// Asks the glasses for their Wi-Fi Direct group over Bluetooth and joins it.
    func joinWifiDirect(purpose: GlassesWifiPurpose) async throws -> GlassesWifiDirectJoin

    /// Leaves whatever the phone joined, or stops a join in progress; starts at once and calls
    /// `done` when the phone has left, with the error when it could not.
    func leave(_ done: @escaping @MainActor (Error?) -> Void)

    /// The glasses' Bluetooth connection now.
    func glassesLink() -> GlassesWifiGlassesLink
}

public extension GlassesWifiPlatform {
    func tryLan(purpose _: GlassesWifiPurpose) async throws -> GlassesWifiBinding? { nil }
}

/// The service's time: the clock its deadlines read and its waits.
@MainActor
public protocol GlassesWifiClock: AnyObject {
    /// Milliseconds.
    func now() -> Int64
    /// Throws `CancellationError` when the task waiting is cancelled.
    func sleep(ms: Int64) async throws
}

/// The wall clock.
@MainActor
public final class GlassesWifiSystemClock: GlassesWifiClock {
    public init() {}
    public func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    public func sleep(ms: Int64) async throws {
        try await Task.sleep(nanoseconds: UInt64(max(0, ms)) * 1_000_000)
    }
}
