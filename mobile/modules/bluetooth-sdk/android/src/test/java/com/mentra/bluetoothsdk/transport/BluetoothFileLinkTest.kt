package com.mentra.bluetoothsdk.transport

import com.mentra.glasses.messages.MessageClock
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BluetoothFileLinkTest {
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

    private val clock = FakeClock()
    private val files = mutableListOf<Pair<String, ByteArray>>()
    private val receiver = BluetoothFileLink.Receiver(clock, { _, name, data -> files += name to data })

    private fun announce(data: ByteArray, size: Long = data.size.toLong(), sha: String = BluetoothFileLink.sha256Hex(data)): MutableList<String?> {
        val answers = mutableListOf<String?>()
        val body = JSONObject().put("id", 1).put("name", "photo.avif").put("size", size).put("sha256", sha)
        receiver.begin("asg", body) { answers += it }
        return answers
    }

    @Test
    fun bytesSplitAcrossSdusReassemble() {
        val data = ByteArray(1000) { it.toByte() }
        val answers = announce(data)
        receiver.add(data.copyOfRange(0, 1))
        receiver.add(data.copyOfRange(1, 512))
        receiver.add(data.copyOfRange(512, 1000))
        assertEquals(listOf<String?>(null), answers)
        assertEquals("photo.avif", files.single().first)
        assertArrayEquals(data, files.single().second)
    }

    @Test
    fun moreBytesThanTheSizeAnswersFileSize() {
        val data = ByteArray(10) { 7 }
        val answers = announce(data, size = 8)
        receiver.add(data)
        assertEquals(listOf<String?>(BluetoothFileLink.FILE_SIZE), answers)
        assertTrue(files.isEmpty())
    }

    @Test
    fun wrongShaAnswersFileSha256() {
        val data = ByteArray(10) { 7 }
        val answers = announce(data, sha = BluetoothFileLink.sha256Hex(ByteArray(10)))
        receiver.add(data)
        assertEquals(listOf<String?>(BluetoothFileLink.FILE_SHA256), answers)
        assertTrue(files.isEmpty())
    }

    @Test
    fun secondRequestWhileBusyAnswersBusy() {
        val data = ByteArray(10) { 1 }
        val first = announce(data)
        val second = announce(data)
        assertEquals(listOf<String?>(BluetoothFileLink.BUSY), second)
        receiver.add(data)
        assertEquals(listOf<String?>(null), first)
    }

    @Test
    fun bytesStoppingForTenSecondsAnswersFileTimeout() {
        val data = ByteArray(10) { 1 }
        val answers = announce(data)
        receiver.add(data.copyOfRange(0, 4))
        clock.advance(BluetoothFileLink.STALL_MS - 1)
        assertTrue(answers.isEmpty())
        clock.advance(1)
        assertEquals(listOf<String?>(BluetoothFileLink.FILE_TIMEOUT), answers)
        // The next file is taken.
        assertEquals(listOf<String?>(), announce(data))
    }
}
