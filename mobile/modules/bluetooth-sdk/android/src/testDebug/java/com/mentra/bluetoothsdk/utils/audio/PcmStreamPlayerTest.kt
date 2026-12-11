package com.mentra.bluetoothsdk.utils.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class PcmStreamPlayerTest {
    @Test
    fun leadInIsWholeFrames() {
        assertEquals(16_000 * 150 / 1000 * 2, PcmStreamPlayer.leadInBytes(16_000, 2))
        assertEquals(0, PcmStreamPlayer.leadInBytes(44_100, 4) % 4)
        assertEquals(44_100 * 150 / 1000 * 4, PcmStreamPlayer.leadInBytes(44_100, 4))
    }

    /**
     * A new track starts with [PcmStreamPlayer.TRACK_LEAD_IN_MS] of silence, so the fade some
     * phones apply to new tracks (OS-2294, OS-2298) runs before the first real audio. Robolectric's
     * track never advances its play head for byte-array writes, so the backlog is everything the
     * feeder handed to it.
     */
    @Test
    fun trackStartsWithLeadInSilence() {
        val player = PcmStreamPlayer("lead-in", 16_000, 1, 1f)
        try {
            val audioMs = 100L
            player.writePcm(ByteArray((16_000 * audioMs / 1000 * 2).toInt()) { 1 })
            val expected = PcmStreamPlayer.TRACK_LEAD_IN_MS + audioMs
            val tick = ByteArray(2)
            var backlog = 0L
            val deadline = System.currentTimeMillis() + 5_000
            while (backlog < expected && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
                backlog = player.writePcm(tick)
            }
            // Each 2-byte tick adds one frame (1/16 ms), so a slow feeder can add a little.
            assertTrue("backlog $backlog ms", backlog in expected..expected + 5)
        } finally {
            player.abort()
        }
    }
}
