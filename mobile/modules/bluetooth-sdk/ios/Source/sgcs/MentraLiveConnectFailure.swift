import CoreBluetooth
import Foundation

/// What a CoreBluetooth connect or link failure says about this phone and the glasses.
enum MentraLiveConnectFailure: Equatable {
    /// iOS keeps keys the glasses no longer have, on an explicit attempt: only the user can fix
    /// that, in Settings > Bluetooth.
    case staleIosBond
    /// CBError 14 or insufficient authentication/encryption, with the error's code.
    case authFailure(code: Int)
    /// The glasses ended a connected link before its Mentra service was found, with the error's code.
    case refusedBeforeService(code: Int)
    /// Not a pairing failure.
    case other

    static func classify(
        _ error: Error?,
        droppedBeforeService: Bool,
        explicitPairingAttempt: Bool
    ) -> MentraLiveConnectFailure {
        if isPeerRemovedPairingInformation(error), explicitPairingAttempt {
            return .staleIosBond
        }
        if isPairingAuthFailure(error) {
            return .authFailure(code: (error as NSError?)?.code ?? 0)
        }
        // Not a failure a direct reconnect repeats at once: CoreBluetooth retries the refused
        // links it hides, so the next one comes when the glasses next let this phone in.
        if isRefusedBeforeService(error, droppedBeforeService: droppedBeforeService) {
            return .refusedBeforeService(code: (error as NSError?)?.code ?? 0)
        }
        return .other
    }

    /// Pairing/auth failures: CBError 14 or insufficient authentication/encryption.
    /// Connection timeouts and the glasses' 0x14 refusal are not.
    static func isPairingAuthFailure(_ error: Error?) -> Bool {
        guard let error = error as NSError? else { return false }
        if error.domain == CBATTErrorDomain {
            return error.code == CBATTError.insufficientAuthentication.rawValue
                || error.code == CBATTError.insufficientEncryption.rawValue
        }
        if error.domain == CBErrorDomain {
            return isPeerRemovedPairingInformation(error)
        }
        return false
    }

    /// The glasses ended a connected link with an error before this session found their Mentra
    /// service. A connect that never completed (`didFailToConnect`) is not this.
    /// Glasses refuse a former owner with HCI 0x05 right after encryption (Android counts that
    /// status), but CoreBluetooth reports no HCI reason: a refused link that reached the app is
    /// a disconnect a few milliseconds after `didConnect`, and the others never reach it. An owner's
    /// link finds the service first. A supervision timeout is the radio, not the glasses.
    static func isRefusedBeforeService(_ error: Error?, droppedBeforeService: Bool) -> Bool {
        guard droppedBeforeService, let error = error as NSError?, error.domain == CBErrorDomain else { return false }
        return error.code != CBError.connectionTimeout.rawValue
    }

    static func isPeerRemovedPairingInformation(_ error: Error?) -> Bool {
        guard let error = error as NSError?, error.domain == CBErrorDomain else { return false }
        return error.code == CBError.peerRemovedPairingInformation.rawValue
    }
}
