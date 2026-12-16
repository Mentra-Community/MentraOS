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
