package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLive2AsgAskTest {
    private val ask = MentraLive2AsgAsk<Any>()
    private val channel = Any()

    @Test fun `readiness joins the channel opener even during backoff`() {
        assertTrue(ask.begin(channel))
        assertFalse(ask.begin(channel))
        ask.finish(channel)
        assertTrue(ask.begin(channel)) // ASG restarted on the same link
    }

    @Test fun `an old reply cannot finish the replacement channels request`() {
        val next = Any()
        assertTrue(ask.begin(channel))
        assertTrue(ask.begin(next))
        ask.finish(channel)
        assertFalse(ask.begin(next))
    }

    @Test fun `backoff is capped during a long boot`() {
        assertEquals(listOf(1_000L, 2_000L, 3_000L, 4_000L, 5_000L, 5_000L),
                (1..6).map { MentraLive2AsgAsk.retryDelayMs(it) })
    }
}
