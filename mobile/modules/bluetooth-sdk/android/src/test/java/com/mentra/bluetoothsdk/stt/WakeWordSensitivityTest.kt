package com.mentra.bluetoothsdk.stt

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WakeWordSensitivityTest {
    private val S = WakeWordSensitivity

    @Test
    fun anythingUnknownIsNormal() {
        assertEquals(S.NORMAL, S.normalize(null))
        assertEquals(S.NORMAL, S.normalize("medium"))
        assertEquals(S.NORMAL, S.normalize(3))
        assertEquals(S.LOW, S.normalize(" Low"))
        assertEquals(S.HIGH, S.normalize("HIGH"))
    }

    @Test
    fun presetsAreTheMeasuredValues() {
        assertEquals(WakeWordSensitivity.Thresholds(0.99f, 0.99f, 0.995f, 4, 250L), S.preset(S.NORMAL))
        // High is the detector before the 2026-12-14 measurement.
        assertEquals(WakeWordSensitivity.Thresholds(0.8f, 0.8f, 0.995f, 4, 250L), S.preset(S.HIGH))
        assertEquals(WakeWordSensitivity.Thresholds(0.99f, 0.99f, 0.998f, 4, 250L), S.preset(S.LOW))
    }

    @Test
    fun normalIsTheDetectorsDefault() {
        val normal = S.tuning(S.NORMAL)
        val built = WakeWordTuning()
        assertEquals(built.verify, normal.verify)
        assertEquals(built.verifyQuiet, normal.verifyQuiet)
        assertEquals(built.strong, normal.strong)
        assertEquals(built.strongFrames, normal.strongFrames)
        assertEquals(built.cooldownMs, normal.cooldownMs)
    }

    @Test
    fun lowIsNeverLooserThanNormalNorNormalThanHigh() {
        val (low, normal, high) = listOf(S.LOW, S.NORMAL, S.HIGH).map { S.preset(it) }
        assertTrue(low.verify >= normal.verify && normal.verify >= high.verify)
        assertTrue(low.strong >= normal.strong && normal.strong >= high.strong)
        assertTrue(low.strongFrames >= normal.strongFrames && normal.strongFrames >= high.strongFrames)
        assertTrue(low != normal && normal != high)
    }

    @Test
    fun overridesReplaceThePresetWithinTheirRanges() {
        val t = S.thresholds(S.NORMAL, 0.999, 6.0, 1000.0)
        assertEquals(0.999f, t.strong)
        assertEquals(6, t.strongFrames)
        assertEquals(1000L, t.cooldownMs)
        assertEquals(0.99f, t.verify) // not a knob: stays the preset's
        val clamped = S.thresholds(S.HIGH, 0.5, 20, -3)
        assertEquals(0.90f, clamped.strong)
        assertEquals(8, clamped.strongFrames)
        assertEquals(0L, clamped.cooldownMs)
        assertEquals(5000L, S.thresholds(S.HIGH, null, null, 9999).cooldownMs)
        // Null, or not a number: the preset's.
        assertEquals(S.preset(S.LOW), S.thresholds(S.LOW, null, "6", Double.NaN))
        assertEquals(S.preset(S.LOW), S.thresholds(S.LOW, Double.NaN))
        // The runtime writes "" to clear an override, because the store drops null.
        assertEquals(S.preset(S.LOW), S.thresholds(S.LOW, "", "", ""))
        assertEquals("low strong=0.999 frames=6", S.describe(S.LOW, S.thresholds(S.LOW, 0.999, 6)))
        assertEquals("normal", S.describe(S.NORMAL, S.preset(S.NORMAL)))
    }

    @Test
    fun theTuningFileStillOverridesTheSetting() {
        val tuned = WakeWordTuning.parse("verify=0.7\nstrong_frames=0\ncooldown_ms=900", S.tuning(S.LOW))
        assertEquals(0.7f, tuned.verify)
        assertEquals(0, tuned.strongFrames)
        assertEquals(900L, tuned.cooldownMs)
        // Values the file doesn't name keep the setting's.
        assertEquals(0.99f, tuned.verifyQuiet)
        assertEquals(0.998f, tuned.strong)
        assertEquals(0.8f, WakeWordTuning.parse(null, S.tuning("high")).verify)
    }
}
