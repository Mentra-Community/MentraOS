struct DeviceTypes {
    static let SIMULATED = "Simulated Glasses"
    static let G1 = "Even Realities G1"
    static let G2 = "Even Realities G2"
    static let LIVE = "Mentra Live"
    static let LIVE_2 = "Mentra Live 2"
    /// A Mentra product this app build does not implement. Listed so the person can update the app.
    /// Not pairable, and not in `ALL`.
    static let UNSUPPORTED = "Unsupported Mentra"

    /// Mentra Live and Mentra Live 2 share MentraLive: one Bluetooth implementation for both.
    static func isMentraLive(_ type: String?) -> Bool {
        type == LIVE || type == LIVE_2
    }
    static let MACH1 = "Mentra Mach1"
    static let Z100 = "Vuzix Z100"
    static let NEX = "Mentra Display"
    static let FRAME = "Brilliant Frame"
    static let NIMO = "NIMO"
    static let AR99 = "AR99"

    static let ALL = [
        SIMULATED,
        G1,
        G2,
        MACH1,
        LIVE,
        LIVE_2,
        Z100,
        NEX,
        FRAME,
        NIMO,
        AR99,
    ]

    /// Private init to prevent instantiation
    private init() {}
}

struct ControllerTypes {
    static let R1 = "Even Realities R1"

    static let ALL = [
        R1,
    ]

    /// Private init to prevent instantiation
    private init() {}
}

struct ConnTypes {
    static let CONNECTING = "CONNECTING"
    static let CONNECTED = "CONNECTED"
    static let DISCONNECTED = "DISCONNECTED"
    static let SCANNING = "SCANNING"
    static let BONDING = "BONDING"

    /// Private init to prevent instantiation
    private init() {}
}

struct MicTypes {
    static let PHONE_INTERNAL = "phone"
    static let GLASSES_CUSTOM = "glasses"
    static let BLUETOOTH_CLASSIC = "bluetoothClassic"
    static let BLUETOOTH = "bluetooth"

    static let ALL = [
        PHONE_INTERNAL,
        GLASSES_CUSTOM,
        BLUETOOTH_CLASSIC,
        BLUETOOTH,
    ]

    /// Private init to prevent instantiation
    private init() {}
}

enum MicMap {
    static var map: [String: [String]] = [
        "auto": [
            MicTypes.GLASSES_CUSTOM, MicTypes.PHONE_INTERNAL, MicTypes.BLUETOOTH, MicTypes.BLUETOOTH_CLASSIC,
        ],
        "glasses": [MicTypes.GLASSES_CUSTOM],
        "phone": [MicTypes.PHONE_INTERNAL, MicTypes.GLASSES_CUSTOM],
        "bluetooth": [MicTypes.BLUETOOTH, MicTypes.BLUETOOTH_CLASSIC, MicTypes.PHONE_INTERNAL, MicTypes.GLASSES_CUSTOM],
    ]
}
