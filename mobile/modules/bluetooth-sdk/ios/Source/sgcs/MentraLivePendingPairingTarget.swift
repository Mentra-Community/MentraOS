import Foundation

enum MentraLivePendingPairingTarget {
    static func matches(
        connectedName: String,
        connectedIdentifier: String,
        pendingName: String,
        pendingIdentifier: String
    ) -> Bool {
        if !pendingIdentifier.isEmpty {
            return connectedIdentifier.caseInsensitiveCompare(pendingIdentifier) == .orderedSame
        }
        return !pendingName.isEmpty && connectedName == pendingName
    }

    static func shouldRecover(
        isConnected: Bool,
        connectedName: String,
        connectedIdentifier: String,
        pendingName: String,
        pendingIdentifier: String
    ) -> Bool {
        isConnected && matches(
            connectedName: connectedName,
            connectedIdentifier: connectedIdentifier,
            pendingName: pendingName,
            pendingIdentifier: pendingIdentifier
        )
    }
}
