import Foundation

public struct MentraBluetoothSDKConfiguration {
    public static let `default` = MentraBluetoothSDKConfiguration()

    public let analytics: BluetoothSdkAnalyticsConfiguration

    public init(analytics: BluetoothSdkAnalyticsConfiguration = BluetoothSdkAnalyticsConfiguration()) {
        self.analytics = analytics
    }
}

public enum DeviceModel: String {
    case g1
    case g2
    case mentraLive
    case mentraNex
    case mach1
    case z100
    case frame
    case nimo
    case ar99
    case simulated
    case r1
    /// A future Mentra product. Not the Mentra Live implementation and not pairable.
    case unsupported

    public var deviceType: String {
        switch self {
        case .g1:
            DeviceTypes.G1
        case .g2:
            DeviceTypes.G2
        case .mentraLive:
            DeviceTypes.LIVE
        case .unsupported:
            DeviceTypes.UNSUPPORTED
        case .mentraNex:
            DeviceTypes.NEX
        case .mach1:
            DeviceTypes.MACH1
        case .z100:
            DeviceTypes.Z100
        case .frame:
            DeviceTypes.FRAME
        case .nimo:
            DeviceTypes.NIMO
        case .ar99:
            DeviceTypes.AR99
        case .simulated:
            DeviceTypes.SIMULATED
        case .r1:
            ControllerTypes.R1
        }
    }

    public static func fromDeviceType(_ deviceType: String?) -> DeviceModel {
        switch deviceType {
        case DeviceTypes.G1:
            .g1
        case DeviceTypes.G2:
            .g2
        case DeviceTypes.LIVE, DeviceTypes.LIVE_2:
            .mentraLive
        case DeviceTypes.UNSUPPORTED:
            .unsupported
        case DeviceTypes.NEX:
            .mentraNex
        case DeviceTypes.MACH1:
            .mach1
        case DeviceTypes.Z100:
            .z100
        case DeviceTypes.FRAME:
            .frame
        case DeviceTypes.NIMO:
            .nimo
        case DeviceTypes.AR99:
            .ar99
        case DeviceTypes.SIMULATED:
            .simulated
        case ControllerTypes.R1:
            .r1
        default:
            .mentraLive
        }
    }
}

public struct Device: Identifiable, Equatable, CustomStringConvertible {
    public let model: DeviceModel
    public let name: String
    /// CoreBluetooth identifier when available.
    public let identifier: String?
    public let projectName: String?
    public let rssi: Int?
    /// Stable app-facing scan-result key. Do not parse; use typed fields instead.
    public let id: String
    public let pairingMode: Bool?
    public let pairingCode: String?
    public let securePairingCapable: Bool?
    /// The product string discovery resolved. Live 2 shares the Mentra Live implementation
    /// (`model` stays `.mentraLive`) but this stays "Mentra Live 2".
    public let productName: String

    public init(
        model: DeviceModel,
        name: String,
        identifier: String? = nil,
        projectName: String? = nil,
        rssi: Int? = nil,
        id: String? = nil,
        pairingMode: Bool? = nil,
        pairingCode: String? = nil,
        securePairingCapable: Bool? = nil,
        productName: String? = nil
    ) {
        self.model = model
        self.name = name
        self.identifier = identifier
        self.projectName = projectName
        self.rssi = rssi
        self.id = id ?? identifier.flatMap { $0.isEmpty ? nil : $0 } ?? "\(model.deviceType):\(name)"
        self.pairingMode = pairingMode
        self.pairingCode = pairingCode
        self.securePairingCapable = securePairingCapable
        self.productName = productName ?? model.deviceType
    }

    public var description: String {
        "Device(model: \(model), name: \(name))"
    }

    var dictionary: [String: Any] {
        var values: [String: Any] = [
            "id": id,
            "model": productName,
            "name": name,
        ]
        if let identifier, !identifier.isEmpty {
            values["address"] = identifier
        }
        if let projectName, !projectName.isEmpty {
            values["projectName"] = projectName
        }
        if let rssi {
            values["rssi"] = rssi
        }
        if let pairingMode {
            values["pairingMode"] = pairingMode
        }
        if let pairingCode, !pairingCode.isEmpty {
            values["pairingCode"] = pairingCode
        }
        if let securePairingCapable {
            values["securePairingCapable"] = securePairingCapable
        }
        return values
    }

    init?(values: [String: Any]) {
        guard let model = stringValue(values, "model") else { return nil }
        guard let name = stringValue(values, "name") else { return nil }
        let identifier = stringValue(values, "address").flatMap { $0.isEmpty ? nil : $0 }
        let projectName = stringValue(values, "projectName").flatMap { $0.isEmpty ? nil : $0 }
        let rssi = intValue(values["rssi"])
        self.init(
            model: DeviceModel.fromDeviceType(model),
            name: name,
            identifier: identifier,
            projectName: projectName,
            rssi: rssi,
            id: stringValue(values, "id"),
            pairingMode: boolValue(values, "pairingMode"),
            pairingCode: stringValue(values, "pairingCode").flatMap { $0.isEmpty ? nil : $0 },
            securePairingCapable: boolValue(values, "securePairingCapable"),
            productName: model
        )
    }
}

public struct ConnectOptions {
    public let saveAsDefault: Bool
    public let cancelExistingConnectionAttempt: Bool
    /// Mentra Live on iOS only. Whether CoreBluetooth should require ANCS
    /// authorization while establishing the connection.
    public let requiresAncs: Bool
    /// Mentra Live on iOS only. Ask CoreBluetooth to bring up the Classic
    /// profiles (A2DP/HFP) after the BLE connection. On by default: iOS derives
    /// the Classic key at the BLE bond but never starts Classic, and the glasses
    /// commit `no_classic`, so pairing waits forever for an audio route without it.
    public let enableTransportBridging: Bool

    public init(
        saveAsDefault: Bool = true,
        cancelExistingConnectionAttempt: Bool = true,
        requiresAncs: Bool = true,
        enableTransportBridging: Bool = true
    ) {
        self.saveAsDefault = saveAsDefault
        self.cancelExistingConnectionAttempt = cancelExistingConnectionAttempt
        self.requiresAncs = requiresAncs
        self.enableTransportBridging = enableTransportBridging
    }
}
