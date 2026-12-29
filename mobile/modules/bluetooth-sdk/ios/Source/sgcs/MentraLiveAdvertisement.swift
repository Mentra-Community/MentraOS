import CoreBluetooth
import Foundation

/// What a Mentra Live advertisement, as CoreBluetooth hands it over, says about pairing.
enum MentraLiveAdvertisement {
    struct SecurePairingTrailer {
        let pairingMode: Bool
        let pairingCode: String?
        let secureCapable: Bool
        let pairingGeneration: Int?
        let ownerChanged: Bool
    }

    static func pairing(_ advertisementData: [String: Any]) -> MentraLivePairingAdvertisement? {
        MentraLivePairingAdvertisement.parse(
            coreBluetoothManufacturerData:
            advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data
        )
    }

    static func isPairingDiscoverable(_ advertisementData: [String: Any]) -> Bool {
        pairing(advertisementData)?.pairingMode == true
    }

    static func secureTrailer(_ advertisementData: [String: Any]) -> SecurePairingTrailer {
        guard let advertisement = pairing(advertisementData) else {
            return SecurePairingTrailer(
                pairingMode: false, pairingCode: nil, secureCapable: false, pairingGeneration: nil,
                ownerChanged: false
            )
        }
        return SecurePairingTrailer(
            pairingMode: advertisement.pairingMode,
            pairingCode: advertisement.pairingCode,
            secureCapable: true,
            pairingGeneration: advertisement.pairingGeneration,
            ownerChanged: advertisement.ownerChanged
        )
    }

    static func advertisesPairingFlag(_ advertisementData: [String: Any]) -> Bool {
        pairing(advertisementData) != nil
    }

    /// The peripheral's name, or the advertisement's local name when the peripheral has none yet.
    static func name(peripheralName: String?, advertisementData: [String: Any]) -> String? {
        if let name = peripheralName, !name.isEmpty { return name }
        if let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String, !name.isEmpty {
            return name
        }
        return nil
    }

    /// Model ID wins over the name. A nil ID is the no-advertisement recovery in
    /// `MentraDiscovery.knownNameModel`, not a scan-response packet: scan classification is
    /// `MentraDiscovery`.
    static func modelForAdvertisement(modelId: Int?, name: String?) -> String? {
        guard let modelId else { return MentraDiscovery.knownNameModel(name) }
        switch modelId {
        case MentraLivePairingAdvertisement.modelIdLive: return DeviceTypes.LIVE
        case MentraLivePairingAdvertisement.modelIdLive2: return DeviceTypes.LIVE_2
        default: return nil
        }
    }
}
