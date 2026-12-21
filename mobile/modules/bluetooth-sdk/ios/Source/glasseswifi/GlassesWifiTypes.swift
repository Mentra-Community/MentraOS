import Foundation

/// The radio of the glasses Wi-Fi link.
public enum GlassesWifiKind: String, Sendable {
    case hotspot
    case lan
    case wifiDirect = "wifi_direct"
}

/// Who connects to whom over the link: `incomingServer` when the glasses connect to the phone (OTA, video).
public enum GlassesWifiPurpose: String, Sendable {
    case outgoingClient = "outgoing-client"
    case incomingServer = "incoming-server"

    public static func fromWire(_ value: String?) -> GlassesWifiPurpose {
        value.flatMap(GlassesWifiPurpose.init(rawValue:)) ?? .outgoingClient
    }
}

/// The link as it is up: the glasses' network, and where the glasses and the phone are on it.
public struct GlassesWifiBinding: Equatable, Sendable {
    public let ssid: String
    /// The hotspot's password; empty for Wi-Fi Direct and LAN.
    public let password: String
    /// The glasses' endpoint. On LAN this is a session alias for use through the SDK's network APIs.
    public let gateway: String
    /// The phone's address on the link, when the join reports it.
    public let phoneIpv4: String?
    public let frequency: Int?
    public let kind: GlassesWifiKind

    public init(ssid: String, password: String, gateway: String, phoneIpv4: String? = nil, frequency: Int? = nil,
                kind: GlassesWifiKind = .hotspot)
    {
        self.ssid = ssid
        self.password = password
        self.gateway = gateway
        self.phoneIpv4 = phoneIpv4
        self.frequency = frequency
        self.kind = kind
    }

    public func toMap() -> [String: Any] {
        var map: [String: Any] = ["ssid": ssid, "password": password, "gateway": gateway, "kind": kind.rawValue]
        if let phoneIpv4 { map["phoneIpv4"] = phoneIpv4 }
        if let frequency { map["frequency"] = frequency }
        return map
    }
}

/// What a holder hears about the link it holds.
public enum GlassesWifiEvent: Sendable {
    /// The link went down; it ends at `deadlineAt` (ms, the service's clock) unless the glasses are back.
    case lost(reason: String, deadlineAt: Int64)
    case restored(GlassesWifiBinding)
    case ended(reason: String)
}

/// Bringing the link up failed: the glasses did not enable it (`.enable`), or the phone did not join it.
public struct GlassesWifiError: LocalizedError, Sendable {
    public enum Stage: String, Sendable {
        case enable
        case join
    }

    public let stage: Stage
    /// The join's code, e.g. `SOFTAP_UNAVAILABLE`, when it has one.
    public let code: String?
    public let message: String

    public init(stage: Stage, code: String?, message: String) {
        self.stage = stage
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }

    static func of(_ stage: Stage, _ cause: Error) -> GlassesWifiError {
        if let wifi = cause as? GlassesWifiError { return wifi }
        return GlassesWifiError(stage: stage, code: (cause as? GlassesWifiCodedError)?.code, message: glassesWifiMessage(cause))
    }
}

/// A failure with a code from below the service: a join or a glasses command.
public struct GlassesWifiCodedError: LocalizedError, Sendable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// A hold given back before the link came up, or a bring-up nobody wants any more.
public struct GlassesWifiCancelled: LocalizedError, Sendable {
    public let message = "Glasses Wi-Fi hold cancelled"
    public init() {}
    public var errorDescription: String? { message }
}

/// A failure the service or a platform describes in words only.
public struct GlassesWifiFailure: LocalizedError, Sendable {
    public let message: String
    public init(_ message: String) {
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// A Wi-Fi Direct join that failed while someone held the link, whichever feature it was for.
public struct WifiDirectJoinFailure: Sendable {
    public let error: GlassesWifiError
    public let consumers: [String]
}

public struct GlassesWifiHoldOptions {
    /// Who holds it, for logs and failure reports.
    public let consumer: String
    public let purpose: GlassesWifiPurpose
    /// Runs once the glasses report their hotspot and before the first join, e.g. an explanation.
    public let beforeJoin: (@MainActor (String) async throws -> Void)?
    /// The join waited a few seconds for Local Network access, which may have been denied.
    public let onPermissionRequired: (@MainActor (String) -> Void)?
    /// Narration for a consumer that shows its steps.
    public let report: (@MainActor (String) -> Void)?
    /// This holder needs the phone's own internet while it holds the link (a call, a live stream to
    /// the cloud). A bring-up for it never joins the glasses' hotspot when that would leave the
    /// phone with no internet at all: it fails with `HOTSPOT_LEAVES_NO_INTERNET` instead.
    public let needsPhoneInternet: Bool

    public init(
        consumer: String,
        purpose: GlassesWifiPurpose = .outgoingClient,
        beforeJoin: (@MainActor (String) async throws -> Void)? = nil,
        onPermissionRequired: (@MainActor (String) -> Void)? = nil,
        report: (@MainActor (String) -> Void)? = nil,
        needsPhoneInternet: Bool = false
    ) {
        self.consumer = consumer
        self.purpose = purpose
        self.beforeJoin = beforeJoin
        self.onPermissionRequired = onPermissionRequired
        self.report = report
        self.needsPhoneInternet = needsPhoneInternet
    }
}

/// A hold of the link.
@MainActor
public protocol GlassesWifiHold: AnyObject {
    /// The link as it is now; after a loss, the last one until it is restored.
    var binding: GlassesWifiBinding { get }

    /// Hear the link go down, come back or end. Returns a remover.
    @discardableResult
    func addListener(_ listener: @escaping @MainActor (GlassesWifiEvent) -> Void) -> () -> Void

    /// The binding once the link is up: now, or when it is restored. Throws when it ends.
    func ready() async throws -> GlassesWifiBinding

    /// Idempotent. The link goes down `GlassesWifiService.releaseLingerMs` after nobody holds it.
    func release() async
}

/// The words of an error, as the Kotlin port's `message`.
func glassesWifiMessage(_ error: Error) -> String {
    switch error {
    case let error as GlassesWifiError: return error.message
    case let error as GlassesWifiCodedError: return error.message
    case let error as GlassesWifiFailure: return error.message
    case let error as GlassesWifiCancelled: return error.message
    case let error as HotspotError: return error.message
    default: return error.localizedDescription
    }
}
