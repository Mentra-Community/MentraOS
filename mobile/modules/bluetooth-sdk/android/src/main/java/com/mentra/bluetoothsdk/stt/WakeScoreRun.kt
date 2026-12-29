package com.mentra.bluetoothsdk.stt

/** The longest run of consecutive [scores], in order, at least [threshold]. */
internal fun longestRunAtLeast(scores: List<Float>, threshold: Float): Int {
    var longest = 0
    var run = 0
    for (score in scores) {
        run = if (score >= threshold) run + 1 else 0
        longest = maxOf(longest, run)
    }
    return longest
}

/**
 * Whether the verifier must not wake alone on a strong run heard at [peakDb] (the input's peak over the last 1.5 s):
 * below [quietDb] it is the microphone's noise, not a voice. The spotter's path still hears a quiet "Hey Mentra".
 */
internal fun strongRunIsQuiet(peakDb: Float, quietDb: Float): Boolean = peakDb < quietDb
