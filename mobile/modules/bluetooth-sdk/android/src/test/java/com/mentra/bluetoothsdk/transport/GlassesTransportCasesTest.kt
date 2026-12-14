package com.mentra.bluetoothsdk.transport

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Runs test-cases/glasses-transport.json, the cases the Swift port runs too. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class GlassesTransportCasesTest {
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

    private class FakeLink(override val name: String) : GlassesTransport.MessageLink {
        var up = true
        val sent = mutableListOf<String>()

        override fun isUp() = up

        override fun send(frame: String): Boolean {
            if (!up) return false
            sent += frame
            return true
        }
    }

    private fun summary(text: String): String {
        val frame = TransportFrame.decode(text)!!
        return if (frame.ack) "ack ${frame.session}#${frame.seq}" else "msg ${frame.message!!.getString("type")} #${frame.seq}"
    }

    @Test
    fun theSharedCases() {
        val cases = JSONObject(File("../test-cases/glasses-transport.json").readText()).getJSONArray("cases")
        for (i in 0 until cases.length()) run(cases.getJSONObject(i))
    }

    private fun run(case: JSONObject) {
        val name = case.getString("name")
        val clock = ManualClock()
        val transport = GlassesTransport(clock, ackMs = 100, giveUpMs = 600, session = "p")
        val links = linkedMapOf("bluetooth" to FakeLink("bluetooth"), "wifi" to FakeLink("wifi"))
        transport.setLinks(GlassesTransport.ASG, links.values.toList())
        var served = true
        transport.served = { served }
        var ownLink = false
        transport.ownLinkReady = { ownLink }
        val delivered = mutableListOf<String>()
        val results = mutableListOf<String>()
        transport.setListener { _, message, link -> delivered += "${message.getString("type")} via $link" }

        val steps = case.getJSONArray("steps")
        for (s in 0 until steps.length()) {
            val step = steps.getJSONObject(s)
            val where = "$name, step ${s + 1}"
            when {
                step.has("send") -> {
                    val type = step.getString("send")
                    transport.send(GlassesTransport.ASG, JSONObject().put("type", type)) { result ->
                        results += if (result.acked) "$type acked over ${result.link}" else "$type failed: ${result.reason}"
                    }
                }
                step.has("link") -> {
                    links.getValue(step.getString("link")).up = step.getBoolean("up")
                    transport.linkChanged()
                }
                step.has("served") -> served = step.getBoolean("served")
                step.has("ownLink") -> ownLink = step.getBoolean("ownLink")
                step.has("peer") -> transport.peer(if (step.isNull("peer")) null else step.getString("peer"))
                step.has("advance") -> clock.advance(step.getLong("advance"))
                step.has("ack") ->
                    transport.receive(
                        TransportFrame(true, GlassesTransport.ASG, "p", step.getLong("ack"), null),
                        links.getValue(step.getString("on")),
                    )
                step.has("receive") -> {
                    val r = step.getJSONObject("receive")
                    val frame =
                        TransportFrame.message(
                            GlassesTransport.ASG,
                            r.getString("session"),
                            r.getLong("seq"),
                            JSONObject().put("type", r.getString("type")),
                        )
                    transport.receive(frame.encode(), links.getValue(step.getString("on")))
                }
                step.has("receiveText") ->
                    assertEquals(
                        where,
                        step.getBoolean("frame"),
                        transport.receive(step.getString("receiveText"), links.getValue(step.getString("on"))),
                    )
                step.has("expect") -> {
                    val expect = step.getJSONObject("expect")
                    expect.optJSONObject("sent")?.let { sent ->
                        for (link in sent.keys()) {
                            assertEquals("$where: $link sent", strings(sent.getJSONArray(link)), links.getValue(link).sent.map(::summary))
                        }
                    }
                    if (expect.has("reachable")) assertEquals("$where: reachable", expect.getBoolean("reachable"), transport.reachable())
                    expect.optJSONArray("delivered")?.let { assertEquals("$where: delivered", strings(it), delivered.toList()) }
                    expect.optJSONArray("results")?.let { assertEquals("$where: results", strings(it), results.toList()) }
                    links.values.forEach { it.sent.clear() }
                    delivered.clear()
                    results.clear()
                }
                else -> error("$where: unknown step $step")
            }
        }
    }

    private class FakeFileLink(override val name: String, private val fast: Boolean) : GlassesTransport.FileLink {
        var up = true
        val started = mutableListOf<String>()
        val inFlight = mutableListOf<(String?) -> Unit>()

        override fun isUp() = up

        override fun carries(file: GlassesTransport.OutgoingFile) = fast || !file.needsFastLink

        override fun sendFile(
            endpoint: String,
            file: GlassesTransport.OutgoingFile,
            progress: (Long, Long) -> Unit,
            done: (String?) -> Unit,
        ) {
            started += file.name
            inFlight += done
        }
    }

    @Test
    fun theSharedFileCases() {
        val cases = JSONObject(File("../test-cases/glasses-transport.json").readText()).getJSONArray("fileCases")
        for (i in 0 until cases.length()) runFiles(cases.getJSONObject(i))
    }

    private fun runFiles(case: JSONObject) {
        val name = case.getString("name")
        val clock = ManualClock()
        val transport = GlassesTransport(clock, ackMs = 100, giveUpMs = 600, session = "p", fileWaitMs = 600)
        val links = linkedMapOf("wifi" to FakeFileLink("wifi", true), "bluetooth" to FakeFileLink("bluetooth", false))
        transport.setFileLinks(GlassesTransport.ASG, links.values.toList())
        var served = true
        transport.served = { served }
        val results = mutableListOf<String>()

        val steps = case.getJSONArray("steps")
        for (s in 0 until steps.length()) {
            val step = steps.getJSONObject(s)
            val where = "$name, step ${s + 1}"
            when {
                step.has("sendFile") -> {
                    val file = step.getString("sendFile")
                    val outgoing = GlassesTransport.OutgoingFile("/tmp/$file", file, 10, "00", step.optBoolean("fast"))
                    transport.sendFile(step.optString("endpoint", GlassesTransport.ASG), outgoing, { _, _ -> }) { result ->
                        results += if (result.acked) "$file sent over ${result.link}" else "$file failed: ${result.reason}"
                    }
                }
                step.has("link") -> {
                    links.getValue(step.getString("link")).up = step.getBoolean("up")
                    if (!step.optBoolean("silent")) transport.linkChanged()
                }
                step.has("served") -> served = step.getBoolean("served")
                step.has("peer") -> transport.peer(if (step.isNull("peer")) null else step.getString("peer"))
                step.has("advance") -> clock.advance(step.getLong("advance"))
                step.has("finish") ->
                    links.getValue(step.getString("finish")).inFlight.removeAt(0)(
                        if (step.has("error")) step.getString("error") else null,
                    )
                step.has("expect") -> {
                    val expect = step.getJSONObject("expect")
                    expect.optJSONObject("started")?.let { started ->
                        for (link in started.keys()) {
                            assertEquals("$where: $link started", strings(started.getJSONArray(link)), links.getValue(link).started.toList())
                        }
                    }
                    expect.optJSONArray("results")?.let { assertEquals("$where: results", strings(it), results.toList()) }
                    links.values.forEach { it.started.clear() }
                    results.clear()
                }
                else -> error("$where: unknown step $step")
            }
        }
    }

    private fun strings(array: JSONArray) = (0 until array.length()).map { array.getString(it) }
}
