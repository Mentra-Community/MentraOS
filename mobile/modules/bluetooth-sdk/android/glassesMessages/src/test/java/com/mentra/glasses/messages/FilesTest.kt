package com.mentra.glasses.messages

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** A file from [OutgoingFiles] to [IncomingFiles], and what the receiver answers. */
class FilesTest {
    private class FakeClock : MessageClock {
        var time = 0L
        val timers = mutableListOf<Pair<Long, () -> Unit>>()

        override fun now() = time

        override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit {
            val timer = (time + delayMs) to work
            timers += timer
            return { timers.remove(timer) }
        }

        fun advance(ms: Long) {
            time += ms
            timers.filter { it.first <= time }.forEach { timers.remove(it); it.second() }
        }
    }

    @get:Rule val tmp = TemporaryFolder()
    private val clock = FakeClock()
    private val answers = mutableListOf<String?>()
    private val files = mutableListOf<Pair<String, ByteArray>>()
    private val incoming by lazy {
        IncomingFiles(clock, File(tmp.root, "in"), { _, _, code -> answers += code }).apply {
            onFile = { name, file, _ -> files.add(name to file.readBytes()) }
        }
    }
    private val outgoing = OutgoingFiles(clock)

    /** Keeps the records it carried. */
    private class Records(override val maxRecord: Int = 1000) : OutgoingFiles.Link {
        val all = mutableListOf<ByteArray>()

        override fun write(record: ByteArray) = all.add(record)
    }

    private fun recordsOf(data: ByteArray, name: String = "photo/r1"): List<ByteArray> {
        val file = tmp.newFile().apply { writeBytes(data) }
        return Records().also { outgoing.send(it, name, file, 1000) {} }.all
    }

    @Test
    fun aFileArrivesWholeHoweverItsLinkSplitsIt() {
        val data = ByteArray(5000) { it.toByte() }
        val stream = recordsOf(data).reduce { a, b -> a + b }
        stream.toList().chunked(333).forEach { incoming.add("bluetooth", it.toByteArray()) }
        assertEquals(listOf<String?>(null), answers)
        assertEquals("photo/r1", files.single().first)
        assertArrayEquals(data, files.single().second)
    }

    @Test
    fun theSharedStreamReads() {
        val case = JSONObject(File("../../test-cases/glasses-messages.json").readText()).getJSONObject("fileRecords")
        val stream = case.getString("stream").chunked(2).map { it.toInt(16).toByte() }
        stream.forEach { incoming.add("wifi", byteArrayOf(it)) }
        assertEquals(case.getString("name"), files.single().first)
        assertEquals(case.getString("content"), String(files.single().second))
    }

    @Test
    fun aCancelledFileStopsAndEndsCancelled() {
        val file = tmp.newFile().apply { writeBytes(ByteArray(5000)) }
        val written = mutableListOf<ByteArray>()
        val ends = mutableListOf<String?>()
        val link =
            object : OutgoingFiles.Link {
                override val maxRecord = 1000

                override fun write(record: ByteArray): Boolean {
                    written += record
                    if (written.size == 2) outgoing.cancel("photo/r1")
                    return true
                }
            }
        outgoing.send(link, "photo/r1", file, 1000) { ends += it }
        assertEquals(2, written.size)
        assertEquals(listOf<String?>(OutgoingFiles.CANCELLED), ends)
    }

    @Test
    fun theHeaderGoesFirstAndNothingWaitsForAnAnswer() {
        val records = recordsOf(ByteArray(3000))
        assertEquals(FileRecords.HEADER, records.first()[0])
        assertEquals(listOf(995, 995, 995, 15), records.drop(1).map { it.size - FileRecords.OVERHEAD })
    }

    @Test
    fun aLostRecordFailsItsFileAndTheNextOneArrives() {
        val broken = recordsOf(ByteArray(3000) { 1 }).toMutableList().apply { removeAt(2) }
        broken.forEach { incoming.add("bluetooth", it) }
        assertEquals(emptyList<String?>(), answers)
        recordsOf(byteArrayOf(7)).forEach { incoming.add("bluetooth", it) }
        assertEquals(listOf(IncomingFiles.FILE_SIZE, null), answers)
        assertArrayEquals(byteArrayOf(7), files.single().second)
    }

    @Test
    fun aWrongByteFailsItsSha256() {
        val records = recordsOf(ByteArray(10))
        records.last()[9] = 1
        records.forEach { incoming.add("wifi", it) }
        assertEquals(listOf<String?>(IncomingFiles.FILE_SHA256), answers)
    }

    @Test
    fun aFileOnAnotherLinkMeanwhileIsBusy() {
        val first = recordsOf(ByteArray(10))
        incoming.add("bluetooth", first[0])
        recordsOf(ByteArray(10)).forEach { incoming.add("wifi", it) }
        incoming.add("bluetooth", first[1])
        assertEquals(listOf(IncomingFiles.BUSY, null), answers)
    }

    @Test
    fun aFileThatStallsOrWhoseLinkClosesTimesOut() {
        val records = recordsOf(ByteArray(10))
        incoming.add("bluetooth", records[0])
        clock.advance(IncomingFiles.STALL_MS)
        incoming.add("wifi", records[0])
        incoming.linkClosed("wifi")
        assertEquals(listOf<String?>(IncomingFiles.FILE_TIMEOUT, IncomingFiles.FILE_TIMEOUT), answers)
    }

    @Test
    fun theSenderHearsTheResultOrThatNoneCame() {
        val ends = mutableListOf<String?>()
        val file = tmp.newFile().apply { writeBytes(byteArrayOf(1)) }
        val link = Records()
        outgoing.send(link, "a", file, 1000) { ends += it }
        val id = JSONObject(String(link.all[0], FileRecords.OVERHEAD, link.all[0].size - FileRecords.OVERHEAD)).getString("id")
        outgoing.result(JSONObject().put("id", id))
        outgoing.send(link, "b", file, 1000) { ends += it }
        clock.advance(1000)
        assertEquals(listOf(null, Codes.TIMEOUT), ends)
    }

    @Test
    fun aLinkThatClosesFailsTheFileItCarriedAtOnceAndNoOther() {
        val ends = mutableListOf<String>()
        val file = tmp.newFile().apply { writeBytes(byteArrayOf(1)) }
        val wifi = Records()
        outgoing.send(wifi, "a", file, 1000) { ends += "a $it" }
        outgoing.send(Records(), "b", file, 1000) { ends += "b $it" }
        outgoing.linkClosed(wifi)
        assertEquals(listOf("a ${Codes.UNREACHABLE}"), ends)
    }
}
