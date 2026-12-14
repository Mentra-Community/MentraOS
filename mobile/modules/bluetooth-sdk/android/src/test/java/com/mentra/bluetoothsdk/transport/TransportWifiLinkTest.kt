package com.mentra.bluetoothsdk.transport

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
    private class ManualClock : GlassesTransport.Clock {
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

        override fun close() {
            closed = true
        }
    }

    /** Sockets opened so far: their URL and the callbacks to play the glasses' side. */
    private class Opening(
        val url: String,
        val onMessage: (String) -> Unit,
        val onClosed: (String) -> Unit,
        val opened: (TransportWifiLink.Socket?) -> Unit,
    )

    private val clock = ManualClock()
    private val transport = GlassesTransport(clock).apply { served = { true } }
    private var allowed = true
    private val link = TransportWifiLink(transport, clock) { allowed }
    private val openings = mutableListOf<Opening>()

    init {
        transport.setLinks(GlassesTransport.ASG, listOf(link))
        link.attach { url, onMessage, onClosed, opened -> openings += Opening(url, onMessage, onClosed, opened) }
    }

    @Test
    fun theSocketOpensToTheGlassesWhileTheLinkIsUpAndClosesWithIt() {
        assertTrue(openings.isEmpty())
        link.linkChanged("192.168.43.1")
        assertEquals(listOf("ws://192.168.43.1:8089/transport"), openings.map { it.url })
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
        var acked: GlassesTransport.Result? = null
        transport.send(GlassesTransport.ASG, JSONObject().put("type", "x")) { acked = it }
        link.linkChanged("10.0.0.1")
        val socket = FakeSocket()
        openings[0].opened(socket)

        assertEquals(1, socket.sent.size)
        val frame = JSONObject(socket.sent[0])
        val ack =
            JSONObject()
                .put("type", "transport_ack")
                .put("v", 1)
                .put("endpoint", "asg")
                .put("session", frame.getString("session"))
                .put("seq", frame.getLong("seq"))
        openings[0].onMessage(ack.toString())
        assertEquals(GlassesTransport.Result(true, GlassesTransport.WIFI, null), acked)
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
    fun noSocketToGlassesThatDontServeTheTransportUntilTheyDo() {
        allowed = false
        link.linkChanged("10.0.0.1")
        assertTrue(openings.isEmpty())
        allowed = true
        link.refresh()
        assertEquals(1, openings.size)
    }

    @Test
    fun bluetoothDroppingLeavesTheGlassesServedOverWifi() {
        // Mentra Live 2 that reported transport version 1, then lost Bluetooth.
        assertTrue(GlassesTransport.glassesServe(true, null))
        assertTrue(GlassesTransport.glassesServe(false, 1))
        assertFalse(GlassesTransport.glassesServe(false, 0))
        assertFalse(GlassesTransport.glassesServe(false, null))

        var bluetoothUp = true
        transport.served = { GlassesTransport.glassesServe(bluetoothUp, 1) }
        link.linkChanged("10.0.0.1")
        val socket = FakeSocket()
        openings[0].opened(socket)
        bluetoothUp = false
        var result: GlassesTransport.Result? = null
        transport.send(GlassesTransport.ASG, JSONObject().put("type", "x")) { result = it }
        assertEquals(1, socket.sent.size)
        assertEquals(null, result)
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
        assertEquals("ws://10.0.0.2:8089/transport", openings[1].url)
    }
}
