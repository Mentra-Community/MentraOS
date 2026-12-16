package com.mentra.bluetoothsdk.stt

import org.junit.Assert.assertEquals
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
    fun noScoresIsNoRun() {
        assertEquals(0, longestRunAtLeast(emptyList(), 0.99f))
    }
}
