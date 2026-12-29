package com.mentra.bluetoothsdk.utils.audio

/**
 * When the app's own speech (a miniapp's PCM stream: an assistant's answer, a chirp) was last audible.
 *
 * The microphone hears what the phone or the glasses play: an assistant saying "I'm Mentra" or "Mentra Notes is
 * open" must not wake the assistant again. The wake-word detector ignores detections while this audio plays and for
 * a short tail after it (the room's reverb and the Bluetooth output latency). Speech whose echo the phone mic's
 * canceller removes ([PhoneEchoCanceller.removesEcho]) isn't noted: the mic doesn't hear it, and the user can
 * interrupt it by voice.
 */
object OwnSpeechPlayback {
    /** Below this level (about -50 dBFS) a chunk is silence: keep-awake writes and lead-in pad. */
    private const val AUDIBLE_MEAN_ABS = 100

    @Volatile private var audibleUntilMs = 0L

    /** A chunk of 16-bit LE PCM was handed to the track; it is heard within [latencyMs] and lasts its own length. */
    fun noteWritten(chunk: ByteArray, sampleRate: Int, channels: Int, latencyMs: Int) {
        if (chunk.size < 2) return
        var sum = 0L
        var i = 0
        while (i + 1 < chunk.size) {
            val v = ((chunk[i + 1].toInt() shl 8) or (chunk[i].toInt() and 0xff)).toShort().toInt()
            sum += if (v < 0) -v else v
            i += 2
        }
        val samples = chunk.size / 2
        if (sum / samples < AUDIBLE_MEAN_ABS) return
        val until = System.currentTimeMillis() + latencyMs + samples * 1000L / (sampleRate * channels)
        if (until > audibleUntilMs) audibleUntilMs = until
    }

    /** Whether the app's own speech is (or may still be) audible, with [tailMs] after it ends. */
    fun audible(tailMs: Long, now: Long = System.currentTimeMillis()): Boolean = now < audibleUntilMs + tailMs

    /**
     * After the app's own speech ends, how long the microphone may still hear it: the room's reverb and the Bluetooth
     * output latency.
     */
    const val MIC_TAIL_MS = 400L

    /**
     * Whether a microphone buffer captured now may hold the app's own speech: `ownSpeechAudible` on `mic_pcm`, for
     * miniapps that send the microphone on while the app speaks.
     */
    fun audibleToMic(now: Long = System.currentTimeMillis()): Boolean = audible(MIC_TAIL_MS, now)
}
