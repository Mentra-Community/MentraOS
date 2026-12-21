package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveWireNegotiation.CapsChange
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLiveWireNegotiationTest {
    private val scheduler = FakeMentraLiveScheduler()
    private val wire = MentraLiveWireNegotiation(scheduler, retryGraceMs = 5_000, maxAttempts = 3)
    private val unanswered = mutableListOf<Pair<Int, Boolean>>()

    private fun caps(vararg pairs: Pair<String, Any>) = JSONObject().apply { pairs.forEach { put(it.first, it.second) } }

    /** Sends a handshake the way the manager does, retrying while allowed. */
    private fun handshake() {
        wire.handshakeQueued()
        wire.armHandshakeRetry { attempt, mayRetry ->
            unanswered += attempt to mayRetry
            if (mayRetry && wire.shouldHandshake(5)) handshake()
        }
    }

    @Test fun `caps report only what they newly turn on`() {
        assertEquals(CapsChange(true, true, true), wire.applyCaps(caps("k900_le" to true, "wear_tuning" to true, "mic_tuning" to 1)))
        assertEquals(CapsChange(false, false, false), wire.applyCaps(caps("k900_le" to true, "wear_tuning" to true, "mic_tuning" to 1)))
        assertTrue(wire.k900Le && wire.wearTuning && wire.micTuning)
    }

    @Test fun `the unworn power-off switch is reported once and forgotten with the epoch`() {
        assertFalse(wire.unwornPowerOff)
        assertEquals(CapsChange(false, false, false, true), wire.applyCaps(caps("upo" to 1)))
        assertEquals(CapsChange(false, false, false, false), wire.applyCaps(caps("upo" to true)))
        assertTrue(wire.unwornPowerOff)
        wire.reset()
        assertFalse(wire.unwornPowerOff)
    }

    @Test fun `the unworn power-off timeout is reported once and forgotten with the epoch`() {
        assertFalse(wire.unwornPowerOffTimeout)
        assertEquals(CapsChange(false, false, false, false, true), wire.applyCaps(caps("upt" to 1)))
        assertEquals(CapsChange(false, false, false, false, false), wire.applyCaps(caps("upt" to true)))
        assertTrue(wire.unwornPowerOffTimeout)
        assertFalse(wire.unwornPowerOff)
        wire.reset()
        assertFalse(wire.unwornPowerOffTimeout)
    }

    @Test fun `left-out caps keep their value and file payload v2 follows the latest`() {
        wire.applyCaps(caps("file_payload_v2" to true))
        wire.applyCaps(caps("binary" to true))
        assertTrue(wire.filePayloadV2)
        wire.applyCaps(caps("file_payload_v2" to false))
        assertFalse(wire.filePayloadV2)
    }

    @Test fun `the handshake waits for binary caps and a build of 5`() {
        assertFalse(wire.shouldHandshake(5))
        wire.applyCaps(caps("binary" to true))
        assertFalse(wire.shouldHandshake(4))
        assertTrue(wire.shouldHandshake(5))
        handshake()
        assertFalse(wire.shouldHandshake(5))
    }

    @Test fun `an unanswered handshake is re-armed up to the attempt cap`() {
        wire.applyCaps(caps("binary" to true))
        assertEquals(1, wire.nextAttempt)
        handshake()
        scheduler.advanceBy(60_000)
        assertEquals(listOf(1 to true, 2 to true, 3 to false), unanswered)
        // The last attempt is no longer waiting: a later caps or version trigger may send again.
        assertTrue(wire.shouldHandshake(5))
    }

    @Test fun `a reply to this epoch's handshake turns v2 on, with little-endian lengths`() {
        wire.applyCaps(caps("binary" to true))
        handshake()
        assertTrue(wire.replyIsCurrent)
        wire.activateBinary()
        assertTrue(wire.binaryActive && wire.k900Le)
        assertEquals(1, wire.nextAttempt)
        scheduler.advanceBy(5_000)
        assertEquals(emptyList<Pair<Int, Boolean>>(), unanswered)
        assertFalse(wire.shouldHandshake(5))
    }

    @Test fun `a new epoch forgets everything and stands down the old retry`() {
        wire.applyCaps(caps("binary" to true, "k900_le" to true, "mic_tuning" to true))
        handshake()
        wire.reset()
        assertFalse(wire.replyIsCurrent)
        assertFalse(wire.k900Le || wire.micTuning || wire.binaryActive || wire.shouldHandshake(5))
        scheduler.advanceBy(5_000)
        assertEquals(emptyList<Pair<Int, Boolean>>(), unanswered)
    }

    @Test fun `received frames set the endianness either way`() {
        wire.observeFrameEndian(true)
        assertTrue(wire.k900Le)
        wire.observeFrameEndian(false)
        assertFalse(wire.k900Le)
    }
}
