package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveReadinessExchange.GlassesReadyAction
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveReadinessExchangeTest {
    @Test
    fun withoutALinkGlassesReadyIsStale() {
        assertEquals(GlassesReadyAction.IGNORE_NO_LINK, action(linked = false, readyId = "r1", pending = "r1"))
    }

    @Test
    fun anUnsolicitedGlassesReadyIsAccepted() {
        assertEquals(GlassesReadyAction.ACCEPT, action(readyId = null, sid = "s1", readySession = "s1"))
    }

    @Test
    fun theAwaitedAnswerEndsTheExchange() {
        assertEquals(GlassesReadyAction.ACCEPT_ANSWER, action(readyId = "r1", sid = "s1", pending = "r1", readySession = "s1"))
    }

    @Test
    fun anOldAnswerFromTheSameProcessIsARepeat() {
        assertEquals(GlassesReadyAction.IGNORE_REPEATED, action(readyId = "r0", sid = "s1", pending = "r1", readySession = "s1"))
        assertEquals(GlassesReadyAction.IGNORE_REPEATED, action(readyId = "r0", sid = null, pending = null, readySession = null))
    }

    @Test
    fun anAnswerFromANewProcessIsAccepted() {
        assertEquals(GlassesReadyAction.ACCEPT, action(readyId = "r0", sid = "s2", pending = "r1", readySession = "s1"))
    }

    @Test
    fun sessionChangeIgnoresMissingAndKnownSids() {
        assertEquals(MentraLiveReadinessExchange.SessionChange.UNCHANGED, MentraLiveReadinessExchange.sessionChange("", "s1", true))
        assertEquals(MentraLiveReadinessExchange.SessionChange.UNCHANGED, MentraLiveReadinessExchange.sessionChange("s1", "s1", true))
    }

    @Test
    fun theFirstSidBeforeReadinessIsOnlyRecorded() {
        assertEquals(MentraLiveReadinessExchange.SessionChange.RECORD, MentraLiveReadinessExchange.sessionChange("s1", null, false))
        assertEquals(MentraLiveReadinessExchange.SessionChange.RESTARTED, MentraLiveReadinessExchange.sessionChange("s1", null, true))
    }

    @Test
    fun aNewSidIsARestart() {
        assertEquals(MentraLiveReadinessExchange.SessionChange.RESTARTED, MentraLiveReadinessExchange.sessionChange("s2", "s1", false))
    }

    private fun action(
            linked: Boolean = true,
            readyId: String?,
            sid: String? = null,
            pending: String? = null,
            readySession: String? = null,
    ) = MentraLiveReadinessExchange.glassesReadyAction(linked, readyId, sid, pending, readySession)
}
