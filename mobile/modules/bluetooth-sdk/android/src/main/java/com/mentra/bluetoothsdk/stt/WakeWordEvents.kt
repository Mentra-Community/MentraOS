package com.mentra.bluetoothsdk.stt

/** The body of a `wake_word` event, as `WakeWordEvent` in the SDK's TypeScript types describes it. */
internal object WakeWordEvents {
    /**
     * [kind] is "loading", "ready", "detected" or "error"; it describes only the wake-word model. A detection also
     * says which [path] accepted it, the verifier's [score] (absent when it didn't score it), and whether it was heard
     * [duringOwnSpeech]: over the app's own speech, whose echo the phone mic's canceller removed. [phraseStartPosition]
     * is where the phrase began on the microphone timeline (`mic_pcm`'s `position`), when the spotter timed it.
     */
    fun body(
        kind: String,
        phrase: String,
        timestamp: Long,
        message: String? = null,
        path: String? = null,
        score: Float? = null,
        duringOwnSpeech: Boolean? = null,
        phraseStartPosition: Long? = null,
    ): Map<String, Any> {
        val body = HashMap<String, Any>()
        body["kind"] = kind
        body["phrase"] = phrase
        body["timestamp"] = timestamp
        if (message != null) body["message"] = message
        if (path != null) body["path"] = path
        // Four decimals: a Float widened to Double reads 0.99500000476.
        if (score != null) body["score"] = Math.round(score * 10000.0) / 10000.0
        if (duringOwnSpeech != null) body["duringOwnSpeech"] = duringOwnSpeech
        if (phraseStartPosition != null) body["phraseStartPosition"] = phraseStartPosition
        return body
    }
}
