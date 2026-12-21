package com.mentra.bluetoothsdk.transport

import com.mentra.glasses.messages.FileRecords
import com.mentra.glasses.messages.OutgoingFiles
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

/**
 * Mentra Live 2's files to the glasses over Bluetooth: the shared [OutgoingFiles] on the file
 * channel (L2CAP, PSM 0xC9), which keeps a file's header before its bytes. One file at a time.
 * Files from the glasses on the same channel go to the transport's incoming files.
 */
internal class BluetoothFileLink(
    private val outgoing: OutgoingFiles,
    private val channel: Channel,
) : GlassesTransport.FileLink {
    /** The file channel under the link. */
    interface Channel {
        fun isUp(): Boolean

        /** [bytes] as SDUs of at most the channel's max SDU; false when it couldn't. */
        fun send(bytes: ByteArray): Boolean
    }

    override val name = GlassesTransport.BLUETOOTH

    private val sender = Executors.newSingleThreadExecutor { Thread(it, "BluetoothFileLink").apply { isDaemon = true } }

    private val records =
        object : OutgoingFiles.Link {
            override val maxRecord = SLICE

            override fun write(record: ByteArray) = channel.send(record)
        }

    override fun isUp() = channel.isUp()

    override fun carries(file: GlassesTransport.OutgoingFile) = !file.needsFastLink && file.whole

    override fun sendFile(to: String, file: GlassesTransport.OutgoingFile, progress: (Long, Long) -> Unit, done: (String?) -> Unit) {
        sender.execute {
            // The next file waits for this one's answer: the glasses take one at a time.
            val answered = CountDownLatch(1)
            // The answer comes once every byte arrived: allow for a slow link on top of the usual wait.
            val timeoutMs = BASE_TIMEOUT_MS + file.size / BYTES_PER_MS
            outgoing.send(records, file.name, File(file.path), timeoutMs, file.sha256, progress) { code ->
                answered.countDown()
                done(code)
            }
            answered.await()
        }
    }

    companion object {
        /** Bytes per channel write, between progress reports. */
        private const val SLICE = 16 * 1024 + FileRecords.OVERHEAD
        private const val BASE_TIMEOUT_MS = 15_000L
        /** The slowest Bluetooth rate the answer's wait allows for: 5 KB/s. */
        private const val BYTES_PER_MS = 5
    }
}
