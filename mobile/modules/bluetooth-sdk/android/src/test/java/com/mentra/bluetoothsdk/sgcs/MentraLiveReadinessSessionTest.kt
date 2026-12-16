package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveReadinessExchange.GlassesReadyAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLiveReadinessSessionTest {
    private val scheduler = FakeMentraLiveScheduler()
    private var ids = 0
    private val session = MentraLiveReadinessSession(scheduler, checkIntervalMs = 2_500) { "r${++ids}" }

    @Test fun `phone_ready copies carry the pending exchange until it is answered`() {
        assertEquals("r1", session.phoneReadyId())
        assertEquals("r1", session.phoneReadyId())
        assertEquals(GlassesReadyAction.ACCEPT_ANSWER, session.admitGlassesReady(true, "r1", "booted"))
        assertNull(session.pendingReadyId)
        assertEquals("r2", session.phoneReadyId())
    }

    @Test fun `answers to a superseded exchange from the same process are repeats`() {
        session.phoneReadyId()
        session.admitGlassesReady(true, "r1", "booted")
        session.phoneReadyId()
        assertEquals(GlassesReadyAction.IGNORE_REPEATED, session.admitGlassesReady(true, "r1", "booted"))
        assertEquals("r2", session.pendingReadyId)
        assertEquals(GlassesReadyAction.ACCEPT, session.admitGlassesReady(true, "r1", "restarted"))
        assertEquals(GlassesReadyAction.ACCEPT_ANSWER, session.admitGlassesReady(true, "r2", "restarted"))
    }

    @Test fun `a glasses_ready without a link changes nothing`() {
        session.phoneReadyId()
        assertEquals(GlassesReadyAction.IGNORE_NO_LINK, session.admitGlassesReady(false, "r1", "booted"))
        assertEquals("r1", session.pendingReadyId)
    }

    @Test fun `the exchange ends with the session`() {
        session.phoneReadyId()
        session.admitGlassesReady(true, null, "booted")
        session.resetExchange()
        assertNull(session.pendingReadyId)
        // The process recorded before the reset no longer marks repeats.
        session.phoneReadyId()
        session.phoneReadyId()
        assertEquals(GlassesReadyAction.ACCEPT, session.admitGlassesReady(true, "r1", "booted"))
    }

    @Test fun `checks poll at once, then every interval while the check asks to`() {
        val polls = mutableListOf<Int>()
        session.startChecks { polls += it; it < 3 }
        scheduler.advanceBy(0)
        assertEquals(listOf(1), polls)
        scheduler.advanceBy(2_499)
        assertEquals(listOf(1), polls)
        scheduler.advanceBy(1)
        assertEquals(listOf(1, 2), polls)
        scheduler.advanceBy(10_000)
        assertEquals(listOf(1, 2, 3), polls)
        assertEquals(0, scheduler.pending)
        // Checks that ended on their own still count as started until stopped.
        assertTrue(session.stopChecks())
        assertFalse(session.stopChecks())
    }

    @Test fun `stopping cancels the next check, and a restart counts from 1`() {
        val polls = mutableListOf<Int>()
        session.startChecks { polls += it; true }
        scheduler.advanceBy(2_500)
        assertTrue(session.stopChecks())
        scheduler.advanceBy(10_000)
        assertEquals(listOf(1, 2), polls)
        session.startChecks { polls += it; false }
        session.startChecks { polls += it * 10; false }
        scheduler.advanceBy(0)
        assertEquals(listOf(1, 2, 10), polls)
    }
}
