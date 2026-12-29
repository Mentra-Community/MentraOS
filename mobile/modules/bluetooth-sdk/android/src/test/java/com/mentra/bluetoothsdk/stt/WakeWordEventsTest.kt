package com.mentra.bluetoothsdk.stt

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class WakeWordEventsTest {
    @Test
    fun aDetectionSaysItsPathScoreAndWhetherItWasHeardOverTheAppsSpeech() {
        val body =
            WakeWordEvents.body(
                "detected",
                "Hey Mentra",
                1000L,
                "path=verifier-alone score=0.995x4 sensitivity=normal",
                path = "verifier-alone",
                score = 0.995f,
                duringOwnSpeech = true,
            )
        assertEquals("detected", body["kind"])
        assertEquals("Hey Mentra", body["phrase"])
        assertEquals(1000L, body["timestamp"])
        assertEquals("verifier-alone", body["path"])
        // Not 0.99500000476: the miniapp compares it with its own thresholds.
        assertEquals(0.995, body["score"])
        assertEquals(true, body["duringOwnSpeech"])
    }

    @Test
    fun theSpotterAloneHasNoScore() {
        val body = WakeWordEvents.body("detected", "Hey Mentra", 1L, path = "spotter", duringOwnSpeech = false)
        assertFalse(body.containsKey("score"))
        assertEquals(false, body["duringOwnSpeech"])
    }

    @Test
    fun stateEventsCarryOnlyTheirMessage() {
        val body = WakeWordEvents.body("loading", "Hey Mentra", 1L, "Downloading")
        assertEquals(setOf("kind", "phrase", "timestamp", "message"), body.keys)
    }

    @Test
    fun aTimedDetectionSaysWhereItsPhraseBegan() {
        val body = WakeWordEvents.body("detected", "Hey Mentra", 1L, path = "spotter+verifier", phraseStartPosition = 91_461L)
        assertEquals(91_461L, body["phraseStartPosition"])
        assertFalse(WakeWordEvents.body("detected", "Hey Mentra", 1L, path = "verifier-alone").containsKey("phraseStartPosition"))
    }
}
