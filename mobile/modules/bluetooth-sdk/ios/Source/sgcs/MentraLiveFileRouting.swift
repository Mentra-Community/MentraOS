import Foundation

/// Which photo or incident-log transfer a received file belongs to.
enum MentraLiveFileRouting {
    /// The transfer id: the file name without its extension (`<id>.<ext>`).
    static func idWithoutPathExtension(_ fileName: String) -> String {
        (fileName as NSString).deletingPathExtension
    }
}
