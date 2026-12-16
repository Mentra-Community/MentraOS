import Foundation

/// Which photo or incident-log transfer a received file belongs to, and what its packets mean.
///
/// The transfer id is the file name without its extension, but three paths cut it three ways.
/// They agree on the names the glasses send (`<id>.<ext>`, one dot, no slash) and differ only on
/// other names, so each path keeps its own rule.
enum MentraLiveFileRouting {
    /// Up to the first dot: file_announce, transfer_timeout and transfer_failed.
    /// Empty pieces are skipped, so a leading dot is not a cut.
    static func idBeforeFirstDot(_ fileName: String) -> String {
        fileName.split(separator: ".").first.map(String.init) ?? ""
    }

    /// Up to the last dot: Mentra Live's K900 file packets.
    static func idBeforeLastDot(_ fileName: String) -> String {
        guard let dotIndex = fileName.lastIndex(of: ".") else { return fileName }
        return String(fileName[..<dotIndex])
    }

    /// Foundation's path-extension rule: Mentra Live 2's whole files.
    static func idWithoutPathExtension(_ fileName: String) -> String {
        (fileName as NSString).deletingPathExtension
    }

    enum PacketOutcome: Equatable {
        /// A packet already held, or out of range.
        case notAdded
        /// More packets to come.
        case inProgress
        /// Every packet is in.
        case complete
        /// The final packet arrived with these packets still missing: the glasses must resend.
        case incomplete(missing: [Int])
    }

    /// What one packet means for its transfer, once added to `session`.
    static func packetOutcome(
        _ session: MentraLiveFileTransferSession,
        added: Bool,
        packIndex: Int
    ) -> PacketOutcome {
        guard added else { return .notAdded }
        if session.isComplete { return .complete }
        if session.isFinalPacket(packIndex) {
            let missing = session.missingPacketIndices()
            if !missing.isEmpty { return .incomplete(missing: missing) }
        }
        return .inProgress
    }
}
