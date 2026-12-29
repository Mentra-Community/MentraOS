package com.mentra.bluetoothsdk.transport

import com.mentra.glasses.messages.Envelope
import com.mentra.glasses.messages.FileRecords
import com.mentra.glasses.messages.IncomingFiles
import com.mentra.glasses.messages.MessageClock
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import java.security.MessageDigest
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
class TransportWifiLinkTest {
    private class ManualClock : MessageClock {
        var time = 0L
        private val work = mutableListOf<Pair<Long, () -> Unit>>()

        override fun now() = time

        override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit {
            val entry = (time + delayMs) to work
            this.work += entry
            return { this.work.remove(entry) }
        }

        fun advance(ms: Long) {
            val end = time + ms
            while (true) {
                val next = work.filter { it.first <= end }.minByOrNull { it.first } ?: break
                work.remove(next)
                time = next.first
                next.second()
            }
            time = end
        }
    }

    private class FakeSocket : TransportWifiLink.Socket {
        val sent = mutableListOf<String>()
        var closed = false

        override fun send(text: String): Boolean = !closed && sent.add(text)

        override fun cancel() {
            closed = true
        }
    }

    /** Sockets opened so far: their URL and the callbacks to play the glasses' side. */
    private class Opening(
        val url: String,
        val onMessage: (String) -> Unit,
        val onBytes: (ByteArray) -> Unit,
        val onClosed: (String) -> Unit,
        val opened: (TransportWifiLink.Socket?) -> Unit,
    )

    private val clock = ManualClock()
    private val transport = GlassesTransport(clock)
    private val link = TransportWifiLink(transport, clock)
    private val openings = mutableListOf<Opening>()

    init {
        transport.setLinks(Nodes.ASG, listOf(link))
        link.attach { url, onMessage, onBytes, onClosed, opened -> openings += Opening(url, onMessage, onBytes, onClosed, opened) }
    }

    @Test
    fun localRtcRepliesToTheRegisteredGenerationOnWifi() {
        val sent = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
        transport.setFileLinks(Nodes.ASG, listOf(object : GlassesTransport.FileLink {
            override val name = "wifi"
            override fun isUp() = true
            override fun carries(file: GlassesTransport.OutgoingFile) = file.needsFastLink
            override fun sendFile(to: String, file: GlassesTransport.OutgoingFile, progress: (Long, Long) -> Unit,
                                  done: (String?) -> Unit) {
                sent.add(file.name to java.io.File(file.path).readText())
                done(null)
            }
        }))
        val receiver = LocalRtcSignaling { _, offer -> "answer $offer" }
        val id = receiver.url.substringAfterLast('/')
        val nonce = java.util.UUID.randomUUID().toString()
        val offer = "x".repeat(4096)
        val file = java.io.File.createTempFile("offer", ".sdp")
        fun receive(value: String) = LocalRtcSignaling.receive("rtc-offer-$id-$value.sdp", file, transport)
        try {
            file.writeText(offer)
            assertFalse(receive("invalid"))
            assertTrue(receive(nonce))
            assertEquals("rtc-answer-$id-$nonce.sdp" to "answer $offer",
                sent.poll(3, java.util.concurrent.TimeUnit.SECONDS))
            receiver.close()
            assertFalse(receive(nonce))
        } finally {
            receiver.close()
            file.delete()
        }
    }

    @Test
    fun stillMustMatchAnOutstandingRequestAndItsSizeLimit() {
        StillPhotoInbox.expect("request")
        val name = requireNotNull(StillPhotoInbox.name("request"))
        val file = java.io.File.createTempFile("still", ".jpg")
        try {
            file.writeText("image")
            assertFalse(StillPhotoInbox.accepts(name, 17L * 1024 * 1024))
            assertFalse(StillPhotoInbox.receive("wrong", file))
            assertTrue(StillPhotoInbox.receive(name, file))
            assertEquals("image", StillPhotoInbox.lookup("request")!!.get().decodeToString())
            assertFalse(StillPhotoInbox.accepts(name, 5))
        } finally {
            StillPhotoInbox.cancel("request")
            file.delete()
        }
    }

    @Test
    fun binaryFramesCompleteAFileTheGlassesAnnounced() {
        val files = mutableListOf<Pair<String, ByteArray>>()
        transport.incomingFiles.onFile = { name, file, _ -> files.add(name to file.readBytes()) }
        link.linkChanged("192.168.43.1")
        val socket = FakeSocket()
        openings[0].opened(socket)
        val data = ByteArray(100) { it.toByte() }
        val sha256 = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
        openings[0].onBytes(FileRecords.header("f1", "I1.jpg", 100, sha256))
        openings[0].onBytes(FileRecords.data(data.copyOfRange(0, 60), 60))
        openings[0].onBytes(FileRecords.data(data.copyOfRange(60, 100), 40))
        assertEquals("I1.jpg", files.single().first)
        assertTrue(data.contentEquals(files.single().second))
        val result = socket.sent.map { JSONObject(it) }.single { it.optString("type") == MessageType.FILE_RESULT }
        assertEquals("{\"id\":\"f1\"}", result.getJSONObject("body").toString())
    }

    @Test
    fun aFilesResultGoesBackOnItsLinkAheadOfTheMessagesOnBluetoothOrOverBluetoothOnceItClosed() {
        val overBluetooth = mutableListOf<Envelope>()
        val bluetooth =
            object : MessageLink {
                override val name = GlassesTransport.BLUETOOTH

                override fun isUp() = true

                override fun send(frame: String) = overBluetooth.add(Envelope.parse(frame))
            }
        transport.setLinks(Nodes.ASG, listOf(bluetooth, link))
        transport.incomingFiles.onFile = { _, _, _ -> true }
        link.linkChanged("192.168.43.1")
        val socket = FakeSocket()
        openings[0].opened(socket)
        val sha256 = MessageDigest.getInstance("SHA-256").digest(ByteArray(3)).joinToString("") { "%02x".format(it) }
        openings[0].onBytes(FileRecords.header("f1", "I1.jpg", 3, sha256))
        openings[0].onBytes(FileRecords.data(ByteArray(3), 3))
        assertEquals(listOf(MessageType.FILE_RESULT), socket.sent.map { Envelope.parse(it).type })
        assertTrue(overBluetooth.isEmpty())

        openings[0].onBytes(FileRecords.header("f2", "I2.jpg", 3, sha256))
        link.linkChanged(null)
        clock.advance(IncomingFiles.STALL_MS)
        // The glasses hear which socket is dead, then the result it never acknowledged, and the lost file's.
        assertEquals(listOf(MessageType.WIFI_LINK_LOST, MessageType.FILE_RESULT, MessageType.FILE_RESULT), overBluetooth.map { it.type })
        assertEquals(openings[0].url.substringAfter("?socket="), overBluetooth[0].body!!.getString("socket"))
    }

    @Test
    fun theSocketOpensToTheGlassesWhileTheLinkIsUpAndClosesWithIt() {
        assertTrue(openings.isEmpty())
        link.linkChanged("192.168.43.1")
        assertEquals(listOf("ws://192.168.43.1:8089/transport"), openings.map { it.url.substringBefore("?socket=") })
        assertFalse(link.isUp())

        val socket = FakeSocket()
        openings[0].opened(socket)
        assertTrue(link.isUp())

        link.linkChanged(null)
        assertFalse(link.isUp())
        assertTrue(socket.closed)
        clock.advance(120_000)
        assertEquals(1, openings.size)
    }

    @Test
    fun aMessageWaitingForALinkGoesOutWhenTheSocketOpensAndItsFramesReachTheTransport() {
        var acked: MessageNode.Result? = null
        transport.send(Nodes.ASG, "x", JSONObject()) { acked = it }
        link.linkChanged("10.0.0.1")
        val socket = FakeSocket()
        openings[0].opened(socket)

        assertEquals(1, socket.sent.size)
        val sent = Envelope.parse(socket.sent[0])
        openings[0].onMessage(sent.ackFrom(7).encode())
        assertEquals(MessageNode.Result(GlassesTransport.WIFI, null, null), acked)
    }

    @Test
    fun aSocketThatClosesWhileTheLinkStaysUpOpensAgainLater() {
        link.linkChanged("10.0.0.1")
        openings[0].opened(FakeSocket())
        openings[0].onClosed("gone")
        assertFalse(link.isUp())
        clock.advance(TransportWifiLink.RETRY_MS - 1)
        assertEquals(1, openings.size)
        clock.advance(1)
        assertEquals(2, openings.size)

        // One that doesn't open waits twice as long.
        openings[1].opened(null)
        clock.advance(TransportWifiLink.RETRY_MS * 2 - 1)
        assertEquals(2, openings.size)
        clock.advance(1)
        assertEquals(3, openings.size)
    }

    @Test
    fun aSocketOpenedForAnEarlierLinkIsClosedNotKept() {
        link.linkChanged("10.0.0.1")
        link.linkChanged(null)
        link.linkChanged("10.0.0.2")
        val stale = FakeSocket()
        openings[0].opened(stale)
        assertTrue(stale.closed)
        assertFalse(link.isUp())
        assertEquals("ws://10.0.0.2:8089/transport", openings[1].url.substringBefore("?socket="))
    }
}
