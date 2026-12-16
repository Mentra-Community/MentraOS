package com.mentra.bluetoothsdk.stt

/**
 * How easily "Hey Mentra" wakes: the `bluetooth.wake_word_sensitivity` store key (a preset) and three optional raw
 * overrides, which the host sets together from a miniapp's `mic.setWakeWordSensitivity` (Mentra AI: Settings,
 * Developer, Fast Voice, "Wake word sensitivity" and its Advanced knobs).
 *
 * A preset is the [WakeWordDetector] thresholds [WakeWordTuning] starts from; a `wake_tuning.txt` file still overrides
 * them for measurement. Measured 2026-12-14 (scratchpad/wsens: phone A's mic and the Mentra Live glasses recording of
 * show/wake2, 82 min of ordinary speech): every false wake came through the spotter+verifier path at verify 0.8, and
 * raising it to 0.99 lost no "Hey Mentra"; a harsher verifier-alone path (0.998 or 0.999, 5 or 6 frames) only lost hits.
 * - [NORMAL] (the default, and anything unknown): verify 0.99, verifier alone 0.995 x 4.
 * - [HIGH]: the detector before that measurement: verify 0.8, verifier alone 0.995 x 4.
 * - [LOW]: one step harsher than normal: verify 0.99, verifier alone 0.998 x 4.
 * All three keep the 250 ms cooldown after a wake.
 *
 * Overrides, each null for the preset's value: [SCORE_KEY] (the verifier-alone score, 0.90-0.999), [FRAMES_KEY] (its
 * consecutive 80 ms frames, 2-8), [COOLDOWN_KEY] (ms after a wake during which another is ignored, 0-5000).
 */
internal object WakeWordSensitivity {
    const val LOW = "low"
    const val NORMAL = "normal"
    const val HIGH = "high"
    const val STORE_KEY = "wake_word_sensitivity"
    const val SCORE_KEY = "wake_word_strong_score"
    const val FRAMES_KEY = "wake_word_strong_frames"
    const val COOLDOWN_KEY = "wake_word_cooldown_ms"

    const val MIN_SCORE = 0.90f
    const val MAX_SCORE = 0.999f
    const val MIN_FRAMES = 2
    const val MAX_FRAMES = 8
    const val MAX_COOLDOWN_MS = 5000L

    /** The thresholds of one setting. */
    data class Thresholds(
        val verify: Float,
        val verifyQuiet: Float,
        val strong: Float,
        val strongFrames: Int,
        val cooldownMs: Long,
    )

    /** [LOW], [NORMAL] or [HIGH]; anything else (null, a typo) is [NORMAL]. */
    fun normalize(value: Any?): String =
        when ((value as? String)?.trim()?.lowercase()) {
            LOW -> LOW
            HIGH -> HIGH
            else -> NORMAL
        }

    fun preset(level: Any?): Thresholds =
        when (normalize(level)) {
            HIGH -> Thresholds(0.8f, 0.8f, 0.995f, 4, WakeWordDetector.DETECTION_COOLDOWN_MS)
            LOW -> Thresholds(0.99f, 0.99f, 0.998f, 4, WakeWordDetector.DETECTION_COOLDOWN_MS)
            else ->
                Thresholds(
                    WakeWordDetector.VERIFY_THRESHOLD,
                    WakeWordDetector.VERIFY_THRESHOLD_QUIET,
                    WakeWordDetector.STRONG_SCORE,
                    WakeWordDetector.STRONG_FRAMES,
                    WakeWordDetector.DETECTION_COOLDOWN_MS,
                )
        }

    /** [level]'s preset with each override that is a number put in its range; null or anything else keeps the preset's. */
    fun thresholds(level: Any?, score: Any? = null, frames: Any? = null, cooldownMs: Any? = null): Thresholds {
        val base = preset(level)
        fun num(value: Any?) = (value as? Number)?.toDouble()?.takeIf { it.isFinite() }
        return base.copy(
            strong = num(score)?.toFloat()?.coerceIn(MIN_SCORE, MAX_SCORE) ?: base.strong,
            strongFrames = num(frames)?.let { Math.round(it).toInt() }?.coerceIn(MIN_FRAMES, MAX_FRAMES) ?: base.strongFrames,
            cooldownMs = num(cooldownMs)?.let { Math.round(it) }?.coerceIn(0L, MAX_COOLDOWN_MS) ?: base.cooldownMs,
        )
    }

    /** The [WakeWordTuning] a setting starts from, before the tuning file. */
    fun tuning(t: Thresholds): WakeWordTuning =
        WakeWordTuning(
            verify = t.verify,
            verifyQuiet = t.verifyQuiet,
            strong = t.strong,
            strongFrames = t.strongFrames,
            cooldownMs = t.cooldownMs,
        )

    fun tuning(level: Any?): WakeWordTuning = tuning(preset(level))

    /** "normal", or "low strong=0.999 frames=6 cooldown=1000" with the overrides that differ from the preset. */
    fun describe(level: Any?, t: Thresholds): String {
        val base = preset(level)
        val parts = mutableListOf(normalize(level))
        if (t.strong != base.strong) parts.add("strong=${t.strong}")
        if (t.strongFrames != base.strongFrames) parts.add("frames=${t.strongFrames}")
        if (t.cooldownMs != base.cooldownMs) parts.add("cooldown=${t.cooldownMs}")
        return parts.joinToString(" ")
    }
}
