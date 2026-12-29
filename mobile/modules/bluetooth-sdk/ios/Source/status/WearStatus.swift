import Foundation

/// Whether the glasses are on the person's face, as their wear sensor reports it.
public enum WearState: String, Equatable {
    case worn
    case notWorn = "not_worn"
    /// Not known: no glasses connected, glasses without a wear sensor, no report since connect, or
    /// a report from a sensor that isn't sensing or hasn't settled yet.
    case unknown
}

/// The wear state and when it last changed.
public struct WearStatus: Equatable {
    public let state: WearState
    /// Milliseconds since epoch of the last change of `state`; nil if it never changed.
    public let changedAt: Int64?

    public init(state: WearState, changedAt: Int64?) {
        self.state = state
        self.changedAt = changedAt
    }

    var dictionary: [String: Any] {
        var values: [String: Any] = ["state": state.rawValue]
        if let changedAt { values["changedAt"] = changedAt }
        return values
    }
}

/// What the connected glasses can do with wear detection.
public struct WearSupport: Equatable {
    /// The connected glasses have a wear sensor (Mentra Live and Mentra Live 2).
    public let wearSensor: Bool
    /// The connected glasses take `MentraBluetoothSDK.setUnwornPowerOffTimeout(_:)`.
    public let unwornPowerOffTimeout: Bool

    public init(wearSensor: Bool, unwornPowerOffTimeout: Bool) {
        self.wearSensor = wearSensor
        self.unwornPowerOffTimeout = unwornPowerOffTimeout
    }

    var dictionary: [String: Any] {
        ["wearSensor": wearSensor, "unwornPowerOffTimeout": unwornPowerOffTimeout]
    }
}

/// The wear settings the SDK holds and the glasses report.
public struct WearSettings: Equatable {
    /// The value the SDK holds and sends on every connection (`setWearDetectionEnabled(_:)`).
    public let wearDetectionEnabled: Bool
    /// The value the SDK holds and sends on every connection (`setUnwornPowerOffEnabled(_:)`).
    public let unwornPowerOffEnabled: Bool
    /// The unworn power-off timeout the glasses last reported, in milliseconds; nil if not reported this connection.
    public let unwornPowerOffTimeoutMs: Int?
    public let supported: WearSupport

    public init(wearDetectionEnabled: Bool, unwornPowerOffEnabled: Bool, unwornPowerOffTimeoutMs: Int?, supported: WearSupport) {
        self.wearDetectionEnabled = wearDetectionEnabled
        self.unwornPowerOffEnabled = unwornPowerOffEnabled
        self.unwornPowerOffTimeoutMs = unwornPowerOffTimeoutMs
        self.supported = supported
    }

    var dictionary: [String: Any] {
        var values: [String: Any] = [
            "wearDetectionEnabled": wearDetectionEnabled,
            "unwornPowerOffEnabled": unwornPowerOffEnabled,
            "supported": supported.dictionary,
        ]
        if let unwornPowerOffTimeoutMs { values["unwornPowerOffTimeoutMs"] = unwornPowerOffTimeoutMs }
        return values
    }
}

/// The wear state's one home: the glasses' reports land here, in the `glasses` store, and the
/// public `WearStatus` and `WearSettings` are read from here. What reads or writes the store is
/// on the main actor, as `DeviceStore` is; the parsing helpers are not.
enum WearStore {
    static let stateKey = "wearState"
    static let changedAtKey = "wearStateChangedAt"
    static let sensorKey = "wearSensor"
    /// 0: not reported this connection.
    static let timeoutMsKey = "unwornPowerOffTimeoutMs"
    static let timeoutSupportedKey = "unwornPowerOffTimeoutSupported"
    /// Store keys that are the SDK's own and never part of a glasses status.
    static let internalGlassesKeys = [changedAtKey, sensorKey, timeoutMsKey, timeoutSupportedKey]

    /// Accepted range of the unworn power-off timeout, in milliseconds (one minute to one day).
    static let timeoutMinMs = 60000
    static let timeoutMaxMs = 86_400_000

    /// The state a report says. A sensor that isn't `sensing`, or whose debounce hasn't
    /// `confirmed` a state since boot, says nothing; firmware without those fields is taken at its word.
    static func derive(on: Bool, sensing: Bool?, confirmed: Bool?) -> WearState {
        if sensing == false || confirmed == false { return .unknown }
        return on ? .worn : .notWorn
    }

    /// A JSON flag the glasses may send as a bool, a number or a string.
    static func flag(_ body: [String: Any], _ key: String) -> Bool? {
        guard let value = body[key], !(value is NSNull) else { return nil }
        if let bool = value as? Bool { return bool }
        if let number = value as? NSNumber { return number.intValue != 0 }
        if let string = value as? String { return string == "1" || string.lowercased() == "true" }
        return false
    }

    /// Whether a timeout answer settles a set of `requestedMs`. A read's answer (ok, with the
    /// value held) can come in while a set waits; a refusal or a failure always answers the set.
    static func answersTimeoutSet(_ answer: [String: Any], requestedMs: Int) -> Bool {
        flag(answer, "ok") != true || (answer["ms"] as? NSNumber)?.intValue == requestedMs
    }

    /// Whether `current` is news to a delegate that last saw `previous`: only a change of state is.
    /// `applyState` stores the time of a change before the state, and each store write can reach
    /// the SDK's dispatch, so comparing whole statuses would announce the new time with the old state.
    static func isNewState(_ previous: WearStatus?, _ current: WearStatus) -> Bool {
        guard let previous else { return false }
        return previous.state != current.state
    }

    @MainActor
    static func applyState(_ state: WearState, now: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        let current = (DeviceStore.shared.get("glasses", stateKey) as? String).flatMap(WearState.init(rawValue:)) ?? .unknown
        guard current != state else { return }
        DeviceStore.shared.apply("glasses", changedAtKey, now)
        DeviceStore.shared.apply("glasses", stateKey, state.rawValue)
    }

    /// A wear report: `sr_wrst` on Mentra Live, `worn` on Mentra Live 2.
    @MainActor
    static func applyReport(on: Bool, sensing: Bool?, confirmed: Bool?, timeoutMs: Int?) {
        if let timeoutMs, timeoutMs > 0 { setTimeoutMs(timeoutMs) }
        applyState(derive(on: on, sensing: sensing, confirmed: confirmed))
    }

    @MainActor
    static func setSensor(_ present: Bool) { DeviceStore.shared.apply("glasses", sensorKey, present) }

    @MainActor
    static func setTimeoutSupported(_ supported: Bool) { DeviceStore.shared.apply("glasses", timeoutSupportedKey, supported) }

    @MainActor
    static func setTimeoutMs(_ ms: Int) { DeviceStore.shared.apply("glasses", timeoutMsKey, ms) }

    /// The glasses are gone: nothing about them is known.
    @MainActor
    static func clear() {
        setSensor(false)
        setTimeoutSupported(false)
        setTimeoutMs(0)
        applyState(.unknown)
    }

    @MainActor
    static func status() -> WearStatus {
        let state = (DeviceStore.shared.get("glasses", stateKey) as? String).flatMap(WearState.init(rawValue:)) ?? .unknown
        let changedAt = (DeviceStore.shared.get("glasses", changedAtKey) as? NSNumber)?.int64Value ?? 0
        return WearStatus(state: state, changedAt: changedAt > 0 ? changedAt : nil)
    }

    @MainActor
    static func settings() -> WearSettings {
        let timeoutMs = (DeviceStore.shared.get("glasses", timeoutMsKey) as? NSNumber)?.intValue ?? 0
        return WearSettings(
            wearDetectionEnabled: DeviceStore.shared.get("bluetooth", "wear_detection_enabled") as? Bool
                ?? BluetoothSdkDefaults.wearDetectionEnabled,
            unwornPowerOffEnabled: DeviceStore.shared.get("bluetooth", "unworn_power_off_enabled") as? Bool
                ?? BluetoothSdkDefaults.unwornPowerOffEnabled,
            unwornPowerOffTimeoutMs: timeoutMs > 0 ? timeoutMs : nil,
            supported: WearSupport(
                wearSensor: DeviceStore.shared.get("glasses", sensorKey) as? Bool ?? false,
                unwornPowerOffTimeout: DeviceStore.shared.get("glasses", timeoutSupportedKey) as? Bool ?? false
            )
        )
    }
}
