package com.mentra.bluetoothsdk.stt

import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min

/**
 * Raises quiet speech toward a working level before the wake-word models; never lowers it.
 *
 * The keyword spotter misses quiet "Hey Mentra"s (speech from further away, a soft voice): its hits fall as the level
 * drops, while normal speech from the glasses peaks well above [targetPeak] and passes unchanged.
 *
 * Works on 10 ms frames of int16-valued floats. The envelope follows a frame's peak up at once and falls slowly
 * ([RELEASE_PER_FRAME]: 6 dB in 3 s of speech). Frames of digital silence (the glasses send zeros while their own
 * voice detection is closed) neither move the envelope nor count as quiet, so the gain a quiet talker needed for
 * the last words is already there for the "Hey" that opens the next utterance. The gain drops at once when the
 * envelope rises (no clipping on a loud onset) and rises by at most [RISE_PER_FRAME] per frame.
 */
internal class InputGain(var targetPeak: Float = TARGET_PEAK, var maxGain: Float = MAX_GAIN) {
    private var envelope = 0f
    private var gain = 1f
    private val peaks = FloatArray(PEAK_HISTORY)
    private var frames = 0L

    val currentGain: Float
        get() = gain

    fun reset() {
        envelope = 0f
        gain = 1f
        frames = 0
        peaks.fill(0f)
    }

    /** Apply the gain to [pcm] in place when [enabled]; the level history is kept either way (for logging). */
    fun process(pcm: FloatArray, enabled: Boolean) {
        var start = 0
        while (start < pcm.size) {
            val end = min(pcm.size, start + FRAME)
            var peak = 0f
            for (i in start until end) peak = max(peak, abs(pcm[i]))
            peaks[(frames % PEAK_HISTORY).toInt()] = peak
            frames++
            if (peak > 0f) {
                envelope = if (peak > envelope) peak else max(peak, envelope * RELEASE_PER_FRAME)
                val level = max(envelope, NOISE_FLOOR)
                val want = (targetPeak / level).coerceIn(1f, maxGain)
                gain = if (want < gain) want else min(want, gain * RISE_PER_FRAME)
            }
            if (enabled && gain > 1f) {
                for (i in start until end) pcm[i] = (pcm[i] * gain).coerceIn(-32768f, 32767f)
            }
            start = end
        }
    }

    /** Highest input peak (before gain) over the last [PEAK_HISTORY] frames, in dBFS (-120 for silence). */
    fun recentPeakDb(): Float {
        var p = 0f
        for (v in peaks) p = max(p, v)
        return if (p <= 0f) -120f else 20f * log10(p / 32768f)
    }

    companion object {
        const val FRAME = 160

        /** Normal speech from the glasses peaks around 13000-19000. */
        const val TARGET_PEAK = 12000f

        /** +18 dB at most. */
        const val MAX_GAIN = 8f

        /** Never treat a level below this as speech: -50 dBFS. */
        const val NOISE_FLOOR = 104f
        const val RELEASE_PER_FRAME = 0.9977f
        const val RISE_PER_FRAME = 1.02f

        /** 1.5 s of frames. */
        const val PEAK_HISTORY = 150
    }
}
