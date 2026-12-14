package com.mentra.bluetoothsdk.besbleota

import com.mentra.bluetoothsdk.sgcs.BesUpdateChannel
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class BesBleOtaChannelLinkTest {
    private class FakeChannel(override val maxWriteSize: Int = 509) : BesUpdateChannel {
        val written = mutableListOf<ByteArray>()
        val notifications = ArrayDeque<ByteArray>()
        override val isConnected = true
        override fun write(frame: ByteArray) {
            written += frame
        }
        override fun nextNotification(timeoutMs: Long): ByteArray? = notifications.removeFirstOrNull()
        override fun awaitLinkLost(timeoutMs: Long) = false
        override fun close() {}
    }

    @Test fun aReplySpanningNotificationsIsOneFrameAndProgressFramesAreSkipped() {
        val channel = FakeChannel()
        val progress = BesBleOtaProtocol.frame(0x8b, byteArrayOf(9))
        val reply = BesBleOtaProtocol.frame(0x9a, byteArrayOf(0, 0, 0, 1))
        val stream = progress + reply
        channel.notifications += stream.copyOfRange(0, 4)
        channel.notifications += stream.copyOfRange(4, stream.size)
        val link = BesBleOtaChannelLink(channel)
        assertArrayEquals(byteArrayOf(0, 0, 0, 1), link.exchange(0x99, 0x9a, byteArrayOf(0, 0, 0, 1), "protocol query"))
        assertEquals(1, channel.written.size)
        assertEquals(0x99, channel.written[0][0].toInt() and 255)
    }

    @Test fun anUnexpectedReplyFails() {
        val channel = FakeChannel()
        channel.notifications += BesBleOtaProtocol.frame(0x83, byteArrayOf(1))
        assertThrows(IllegalStateException::class.java) {
            BesBleOtaChannelLink(channel).exchange(0x82, 0x84, byteArrayOf(), "segment")
        }
    }

    @Test fun noReplyBeforeTheDeadlineFails() {
        var now = 0L
        val channel = FakeChannel()
        val link = BesBleOtaChannelLink(channel) { now.also { now += 13_000 } }
        assertThrows(IllegalStateException::class.java) { link.exchange(0x80, 0x81, byteArrayOf(), "start") }
    }

    @Test fun writesCapAtTheProtocolFrameAndALinkTooSmallForTheConfigurationIsRefused() {
        assertEquals(BesBleOtaProtocol.MAX_FRAME_SIZE, BesBleOtaChannelLink(FakeChannel(maxWriteSize = 2045)).maxWriteSize)
        assertThrows(IllegalStateException::class.java) { BesBleOtaChannelLink(FakeChannel(maxWriteSize = 20)) }
    }
}
