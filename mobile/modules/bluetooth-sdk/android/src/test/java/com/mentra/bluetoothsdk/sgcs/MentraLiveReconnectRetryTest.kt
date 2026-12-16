package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveReconnectRetryTest {
    private val scheduler = FakeMentraLiveScheduler()
    private val retry = MentraLiveReconnectRetry(scheduler, delayMs = 5_000)
    private var runs = 0

    @Test fun `a retry runs after the delay`() {
        retry.schedule { runs++ }
        scheduler.advanceBy(4_999)
        assertEquals(0, runs)
        scheduler.advanceBy(1)
        assertEquals(1, runs)
    }

    @Test fun `every waiting retry runs`() {
        retry.schedule { runs++ }
        scheduler.advanceBy(1_000)
        retry.schedule { runs++ }
        scheduler.advanceBy(5_000)
        assertEquals(2, runs)
    }

    @Test fun `cancel drops every waiting retry but not later ones`() {
        retry.schedule { runs++ }
        retry.schedule { runs++ }
        retry.cancel()
        retry.schedule { runs += 10 }
        scheduler.advanceBy(5_000)
        assertEquals(10, runs)
        assertEquals(0, scheduler.pending)
    }
}
