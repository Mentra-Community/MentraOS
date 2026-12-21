package com.mentra.glasses.messages

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** A burst for the phone never outruns the queue of the BES that passes it on. */
class MessageNodeUnackedBytesTest {
    private val sent = mutableListOf<JSONObject>()
    private val link =
        object : MessageLink {
            override val name = "uart"

            override fun unackedBytes(to: String) = if (to == "phone") 6 * 1024 else Int.MAX_VALUE

            override fun isUp() = true

            override fun send(frame: String): Boolean {
                sent += JSONObject(frame)
                return true
            }
        }
    private val giveUps = mutableListOf<() -> Unit>()
    private val clock =
        object : MessageClock {
            override fun now() = 0L

            override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit {
                giveUps += work
                return { giveUps.remove(work) }
            }
        }
    private val node =
        MessageNode("asg", clock, ses = 100, reliable = setOf("bes")).apply {
            setRoutes("phone", listOf(link))
            setRoutes("bes", listOf(link))
        }
    private val overWifi = mutableListOf<Long>()
    private val wifi =
        object : MessageLink {
            override val name = "wifi"

            override fun isUp() = true

            override fun send(frame: String): Boolean = overWifi.add(JSONObject(frame).getLong("seq"))
        }
    private val results = mutableListOf<String?>()
    private var ackSeqs = 0

    private fun burst(count: Int) =
        repeat(count) { node.send("phone", "log", JSONObject().put("pad", "x".repeat(1400))) { results += it.code } }

    private fun toPhone() = sent.filter { it.getString("to") == "phone" }

    private fun ackNext() {
        val seq = toPhone()[ackSeqs++].getLong("seq")
        node.receive(
            JSONObject()
                .put("to", "asg").put("from", "phone").put("ses", 1).put("rses", 100)
                .put("kind", "ack").put("ack", seq).put("pri", 0)
                .toString(),
            link,
        )
    }

    @Test
    fun aBurstWaitsForTheAcksAndAllOfItGoesInOrder() {
        burst(30)
        assertEquals(3, toPhone().size)
        while (ackSeqs < toPhone().size) {
            ackNext()
            val held = toPhone().drop(ackSeqs).sumOf { it.toString().length }
            assertTrue("$held bytes unacked", held <= 6 * 1024)
        }
        assertEquals(30, toPhone().size)
        assertEquals(toPhone().map { it.getLong("seq") }.sorted(), toPhone().map { it.getLong("seq") })
    }

    @Test
    fun whatIsForTheBesDoesNotWaitForThePhone() {
        burst(30)
        node.send("bes", "led", JSONObject()) {}
        assertEquals("bes", sent.last().getString("to"))
    }

    @Test
    fun aMessageThePhoneNeverAcksGivesItsRoomBack() {
        burst(4)
        assertEquals(3, toPhone().size)
        giveUps.first()()
        assertEquals(4, toPhone().size)
    }

    @Test
    fun aShortMessageGoesAheadOfTheBurstThatWaits() {
        burst(30)
        node.send("phone", "button", JSONObject(), MessageNode.Options(pri = 0)) {}
        ackNext()
        assertEquals("button", toPhone()[3].getString("type"))
    }

    @Test
    fun whenThePhoneLeavesBluetoothTheWholeBurstGoesOverWifi() {
        burst(30)
        node.setRoutes("phone", listOf(wifi))
        assertEquals((1L..30L).toList(), overWifi)
    }

    @Test
    fun whenThePhoneLeavesAndComesBackTheBurstGoesOnAtOnce() {
        burst(30)
        node.setRoutes("phone", emptyList())
        assertEquals(3, toPhone().size)
        node.setRoutes("phone", listOf(link))
        assertEquals(listOf(1L, 2L, 3L, 1L, 2L, 3L), toPhone().map { it.getLong("seq") })
    }

    @Test
    fun whenThePhoneLeavesForGoodEveryMessageFailsOnce() {
        burst(30)
        node.setRoutes("phone", emptyList())
        giveUps.toList().forEach { it() }
        assertEquals(List(30) { Codes.UNREACHABLE }, results)
        assertEquals(3, toPhone().size)
    }
}
