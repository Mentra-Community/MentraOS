package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MentraLiveAckTrackerTest {
    private val scheduler = FakeMentraLiveScheduler()
    private var generation = 1L
    private val resends = mutableListOf<String>()
    private val givenUp = mutableListOf<Long>()
    /** Whether a resend leaves the send queue at once, arming its next check. */
    private var resendLeavesQueue = true
    private val tracker =
            MentraLiveAckTracker(
                    scheduler,
                    currentGeneration = { generation },
                    maxRetries = 3,
                    retryAckTimeoutMs = 2_000,
                    resend = { data, _, _, onSent ->
                        resends += data
                        if (resendLeavesQueue) onSent()
                    },
                    gaveUp = { id, _ -> givenUp += id },
                    log = {},
                    warn = {},
            )
    private val outcomes = mutableListOf<Boolean>()

    private fun send(id: Long, timeoutMs: Long = 2_000) {
        tracker.track(id, "m$id", generation, wakeup = false)
        tracker.whenFinished(id) { outcomes += it }
        tracker.armTimeout(id, generation, timeoutMs)
    }

    @Test fun `an ACK delivers the message and stops its timer`() {
        send(7)
        assertEquals(0, tracker.acknowledge(7))
        scheduler.advanceBy(60_000)
        assertEquals(listOf(true), outcomes)
        assertEquals(emptyList<String>(), resends)
    }

    @Test fun `each timeout retries until the retries run out, then it gives up`() {
        send(7, timeoutMs = 5_000)
        scheduler.advanceBy(4_999)
        assertEquals(0, resends.size)
        scheduler.advanceBy(1)
        assertEquals(1, resends.size)
        scheduler.advanceBy(2_000 * 2)
        assertEquals(3, resends.size)
        assertEquals(emptyList<Long>(), givenUp)
        scheduler.advanceBy(2_000)
        assertEquals(listOf(7L), givenUp)
        assertEquals(listOf(false), outcomes)
        assertEquals(0, tracker.size)
    }

    @Test fun `an ACK after retries reports how many it took`() {
        send(7)
        scheduler.advanceBy(4_000)
        assertEquals(2, tracker.acknowledge(7))
        assertNull(tracker.acknowledge(7))
    }

    @Test fun `a retry's timer starts when it leaves the send queue`() {
        resendLeavesQueue = false
        send(7)
        scheduler.advanceBy(60_000)
        assertEquals(1, resends.size)
        assertEquals(1, tracker.size)
    }

    @Test fun `a timeout after the BLE session ended drops the message without reporting`() {
        send(7)
        generation++
        scheduler.advanceBy(2_000)
        assertEquals(emptyList<String>(), resends)
        assertEquals(emptyList<Long>(), givenUp)
        assertEquals(listOf(false), outcomes)
    }

    @Test fun `clear and drop finish messages undelivered`() {
        send(7)
        send(8)
        tracker.drop(8)
        assertEquals(1, tracker.clear())
        assertEquals(listOf(false, false), outcomes)
        assertEquals(0, tracker.clear())
    }

    @Test fun `a caller registering after the outcome hears it at once`() {
        tracker.track(7, "m7", generation, wakeup = false)
        tracker.acknowledge(7)
        tracker.whenFinished(7) { outcomes += it }
        assertEquals(listOf(true), outcomes)
    }
}
