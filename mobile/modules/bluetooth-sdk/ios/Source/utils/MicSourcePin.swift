import Foundation

/// Call-scoped microphone lock.
///
/// The ranking in `DeviceManager` answers "which microphone can we get?", and for captions or the
/// cloud uplink that is the right question: any working microphone beats none. A call is the case
/// where it is the wrong question. The wearer agreed to be heard from the glasses, so falling
/// through to the phone puts the room they are standing in onto a Teams call that still reports
/// "glasses". On iOS the fallback also costs the meeting audio: opening the Bluetooth Classic
/// microphone moves the glasses from A2DP to HFP. A pin turns the fallback off for exactly as long
/// as the call holds it.
///
/// Mirrors Android's `MicSourcePin.kt`.
enum MicSourcePin {
    struct UnsupportedSource: Error, LocalizedError {
        let source: String
        var errorDescription: String? {
            "unsupported mic source pin: \(source)"
        }
    }

    /// Validate a pin request. Only the glasses microphone can be pinned: every other source is
    /// one the ranking would have picked anyway, so pinning it buys nothing and only adds a way to
    /// strand the selection on a microphone no consumer asked for.
    static func normalize(_ source: String?) throws -> String? {
        guard let trimmed = source?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard trimmed == MicTypes.GLASSES_CUSTOM else { throw UnsupportedSource(source: trimmed) }
        return trimmed
    }

    /// The sources selection may consider. A pin replaces the ranking outright rather than
    /// reordering it, so "the pinned source is unavailable" resolves to no microphone instead of
    /// the next best one.
    static func selectionOrder(_ ranking: [String], pin: String?) -> [String] {
        guard let pin else { return ranking }
        return [pin]
    }
}
