package com.mentra.glasses.messages

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

/** A peer that restarts loses what waited on it, but not what its listeners ask the new session. */
class MessageNodeRestartTest {
    private val clock =
        object : MessageClock {
            override fun now() = 0L

            override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit = {}
        }

    private val link =
        object : MessageLink {
            override val name = "uart"

            override fun isUp() = true

            override fun send(frame: String) = true
        }

    private fun battery(ses: Long) =
        JSONObject()
            .put("to", "asg").put("from", "bes").put("ses", ses).put("seq", 1)
            .put("kind", "evt").put("type", "battery").put("pri", 1).put("body", JSONObject())
            .toString()

    @Test
    fun aRequestMadeOnHearingTheRestartIsNotLostWithTheOldSession() {
        val node = MessageNode("asg", clock, ses = 100)
        node.setRoutes("bes", listOf(link))
        val results = mutableListOf<String>()
        node.receive(battery(1), link)
        node.request("bes", "version", JSONObject()) { results += "old " + (it.code ?: "ok") }
        node.addSessionListener {
            node.request("bes", "version", JSONObject()) { results += "new " + (it.code ?: "ok") }
        }

        node.receive(battery(2), link)

        assertEquals(listOf("old peer_restarted"), results)
    }
}
