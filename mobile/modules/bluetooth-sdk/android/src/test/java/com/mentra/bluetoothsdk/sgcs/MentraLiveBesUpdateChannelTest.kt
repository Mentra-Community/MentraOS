package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLiveBesUpdateChannelTest {
    /** The link's GATT client, answering each queued operation at once unless told otherwise. */
    private class FakeGatt : BesUpdateGatt {
        lateinit var channel: MentraLiveBesUpdateChannel
        val operations = mutableListOf<String>()
        var writeStatus = 0
        var answer = true
        var released = false

        override fun queueWrite(frame: ByteArray) {
            operations += "write ${frame.size}"
            if (answer) channel.onWritten(writeStatus)
        }

        override fun queueSubscription(enable: Boolean) {
            operations += "subscribe $enable"
            if (answer) channel.onSubscribed(0)
        }

        override fun release(channel: MentraLiveBesUpdateChannel) {
            released = true
        }
    }

    private fun open(gatt: FakeGatt = FakeGatt()): Pair<FakeGatt, MentraLiveBesUpdateChannel> {
        val channel = MentraLiveBesUpdateChannel(gatt, maxWriteSize = 509, operationTimeoutMs = 200)
        gatt.channel = channel
        channel.open()
        return gatt to channel
    }

    @Test fun opensBySubscribingAndClosesByHandingTheDatapathBack() {
        val (gatt, channel) = open()
        channel.write(ByteArray(100))
        channel.close()
        assertEquals(listOf("subscribe true", "write 100", "subscribe false"), gatt.operations)
        assertTrue(gatt.released)
    }

    @Test fun aWriteTheBesRefusesFails() {
        val (gatt, channel) = open()
        gatt.writeStatus = 3
        assertThrows(IllegalStateException::class.java) { channel.write(ByteArray(10)) }
    }

    @Test fun aWriteLargerThanTheLinkCarriesIsRefusedBeforeItIsQueued() {
        val (gatt, channel) = open()
        assertThrows(IllegalStateException::class.java) { channel.write(ByteArray(510)) }
        assertEquals(listOf("subscribe true"), gatt.operations)
    }

    @Test fun aDroppedLinkEndsTheWriteInProgressAndTheWaitForNotifications() {
        val (gatt, channel) = open()
        gatt.answer = false
        Thread { Thread.sleep(50); channel.onLinkLost() }.start()
        assertThrows(IllegalStateException::class.java) { channel.write(ByteArray(10)) }
        assertThrows(IllegalStateException::class.java) { channel.nextNotification(1_000) }
        assertFalse(channel.isConnected)
        assertTrue(channel.awaitLinkLost(0))
        // A dropped link has no datapath to hand back: closing only detaches.
        channel.close()
        assertEquals(listOf("subscribe true", "write 10"), gatt.operations)
        assertTrue(gatt.released)
    }

    @Test fun notificationsArriveInOrderAndATimeoutIsNull() {
        val (_, channel) = open()
        channel.onNotification(byteArrayOf(1, 2))
        channel.onNotification(byteArrayOf())
        channel.onNotification(byteArrayOf(3))
        assertArrayEquals(byteArrayOf(1, 2), channel.nextNotification(100))
        assertArrayEquals(byteArrayOf(3), channel.nextNotification(100))
        assertNull(channel.nextNotification(10))
    }

    @Test fun aSubscriptionThatIsNeverAnsweredTimesOut() {
        val gatt = FakeGatt().apply { answer = false }
        assertThrows(IllegalStateException::class.java) { open(gatt) }
    }
}
