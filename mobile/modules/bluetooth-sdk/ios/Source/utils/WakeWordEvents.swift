import Foundation

/// The body of a `wake_word` event, as `WakeWordEvent` in the SDK's TypeScript types describes it. Outside `stt/` so
/// the Swift package's tests build it without the speech models.
enum WakeWordEvents {
    /// `kind` is "loading", "ready", "detected" or "error"; it describes only the wake-word model. A detection also
    /// says which `path` accepted it, the verifier's `score` (absent when it didn't score it), and whether it was
    /// heard `duringOwnSpeech`: over the app's own speech, whose echo the phone mic's canceller removed.
    /// `phraseStartPosition` is where the phrase began on the microphone timeline (`mic_pcm`'s `position`), when the
    /// spotter timed it (`PhraseStart`).
    static func body(
        kind: String,
        phrase: String,
        timestamp: Double,
        message: String? = nil,
        path: String? = nil,
        score: Float? = nil,
        duringOwnSpeech: Bool? = nil,
        phraseStartPosition: Int64? = nil
    ) -> [String: Any] {
        var body: [String: Any] = ["kind": kind, "phrase": phrase, "timestamp": timestamp]
        if let message { body["message"] = message }
        if let path { body["path"] = path }
        // Four decimals: a Float widened to Double reads 0.99500000476.
        if let score { body["score"] = (Double(score) * 10000).rounded() / 10000 }
        if let duringOwnSpeech { body["duringOwnSpeech"] = duringOwnSpeech }
        if let phraseStartPosition { body["phraseStartPosition"] = phraseStartPosition }
        return body
    }
}
