package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLiveReconnectPolicyTest {
    private val bools = listOf(false, true)

    @Test
    fun `while the glasses are wanted, an attempt is always pending or starting`() {
        for (gatt in bools) for (scan in bools) {
            val step =
                    MentraLiveReconnectPolicy.step(
                            killed = false,
                            discoveryActive = false,
                            automaticConnectBlocked = false,
                            connected = false,
                            gattConnectPending = gatt,
                            connectScanRunning = scan,
                            hasTarget = true,
                    )
            // PENDING only with something actually running; otherwise the scan starts now.
            val expected =
                    if (gatt || scan) MentraLiveReconnectStep.PENDING
                    else MentraLiveReconnectStep.LISTEN
            assertEquals("gatt=$gatt scan=$scan", expected, step)
        }
    }

    @Test
    fun `a pressed Connect during an attempt joins it instead of starting over`() {
        assertEquals(
                MentraLiveReconnectStep.PENDING,
                MentraLiveReconnectPolicy.step(false, false, false, false, false, true, true),
        )
    }

    @Test
    fun `only a stand-down, a connection or no saved glasses ends the attempts`() {
        for (killed in bools) for (discovery in bools) for (blocked in bools) for (connected in bools)
                for (gatt in bools) for (scan in bools) for (target in bools) {
            val step =
                    MentraLiveReconnectPolicy.step(killed, discovery, blocked, connected, gatt, scan, target)
            val wanted = !killed && !discovery && !blocked && !connected && target
            if (wanted) {
                assertTrue(
                        "no attempt for gatt=$gatt scan=$scan: $step",
                        step == MentraLiveReconnectStep.PENDING || step == MentraLiveReconnectStep.LISTEN,
                )
            }
        }
    }
}
