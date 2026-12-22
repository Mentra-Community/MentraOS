package com.mentra.bluetoothsdk.transport

import com.mentra.glasses.messages.FileRecords
import com.mentra.glasses.messages.MessageClock
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.Nodes
import java.io.File
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Runs test-cases/glasses-transport.json, the phone-only cases the Swift port runs too. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class GlassesTransportCasesTest {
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

    private class FakeLink(override val name: String) : MessageLink {
        var up = true

        override fun isUp() = up

        override fun send(frame: String) = up
    }

    @Test
    fun theSharedCases() {
        val cases = JSONObject(File("../test-cases/glasses-transport.json").readText()).getJSONArray("cases")
        for (i in 0 until cases.length()) run(cases.getJSONObject(i))
    }

    private fun run(case: JSONObject) {
        val name = case.getString("name")
        val clock = ManualClock()
        val transport = GlassesTransport(clock, ses = 1)
        val links = linkedMapOf("bluetooth" to FakeLink("bluetooth"), "wifi" to FakeLink("wifi"))
        transport.setLinks(Nodes.ASG, links.values.toList())
        var ownLink = false
        transport.ownLinkReady = { ownLink }
        val results = mutableListOf<String>()

        val steps = case.getJSONArray("steps")
        for (s in 0 until steps.length()) {
            val step = steps.getJSONObject(s)
            val where = "$name, step ${s + 1}"
            when {
                step.has("send") -> {
                    val type = step.getString("send")
                    transport.send(Nodes.ASG, type, JSONObject()) { result ->
                        results += if (result.acked) "$type acked over ${result.link}" else "$type failed: ${result.reason}"
                    }
                }
                step.has("link") -> {
                    links.getValue(step.getString("link")).up = step.getBoolean("up")
                    transport.linkChanged()
                }
                step.has("ownLink") -> ownLink = step.getBoolean("ownLink")
                step.has("peer") -> transport.peer(if (step.isNull("peer")) null else step.getString("peer"))
                step.has("advance") -> clock.advance(step.getLong("advance"))
                step.has("expect") -> {
                    val expect = step.getJSONObject("expect")
                    if (expect.has("reachable")) assertEquals("$where: reachable", expect.getBoolean("reachable"), transport.reachable())
                    expect.optJSONArray("results")?.let { assertEquals("$where: results", strings(it), results.toList()) }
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
            to: String,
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
        val transport = GlassesTransport(clock, fileWaitMs = 600, fileLookMs = 100, ses = 1)
        val links = linkedMapOf("wifi" to FakeFileLink("wifi", true), "bluetooth" to FakeFileLink("bluetooth", false))
        // Given in the wrong order: the transport's file route puts Wi-Fi first.
        transport.setFileLinks(Nodes.ASG, links.values.reversed())
        val results = mutableListOf<String>()

        val steps = case.getJSONArray("steps")
        for (s in 0 until steps.length()) {
            val step = steps.getJSONObject(s)
            val where = "$name, step ${s + 1}"
            when {
                step.has("sendFile") -> {
                    val file = step.getString("sendFile")
                    val outgoing = GlassesTransport.OutgoingFile("/tmp/$file", file, 10, "00", step.optBoolean("fast"))
                    transport.sendFile(step.optString("to", Nodes.ASG), outgoing, { _, _ -> }) { result ->
                        results += if (result.acked) "$file sent over ${result.link}" else "$file failed: ${result.reason}"
                    }
                }
                step.has("link") -> {
                    links.getValue(step.getString("link")).up = step.getBoolean("up")
                    if (!step.optBoolean("silent")) transport.linkChanged()
                }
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

    @Test
    fun `gallery media go to the app as a file, and the rest to the device`() {
        val transport = GlassesTransport(ManualClock())
        val app = mutableListOf<GlassesTransport.AppFile>()
        val device = mutableListOf<String>()
        transport.appFiles = { app += it }
        transport.deviceFiles = { name, _ -> device += name }
        val video = ByteArray(3000) { it.toByte() }
        val sha256 = MessageDigest.getInstance("SHA-256").digest(video).joinToString("") { "%02x".format(it) }
        for (name in listOf("gallery/VID_1/base.mp4", "recording/r1", "photo/r1")) {
            transport.incomingFiles.add("wifi", FileRecords.header("f", name, video.size.toLong(), sha256))
            video.toList().chunked(1000).map { it.toByteArray() }
                .forEach { transport.incomingFiles.add("wifi", FileRecords.data(it, it.size)) }
        }

        for (name in listOf("gallery/VID_1/base.mp4", "recording/r1")) {
            val events = app.filter { it.name == name }
            val whole = events.last()
            assertEquals(sha256, whole.sha256)
            val file = File(whole.path!!)
            assertEquals(video.toList(), file.readBytes().toList())
            file.delete()
            assertEquals(listOf(1000L, 2000L, 3000L), events.dropLast(1).map { it.received })
        }
        assertEquals(listOf("photo/r1"), device)
    }

    @Test
    fun `a slow recording still reports progress between percentages`() {
        val clock = ManualClock()
        val transport = GlassesTransport(clock)
        val progress = mutableListOf<Long>()
        transport.appFiles = { progress += it.received }
        transport.incomingFiles.add("bluetooth", FileRecords.header("f", "recording/r", 100_000L, "00".repeat(32)))
        repeat(8) {
            clock.advance(5000)
            transport.incomingFiles.add("bluetooth", FileRecords.data(byteArrayOf(1), 1))
        }
        assertEquals(listOf(2L, 4L, 6L, 8L), progress)
        transport.incomingFiles.linkClosed("bluetooth")
    }

    private fun strings(array: JSONArray) = (0 until array.length()).map { array.getString(it) }
}
