package com.mentra.glasses.messages

import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Nothing for a node on the same board (the ASG's BES) is lost: it waits, and goes again. */
class MessageNodeReliableTest {
    private class Clock : MessageClock {
        var now = 0L
        val timers = mutableListOf<Pair<Long, () -> Unit>>()

        override fun now() = now

        override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit {
            val timer = (now + delayMs) to work
            timers += timer
            return { timers.remove(timer) }
        }

        fun advance(ms: Long) {
            now += ms
            timers.filter { it.first <= now }.forEach {
                timers.remove(it)
                it.second()
            }
        }
    }

    private class Link(override val pumpExecutor: Executor? = null) : MessageLink {
        var up = true
        val sent = mutableListOf<JSONObject>()

        override val name = "uart"

        override fun isUp() = up

        override fun send(frame: String): Boolean {
            if (!up) return false
            sent += JSONObject(frame)
            return true
        }
    }

    private val clock = Clock()
    private val link = Link()
    private val node = MessageNode("asg", clock, ses = 100, reliable = setOf("bes"))

    init {
        node.setRoutes("bes", listOf(link))
    }

    private fun fromBes(ses: Long, seq: Long, kind: String = "evt", extra: (JSONObject) -> Unit = {}) =
        JSONObject()
            .put("to", "asg").put("from", "bes").put("ses", ses).put("seq", seq)
            .put("kind", kind).put("type", "battery").put("pri", 1).put("body", JSONObject())
            .also(extra)
            .toString()

    private fun ack(seq: Long, ses: Long = 1) =
        JSONObject()
            .put("to", "asg").put("from", "bes").put("ses", ses).put("rses", 100)
            .put("kind", "ack").put("ack", seq).put("pri", 0)
            .toString()

    private fun requestsSent() = link.sent.filter { it.optString("kind") == "req" }

    @Test
    fun anEventForTheBesWaitsForItPastEveryTimer() {
        link.up = false
        val results = mutableListOf<String?>()
        node.send("bes", "battery", JSONObject(), MessageNode.Options(null, null, 100L)) { results += it.code }

        clock.advance(10 * 60_000L)
        assertEquals(emptyList<String?>(), results)

        link.up = true
        node.linkChanged()
        assertEquals(1, link.sent.size)
        node.receive(ack(link.sent[0].getLong("seq")), link)
        assertEquals(listOf<String?>(null), results)
    }

    @Test
    fun whatALinkResetDroppedGoesAgainInOrder() {
        repeat(3) { node.send("bes", "battery", JSONObject(), MessageNode.Options()) {} }
        val first = link.sent.map { it.getLong("seq") }
        link.sent.clear()

        node.linkLost(link)

        assertEquals(first, link.sent.map { it.getLong("seq") })
    }

    @Test
    fun aRequestTheBesTookGoesAgainToItsNextSession() {
        node.receive(fromBes(1, 1), link)
        val answers = mutableListOf<String?>()
        node.request("bes", "version", JSONObject()) { answers += it.code ?: "ok" }
        val seq = requestsSent().single().getLong("seq")
        node.receive(ack(seq), link)

        // A long time and many messages later, the BES restarts.
        repeat(100) {
            node.send("bes", "battery", JSONObject(), MessageNode.Options()) {}
            node.receive(ack(link.sent.last().getLong("seq")), link)
        }
        val highest = link.sent.last().getLong("seq")
        node.receive(fromBes(2, 1), link)
        assertEquals(1, requestsSent().size) // not from the reader's thread
        clock.advance(0)

        assertEquals(emptyList<String?>(), answers)
        val again = requestsSent().last()
        assertEquals(2, requestsSent().size)
        // Numbered above all it sent, so the new BES's dedup window takes it.
        assertTrue(again.getLong("seq") > highest)
        val id = again.getLong("id")
        node.receive(ack(again.getLong("seq"), ses = 2), link)
        node.receive(
            JSONObject()
                .put("to", "asg").put("from", "bes").put("ses", 2).put("seq", 2).put("kind", "ok")
                .put("id", id).put("rses", 100).put("pri", 1).put("body", JSONObject())
                .toString(),
            link,
        )
        assertEquals(listOf<String?>("ok"), answers)
    }

    @Test
    fun whatALinkTookAndFailedToWriteGoesAgain() {
        node.send("bes", "battery", JSONObject(), MessageNode.Options()) {}
        val frame = link.sent.single()
        link.sent.clear()

        node.sendFailed(link, frame.toString())
        node.linkSent(link, 1)

        assertEquals(listOf(frame.getLong("seq")), link.sent.map { it.getLong("seq") })
    }

    @Test
    fun oneDispatchPreservesPriorityAndUsesTheRouteAtDrainTime() {
        val work = ArrayDeque<Runnable>()
        val socket = Link(Executor { work += it })
        node.setRoutes("phone", listOf(socket))
        for (n in 1..100) {
            node.send("phone", "stream_status", JSONObject().put("n", n)) {}
        }
        node.send("phone", "button", JSONObject().put("n", 0)) {}
        assertEquals(1, work.size)
        assertTrue(socket.sent.isEmpty())

        node.setRoutes("phone", listOf(link))
        work.removeFirst().run()
        assertTrue(socket.sent.isEmpty())
        assertEquals((0..100).toList(), link.sent.map { it.getJSONObject("body").getInt("n") })
        assertTrue(work.isEmpty())
    }

    @Test
    fun rejectionAndRefusalLeaveTheFrameForRetryWithoutSpinning() {
        var reject = true
        val work = ArrayDeque<Runnable>()
        val socket = object : MessageLink {
            override val name = "wifi"
            override val pumpExecutor = Executor {
                if (reject) throw RejectedExecutionException()
                work += it
            }
            override fun isUp() = true
            override fun send(frame: String) = false
        }
        node.setRoutes("phone", listOf(socket))
        node.send("phone", "stream_status", JSONObject()) {}
        assertTrue(work.isEmpty())
        reject = false
        node.linkChanged()
        work.removeFirst().run()
        assertTrue(work.isEmpty())

        node.setRoutes("phone", listOf(link))
        assertEquals("stream_status", link.sent.single().getString("type"))
    }

    @Test
    fun pendingDispatchDoesNotHoldUpTimeoutOrSendAnExpiredFrame() {
        val work = ArrayDeque<Runnable>()
        val socket = Link(Executor { work += it })
        node.setRoutes("phone", listOf(socket))
        val results = mutableListOf<String?>()
        node.send("phone", "stream_status", JSONObject()) { results += it.code }
        clock.advance(MessageNode.GIVE_UP_MS + 1)
        assertEquals(listOf(Codes.UNREACHABLE), results)
        work.removeFirst().run()
        assertTrue(socket.sent.isEmpty())
        assertTrue(work.isEmpty())
    }

    @Test
    fun thePhoneStillGivesUp() {
        val phone = Link()
        phone.up = false
        node.setRoutes("phone", listOf(phone))
        val results = mutableListOf<String?>()
        node.send("phone", "battery", JSONObject(), MessageNode.Options()) { results += it.code }
        clock.advance(MessageNode.GIVE_UP_MS + 1)
        assertTrue(results.single() == Codes.UNREACHABLE)
    }
}
