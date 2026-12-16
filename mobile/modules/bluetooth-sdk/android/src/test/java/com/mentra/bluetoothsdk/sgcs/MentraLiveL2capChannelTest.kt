package com.mentra.bluetoothsdk.sgcs

import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertArrayEquals
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class MentraLiveL2capChannelTest {
    /** A channel's far end: SDUs queued for reading, SDUs written kept. */
    private class FakeSocket(override val maxTransmitSize: Int = 2032) : MentraLiveL2capChannel.SduSocket {
        override val maxReceiveSize = 2032
        val incoming = LinkedBlockingQueue<ByteArray>()
        val written = LinkedBlockingQueue<ByteArray>()
        val connected = CountDownLatch(1)
        @Volatile var closed = false

        override fun connect() = connected.countDown()
        override fun read(buffer: ByteArray): Int {
            val sdu = incoming.take()
            if (sdu.isEmpty() || closed) return -1
            sdu.copyInto(buffer)
            return sdu.size
        }
        override fun write(sdu: ByteArray) {
            if (closed) throw IOException("closed")
            written.add(sdu)
        }
        override fun close() {
            closed = true
            incoming.add(ByteArray(0))
        }
    }

    private fun openChannel(
            socket: FakeSocket,
            onBytes: (ByteArray) -> Unit = {},
            onClosed: () -> Unit = {},
    ): MentraLiveL2capChannel {
        val channel = MentraLiveL2capChannel("message", onBytes = onBytes, onClosed = onClosed)
        channel.open { socket }
        assertTrue(socket.connected.await(2, TimeUnit.SECONDS))
        val deadline = System.currentTimeMillis() + 2_000
        while (!channel.isOpen && System.currentTimeMillis() < deadline) Thread.sleep(5)
        assertTrue(channel.isOpen)
        return channel
    }

    @Test
    fun eachSendIsOneSdu() {
        val socket = FakeSocket()
        val channel = openChannel(socket)
        val bytes = ByteArray(2032) { 0x30 }
        assertTrue(channel.send(bytes))
        assertArrayEquals(bytes, socket.written.poll(1, TimeUnit.SECONDS))
    }

    @Test
    fun aMessageLongerThanOneSduGoesAsConsecutiveSdusTheReaderPutsBackTogether() {
        // The BES takes at most 512 B per SDU though its messages go up to 2031 B.
        val socket = FakeSocket(maxTransmitSize = 512)
        val channel = openChannel(socket)
        for (size in listOf(513, 2031)) {
            val payload = ByteArray(size) { (it % 251).toByte() }
            val message = MessageFraming.encode(payload, 2032)!!
            assertTrue(channel.send(message))
            val sdus = generateSequence { socket.written.poll() }.toList()
            assertTrue(sdus.all { it.size <= 512 })
            assertEquals((message.size + 511) / 512, sdus.size)
            val got = mutableListOf<ByteArray>()
            val reader = MessageReader(2032) { got += it }
            sdus.forEach { assertTrue(reader.add(it)) }
            assertEquals(1, got.size)
            assertArrayEquals(payload, got[0])
        }
    }

    @Test
    fun aMessageIsItsLittleEndianLengthThenTheEnvelope() {
        val bytes = MessageFraming.encode(ByteArray(301) { 7 }, 2032)!!
        assertEquals(0x2D, bytes[0].toInt() and 0xFF) // 301 = 0x012D
        assertEquals(0x01, bytes[1].toInt())
        assertEquals(303, bytes.size)
        assertEquals(null, MessageFraming.encode(ByteArray(2033), 2032))
        assertEquals(2034, MessageFraming.encode(ByteArray(2032), 2032)!!.size)
    }

    @Test
    fun messagesAreReadWhereverTheStreamSplitsThem() {
        val got = mutableListOf<ByteArray>()
        val reader = MessageReader(2032) { got.add(it) }
        val stream = MessageFraming.encode(byteArrayOf(1, 2), 2032)!! + MessageFraming.encode(ByteArray(500) { 3 }, 2032)!!
        assertTrue(reader.add(stream.copyOfRange(0, 1)))
        assertTrue(reader.add(stream.copyOfRange(1, 100)))
        assertEquals(1, got.size)
        assertTrue(reader.add(stream.copyOfRange(100, stream.size)))
        assertEquals(2, got.size)
        assertArrayEquals(byteArrayOf(1, 2), got[0])
        assertArrayEquals(ByteArray(500) { 3 }, got[1])
    }

    @Test
    fun aLengthOutOfRangeLosesTheStream() {
        val reader = MessageReader(2032) { }
        assertFalse(reader.add(byteArrayOf(0, 0, 0x30)))
        assertFalse(reader.add(byteArrayOf(0xF1.toByte(), 0x07, 0x30))) // 2033
    }

    @Test
    fun readsReachTheOwnerInOrder() {
        val socket = FakeSocket()
        val received = LinkedBlockingQueue<ByteArray>()
        openChannel(socket, onBytes = { received.add(it) })
        socket.incoming.add(byteArrayOf(0x50, 1, 2))
        socket.incoming.add(byteArrayOf(0x30, 3))
        assertArrayEquals(byteArrayOf(0x50, 1, 2), received.poll(1, TimeUnit.SECONDS))
        assertArrayEquals(byteArrayOf(0x30, 3), received.poll(1, TimeUnit.SECONDS))
    }

    @Test
    fun theGlassesClosingItTellsTheOwnerAndRefusesSends() {
        val socket = FakeSocket()
        val closed = CountDownLatch(1)
        val channel = openChannel(socket, onClosed = { closed.countDown() })
        socket.incoming.add(ByteArray(0))
        assertTrue(closed.await(1, TimeUnit.SECONDS))
        assertFalse(channel.isOpen)
        assertFalse(channel.send(byteArrayOf(0x30)))
    }

    @Test
    fun theOwnerClosingItIsNotReportedBack() {
        val socket = FakeSocket()
        val closed = CountDownLatch(1)
        val channel = openChannel(socket, onClosed = { closed.countDown() })
        channel.close()
        assertFalse(closed.await(300, TimeUnit.MILLISECONDS))
        assertTrue(socket.closed)
    }

    @Test
    fun fileFramesArePutBackTogetherAcrossReads() {
        val frames = mutableListOf<ByteArray>()
        val assembler = K900FileFrameAssembler { frames.add(it) }
        val packSize = 4
        val frame = ByteArray(32 + packSize)
        frame[0] = 0x23; frame[1] = 0x23; frame[2] = 0x31; frame[3] = 0; frame[4] = packSize.toByte()
        frame[frame.size - 2] = 0x24; frame[frame.size - 1] = 0x24
        assembler.add(frame.copyOfRange(0, 10))
        assertEquals(0, frames.size)
        assembler.add(frame.copyOfRange(10, frame.size) + frame)
        assertEquals(2, frames.size)
        assertArrayEquals(frame, frames[0])
    }

    @Test
    fun aClosedChannelOpensAgainAfterAGrowingWait() {
        val reopen = MessageChannelReopen()
        assertEquals(MessageChannelReopen.FIRST_DELAY_MS, reopen.closed().delayMs)
        // Failing again waits longer, up to the most; opening resets it.
        assertEquals(2_000L, reopen.closed().delayMs)
        repeat(10) { reopen.closed() }
        assertEquals(MessageChannelReopen.MAX_DELAY_MS, reopen.closed().delayMs)
        reopen.opened()
        assertEquals(MessageChannelReopen.FIRST_DELAY_MS, reopen.closed().delayMs)
        reopen.closed()
        reopen.reset()
        assertEquals(MessageChannelReopen.FIRST_DELAY_MS, reopen.closed().delayMs)
    }

    /** The BES closes the channel just before its restart drops the link: that reopen is not due on the next link. */
    @Test
    fun aReopenPlannedOnALinkIsNotDueAfterItGoesDown() {
        val reopen = MessageChannelReopen()
        val planned = reopen.closed()
        assertTrue(reopen.isDue(planned))
        reopen.reset()
        assertFalse(reopen.isDue(planned))
        val next = reopen.closed()
        assertTrue(reopen.isDue(next))
        assertFalse(reopen.isDue(planned))
    }

    @Test
    fun aChannelThatBreaksOnThisSideIsReportedClosedOnceButTheOwnersCloseIsNot() {
        val socket = FakeSocket()
        val closes = java.util.concurrent.atomic.AtomicInteger()
        val channel = openChannel(socket, onClosed = { closes.incrementAndGet() })
        // A write fails (the BES closed it under a burst before the read loop saw it).
        socket.closed = true
        assertFalse(channel.send(ByteArray(10)))
        val deadline = System.currentTimeMillis() + 2_000
        while (closes.get() == 0 && System.currentTimeMillis() < deadline) Thread.sleep(5)
        Thread.sleep(50)
        assertEquals(1, closes.get())
        assertFalse(channel.isOpen)

        val other = FakeSocket()
        val otherCloses = java.util.concurrent.atomic.AtomicInteger()
        val owned = openChannel(other, onClosed = { otherCloses.incrementAndGet() })
        owned.close()
        Thread.sleep(50)
        assertEquals(0, otherCloses.get())
    }
}
