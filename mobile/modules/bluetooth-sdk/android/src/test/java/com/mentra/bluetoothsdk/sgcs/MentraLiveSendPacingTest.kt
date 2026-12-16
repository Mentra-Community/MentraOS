package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveSendPacingTest {
    @Test
    fun aWriteSoonerThanTheMinimumWaitsTheRest() {
        assertEquals(160L, MentraLiveSendPacing.sendPacingDelayMs(0))
        assertEquals(60L, MentraLiveSendPacing.sendPacingDelayMs(100))
        assertEquals(1L, MentraLiveSendPacing.sendPacingDelayMs(159))
    }

    @Test
    fun aWriteAfterTheMinimumGoesAtOnce() {
        assertEquals(0L, MentraLiveSendPacing.sendPacingDelayMs(160))
        assertEquals(0L, MentraLiveSendPacing.sendPacingDelayMs(10_000))
    }

    @Test
    fun aClockThatWentBackWaitsLonger() {
        assertEquals(170L, MentraLiveSendPacing.sendPacingDelayMs(-10))
    }
}
