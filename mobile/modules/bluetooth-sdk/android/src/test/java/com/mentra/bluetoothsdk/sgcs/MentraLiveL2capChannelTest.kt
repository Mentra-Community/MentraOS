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
            val message = MessageFraming.encode(MessageFraming.TYPE_ASG, payload, 2032)!!
            assertTrue(channel.send(message))
            val sdus = generateSequence { socket.written.poll() }.toList()
            assertTrue(sdus.all { it.size <= 512 })
            assertEquals((message.size + 511) / 512, sdus.size)
            val got = mutableListOf<Pair<Byte, ByteArray>>()
            val reader = MessageReader(2032) { type, bytes -> got += type to bytes }
            sdus.forEach { assertTrue(reader.add(it)) }
            assertEquals(1, got.size)
            assertArrayEquals(payload, got[0].second)
        }
    }

    @Test
    fun aMessageIsItsLittleEndianLengthThenTypeAndPayload() {
        val payload = ByteArray(300) { 7 }
        val bytes = MessageFraming.encode(0x30, payload, 2032)!!
        assertEquals(0x2D, bytes[0].toInt() and 0xFF) // 301 = 0x012D
        assertEquals(0x01, bytes[1].toInt())
        assertEquals(0x30, bytes[2].toInt())
        assertEquals(303, bytes.size)
        assertEquals(null, MessageFraming.encode(0x30, ByteArray(2032), 2032))
        assertEquals(2034, MessageFraming.encode(0x30, ByteArray(2031), 2032)!!.size)
    }

    @Test
    fun messagesAreReadWhereverTheStreamSplitsThem() {
        val got = mutableListOf<Pair<Byte, ByteArray>>()
        val reader = MessageReader(2032) { type, payload -> got.add(type to payload) }
        val one = MessageFraming.encode(0x50, byteArrayOf(1, 2), 2032)!!
        val two = MessageFraming.encode(0x30, ByteArray(500) { 3 }, 2032)!!
        val stream = one + two
        assertTrue(reader.add(stream.copyOfRange(0, 1)))
        assertTrue(reader.add(stream.copyOfRange(1, 100)))
        assertEquals(1, got.size)
        assertTrue(reader.add(stream.copyOfRange(100, stream.size)))
        assertEquals(2, got.size)
        assertEquals(0x50.toByte(), got[0].first)
        assertArrayEquals(byteArrayOf(1, 2), got[0].second)
        assertArrayEquals(ByteArray(500) { 3 }, got[1].second)
    }

    @Test
    fun eachEnvelopeGoesBareToWhereItsCommandIsHandled() {
        val typed = setOf("phone_hello", "pair_select", "unpair")
        fun route(json: String) =
                MessageFraming.fromEnvelope(json.toByteArray(), typed)?.let { (type, payload) -> type to String(payload) }
        assertEquals(MessageFraming.TYPE_BES to """{"C":"cs_hrt","B":"{}"}""", route("""{"C":"cs_hrt","B":"{}","W":1}"""))
        assertEquals(MessageFraming.TYPE_BES, route("""{"C":"enable_custom_audio_tx","B":true}""")?.first)
        assertEquals(MessageFraming.TYPE_BES, route("""{"C":"android_control_led","B":"{}"}""")?.first)
        assertEquals(MessageFraming.TYPE_BES to """{"type":"phone_hello"}""", route("""{"C":"{\"type\":\"phone_hello\"}"}"""))
        assertEquals(MessageFraming.TYPE_ASG to """{"type":"take_photo"}""", route("""{"C":"{\"type\":\"take_photo\"}","W":1}"""))
        assertEquals(null, route("""{"C":"{\"type\":\"chunked_msg\",\"chunk\":0}"}"""))
        assertEquals(null, route("""{"B":1}"""))
        assertEquals(null, route("not json"))
    }

    @Test
    fun aLengthOutOfRangeLosesTheStream() {
        val reader = MessageReader(2032) { _, _ -> }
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
    fun theBesBootstrapGoesOnGattUntilTheChannelIsUp() {
        val hello = """{"type":"phone_hello"}""".toByteArray()
        val hrt = """{"C":"cs_hrt","B":"{}"}""".toByteArray()
        val ready = """{"type":"phone_ready"}""".toByteArray()
        val photo = """{"type":"take_photo"}""".toByteArray()
        assertTrue(MessageFraming.isGattBootstrap(MessageFraming.TYPE_BES, hello, channelUp = false))
        assertTrue(MessageFraming.isGattBootstrap(MessageFraming.TYPE_BES, hrt, channelUp = false))
        assertTrue(MessageFraming.isGattBootstrap(MessageFraming.TYPE_ASG, ready, channelUp = false))
        assertFalse(MessageFraming.isGattBootstrap(MessageFraming.TYPE_ASG, photo, channelUp = false))
        for (payload in listOf(hello, hrt, ready)) {
            assertFalse(MessageFraming.isGattBootstrap(MessageFraming.TYPE_BES, payload, channelUp = true))
            assertFalse(MessageFraming.isGattBootstrap(MessageFraming.TYPE_ASG, payload, channelUp = true))
        }
    }

    @Test
    fun aChannelTheGlassesCloseOpensAgainEvenIfTheirOfferCameFirst() {
        val reopen = MessageChannelReopen()
        // Nothing offered yet: a close doesn't reopen.
        assertEquals(null, reopen.closed())

        val caps = JSONObject().put("msg_coc", 2032)
        reopen.offered(caps)
        reopen.opened()
        // The BES closes the channel and offers it again on GATT before the phone saw the close:
        // the offer finds the old channel and does nothing, so the close brings it back.
        reopen.offered(caps)
        assertEquals(MessageChannelReopen.FIRST_DELAY_MS, reopen.closed())
        assertTrue(reopen.offer === caps)

        // Failing again waits longer, up to the most; opening resets it.
        assertEquals(2_000L, reopen.closed())
        repeat(10) { reopen.closed() }
        assertEquals(MessageChannelReopen.MAX_DELAY_MS, reopen.closed())
        reopen.opened()
        assertEquals(MessageChannelReopen.FIRST_DELAY_MS, reopen.closed())

        // The link going down forgets the offer: the next connection's BES offers anew.
        reopen.reset()
        assertEquals(null, reopen.closed())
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
