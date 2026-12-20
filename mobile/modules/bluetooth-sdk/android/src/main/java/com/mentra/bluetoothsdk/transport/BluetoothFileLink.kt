package com.mentra.bluetoothsdk.transport

import com.mentra.bluetoothsdk.utils.NativeLog as Log
import com.mentra.glasses.messages.MessageClock
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import org.json.JSONObject

/**
 * Mentra Live 2's files over Bluetooth, both ways. A `file` request on the message channel
 * announces each file, {id, name, size, sha256 (hex)}; its bytes follow as raw SDUs on the file
 * channel (PSM 0xC9), with no header, until `size` bytes have arrived. The receiver checks size and
 * sha256, then answers ok, or err `file_size`, `file_sha256`, `file_timeout` (no bytes for
 * [STALL_MS]) or `busy` (a file is already coming). One file at a time each way.
 */
internal class BluetoothFileLink(
    private val node: MessageNode,
    clock: MessageClock,
    private val channel: Channel,
    /** A whole, checked file from the glasses: from, name, bytes. */
    onFile: (String, String, ByteArray) -> Unit,
) : GlassesTransport.FileLink {
    /** The file channel under the link. */
    interface Channel {
        fun isUp(): Boolean

        /** [bytes] as SDUs of at most the channel's max SDU; false when it couldn't. */
        fun send(bytes: ByteArray): Boolean
    }

    override val name = GlassesTransport.BLUETOOTH

    /** The receiving side: the file channel's bytes go to [Receiver.add]. */
    val receiver = Receiver(clock, onFile) { Log.w(TAG, it) }

    private val sendLock = Any()

    init {
        node.handle(MessageType.FILE) { request ->
            receiver.begin(request.from, request.body) { code ->
                if (code == null) request.ok() else request.fail(code, "file ${request.body.optString("name")}: $code")
            }
        }
    }

    override fun isUp() = channel.isUp()

    override fun carries(file: GlassesTransport.OutgoingFile) = !file.needsFastLink && file.whole

    override fun sendFile(to: String, file: GlassesTransport.OutgoingFile, progress: (Long, Long) -> Unit, done: (String?) -> Unit) {
        Thread({ send(to, file, progress, done) }, "BluetoothFileLink").apply { isDaemon = true }.start()
    }

    private fun send(to: String, file: GlassesTransport.OutgoingFile, progress: (Long, Long) -> Unit, done: (String?) -> Unit) {
        // One file at a time: the next waits for this one's answer.
        synchronized(sendLock) {
            val bytes =
                try {
                    File(file.path).readBytes()
                } catch (e: Exception) {
                    done("can't read ${file.path}: ${e.message}")
                    return
                }
            val answered = java.util.concurrent.CountDownLatch(1)
            var error: String? = null
            val body =
                JSONObject().put("id", System.nanoTime()).put("name", file.name).put("size", bytes.size.toLong()).put("sha256", file.sha256)
            // The answer comes once every byte arrived: allow for a slow link on top of the usual wait.
            val timeoutMs = MessageNode.REQUEST_TIMEOUT_MS + bytes.size / BYTES_PER_MS
            // The bytes go once the glasses hold the request, so they never get bytes before it.
            val delivered = java.util.concurrent.CountDownLatch(1)
            node.request(to, MessageType.FILE, body, timeoutMs = timeoutMs, onDelivered = { delivered.countDown() }) { answer ->
                if (!answer.ok) error = "${answer.code}: ${answer.message}"
                answered.countDown()
                delivered.countDown()
            }
            delivered.await()
            var sent = 0
            while (sent < bytes.size && answered.count > 0) {
                val end = minOf(sent + SLICE, bytes.size)
                if (!channel.send(bytes.copyOfRange(sent, end))) {
                    error = "the file channel closed"
                    break
                }
                sent = end
                progress(sent.toLong(), bytes.size.toLong())
            }
            if (error == null) answered.await()
            done(error)
        }
    }

    /** Files the glasses send: each announced by a `file` request, then its bytes. */
    class Receiver(
        private val clock: MessageClock,
        private val onFile: (String, String, ByteArray) -> Unit,
        private val log: (String) -> Unit = {},
    ) {
        private class Incoming(val from: String, val name: String, val size: Long, val sha256: String, val answer: (String?) -> Unit) {
            val bytes = ByteArrayOutputStream()
            var cancelStall: (() -> Unit)? = null
        }

        private val lock = Any()
        private var current: Incoming? = null

        /** A `file` request: [answer] hears null for ok, or the error code. */
        fun begin(from: String, body: JSONObject, answer: (String?) -> Unit) {
            val incoming = Incoming(from, body.optString("name"), body.optLong("size", -1), body.optString("sha256").lowercase(), answer)
            val refuse =
                synchronized(lock) {
                    when {
                        current != null -> BUSY
                        incoming.size !in 0..MAX_SIZE -> FILE_SIZE
                        else -> {
                            current = incoming
                            armStall(incoming)
                            null
                        }
                    }
                }
            if (refuse != null) {
                answer(refuse)
                return
            }
            if (incoming.size == 0L) finish(incoming)
        }

        /** Bytes from the file channel, wherever its SDUs split the file. */
        fun add(bytes: ByteArray) {
            val incoming =
                synchronized(lock) {
                    val incoming = current
                    if (incoming == null) {
                        log("${bytes.size} file bytes with no file announced, dropped")
                        return
                    }
                    incoming.bytes.write(bytes)
                    if (incoming.bytes.size() < incoming.size) {
                        armStall(incoming)
                        return
                    }
                    incoming
                }
            finish(incoming)
        }

        /** The file channel closed: the file coming is lost, and its sender hears so. */
        fun channelClosed() {
            val incoming = synchronized(lock) { current?.also { end(it) } } ?: return
            incoming.answer(FILE_TIMEOUT)
        }

        private fun finish(incoming: Incoming) {
            val data = synchronized(lock) { end(incoming) ?: return; incoming.bytes.toByteArray() }
            val code =
                when {
                    data.size.toLong() != incoming.size -> FILE_SIZE
                    sha256Hex(data) != incoming.sha256 -> FILE_SHA256
                    else -> null
                }
            incoming.answer(code)
            if (code == null) onFile(incoming.from, incoming.name, data) else log("file ${incoming.name}: $code")
        }

        /** Under [lock]: [incoming] stops being current; null when it already had. */
        private fun end(incoming: Incoming): Incoming? {
            if (current !== incoming) return null
            current = null
            incoming.cancelStall?.invoke()
            return incoming
        }

        private fun armStall(incoming: Incoming) {
            incoming.cancelStall?.invoke()
            incoming.cancelStall =
                clock.schedule(STALL_MS) {
                    val stalled = synchronized(lock) { end(incoming) } ?: return@schedule
                    log("file ${stalled.name}: no bytes for $STALL_MS ms")
                    stalled.answer(FILE_TIMEOUT)
                }
        }
    }

    companion object {
        private const val TAG = "BluetoothFileLink"
        const val BUSY = "busy"
        const val FILE_SIZE = "file_size"
        const val FILE_SHA256 = "file_sha256"
        const val FILE_TIMEOUT = "file_timeout"
        const val STALL_MS = 10_000L
        const val MAX_SIZE = 64L * 1024 * 1024
        /** Bytes per channel write, between progress reports. */
        private const val SLICE = 16 * 1024
        /** The slowest Bluetooth rate the answer's wait allows for: 5 KB/s. */
        private const val BYTES_PER_MS = 5

        fun sha256Hex(data: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
    }
}
