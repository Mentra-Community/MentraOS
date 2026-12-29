package com.mentra.bluetoothsdk.stt

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WakeScoreRunTest {
    @Test
    fun theEchoOfTheAppsOwnSpeechIsOneHighScoreAndHeyMentraIsARun() {
        // From a Galaxy S23: a story's leftover echo, and "Hey Mentra" said over it.
        val echo = listOf(0.52f, 0.80f, 0.9986f, 0.30f, 0.97f, 0.10f)
        val heyMentra = listOf(0.43f, 0.9949f, 1f, 1f, 1f, 1f, 0.9999f, 0.43f)
        assertEquals(1, longestRunAtLeast(echo, 0.99f))
        assertEquals(6, longestRunAtLeast(heyMentra, 0.99f))
        assertTrue(longestRunAtLeast(echo, 0.99f) < WakeWordDetector.OWN_SPEECH_RUN)
        assertTrue(longestRunAtLeast(heyMentra, 0.99f) >= WakeWordDetector.OWN_SPEECH_RUN)
    }

    @Test
    fun theVerifierDoesNotWakeAloneOnQuietInput() {
        // rep_01MA8GSCE8Z02GW5098AX3PPFM: strong runs in a silent room at -36.4 and -33.2 dBFS, and the real
        // "Hey Mentra"s of the same log at -5.2 to -14.2 dBFS.
        assertTrue(strongRunIsQuiet(-36.4f, WakeWordDetector.QUIET_DB))
        assertTrue(strongRunIsQuiet(-33.2f, WakeWordDetector.QUIET_DB))
        assertFalse(strongRunIsQuiet(-5.2f, WakeWordDetector.QUIET_DB))
        assertFalse(strongRunIsQuiet(-14.2f, WakeWordDetector.QUIET_DB))
        // No audio at all (InputGain's floor) is quiet.
        assertTrue(strongRunIsQuiet(-120f, WakeWordDetector.QUIET_DB))
    }

    @Test
    fun noScoresIsNoRun() {
        assertEquals(0, longestRunAtLeast(emptyList(), 0.99f))
    }
}
