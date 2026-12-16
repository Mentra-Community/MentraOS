package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveMicbeatTest {
    private val scheduler = FakeMentraLiveScheduler()
    private var beats = 0
    private val micbeat = MentraLiveMicbeat(scheduler, intervalMs = 1_800_000) { beats++ }

    @Test fun `beats every interval after start until stopped`() {
        micbeat.start()
        scheduler.advanceBy(1_799_999)
        assertEquals(0, beats)
        scheduler.advanceBy(1_800_001)
        assertEquals(2, beats)
        micbeat.stop()
        scheduler.advanceBy(10_000_000)
        assertEquals(2, beats)
    }

    @Test fun `a restart replaces the running beats`() {
        micbeat.start()
        scheduler.advanceBy(1_000_000)
        micbeat.start()
        scheduler.advanceBy(1_800_000)
        assertEquals(1, beats)
        assertEquals(1, scheduler.pending)
        micbeat.stop()
        assertEquals(0, scheduler.pending)
    }
}
