package com.mentra.glasses.messages

import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/**
 * Sends files over a link the caller chose, as [FileRecords]: the header goes first on that same
 * link, which keeps it before the bytes, so nothing waits for a message to cross another link. The
 * receiver answers with a `file_result` message `{id}`, with a `code` when it failed; the host hands
 * it to [result]. A file streams from disk, so its size never weighs on memory.
 */
class OutgoingFiles(private val clock: MessageClock) {
    /** One physical link's way to carry a file's records, in order. */
    interface Link {
        /** The most bytes of one record: what the link carries, or loses, whole. */
        val maxRecord: Int

        /** File [name] starts, [id] its own: its [write]s follow, then [end]. False when the link can't take one now. */
        fun begin(id: String, name: String): Boolean = true

        /** Carries one whole record. False once it can't: the file then failed. */
        fun write(record: ByteArray): Boolean

        /** The file's last record was written, or ([whole] false) it stops here. False when the link lost it. */
        fun end(whole: Boolean): Boolean = true
    }

    private class Sending(val link: Link, val name: String, val done: (String?) -> Unit) {
        @Volatile var cancelTimeout: (() -> Unit)? = null
    }

    private val sending = ConcurrentHashMap<String, Sending>()

    /**
     * Sends [file] as [name] over [link], and returns once the link took it or it failed. [done]
     * hears its end once: null when the receiver has it whole, or the error code; [Codes.TIMEOUT]
     * when no answer came [timeoutMs] after the start, [Codes.UNREACHABLE] when the link stopped.
     */
    fun send(
        link: Link,
        name: String,
        file: File,
        timeoutMs: Long,
        sha256: String? = null,
        onProgress: (Long, Long) -> Unit = { _, _ -> },
        done: (String?) -> Unit,
    ) {
        send(link, name, timeoutMs, done) { id ->
            val digest = sha256 ?: sha256Hex(file)
            FileInputStream(file).use { write(link, id, name, it, file.length(), digest, onProgress) }
        }
    }

    /** Same file records and acknowledgement for in-memory data, without a temporary disk copy. */
    fun sendBytes(link: Link, name: String, bytes: ByteArray, timeoutMs: Long, done: (String?) -> Unit) {
        send(link, name, timeoutMs, done) { id ->
            write(link, id, name, bytes.inputStream(), bytes.size.toLong(), sha256Hex(bytes)) { _, _ -> }
        }
    }

    private fun send(link: Link, name: String, timeoutMs: Long, done: (String?) -> Unit, write: (String) -> Boolean) {
        val id = UUID.randomUUID().toString()
        val entry = Sending(link, name, done)
        sending[id] = entry
        entry.cancelTimeout = clock.schedule(timeoutMs) { end(id, Codes.TIMEOUT) }
        if (!link.begin(id, name)) return end(id, Codes.UNREACHABLE)
        var whole = false
        try {
            whole = write(id)
        } catch (e: IOException) {
            end(id, Codes.FAILED)
        } finally {
            if (!link.end(whole) || !whole) end(id, Codes.UNREACHABLE)
        }
    }

    /** False when the link stopped, or the file already ended. */
    private fun write(link: Link, id: String, name: String, input: InputStream, size: Long, sha256: String, onProgress: (Long, Long) -> Unit): Boolean {
        if (!link.write(FileRecords.header(id, name, size, sha256))) return false
        val chunk = ByteArray(minOf(link.maxRecord - FileRecords.OVERHEAD, FileRecords.MAX_PAYLOAD))
        var sent = 0L
        while (sent < size) {
            if (!sending.containsKey(id)) return false
            val read = fill(input, chunk, minOf(size - sent, chunk.size.toLong()).toInt())
            if (!link.write(FileRecords.data(chunk, read))) return false
            sent += read
            onProgress(sent, size)
        }
        return true
    }

    /** The file [name] is no longer wanted: it ends as [CANCELLED], and its link takes no more of it. */
    fun cancel(name: String) {
        sending.filterValues { it.name == name }.keys.forEach { end(it, CANCELLED) }
    }

    /** The receiver's `file_result`. */
    fun result(body: JSONObject) {
        end(body.optString("id"), if (body.isNull("code")) null else body.optString("code"))
    }

    /**
     * [link] closed: what it still carried may be lost whole, written or not, so each file on it
     * without its answer fails now rather than at its timeout.
     */
    fun linkClosed(link: Link) {
        sending.filterValues { it.link === link }.keys.forEach { end(it, Codes.UNREACHABLE) }
    }

    private fun end(id: String, code: String?) {
        val entry = sending.remove(id) ?: return
        entry.cancelTimeout?.invoke()
        entry.done(code)
    }

    private fun fill(input: InputStream, chunk: ByteArray, length: Int): Int {
        var read = 0
        while (read < length) {
            val n = input.read(chunk, read, length - read)
            if (n < 0) throw IOException("the file got shorter")
            read += n
        }
        return read
    }

    companion object {
        const val CANCELLED = "cancelled"

        @JvmStatic
        fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

        /** The file's SHA-256 in lowercase hex, read a chunk at a time. */
        @JvmStatic
        fun sha256Hex(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val chunk = ByteArray(FileRecords.MAX_PAYLOAD)
            FileInputStream(file).use { input ->
                while (true) {
                    val n = input.read(chunk)
                    if (n < 0) break
                    digest.update(chunk, 0, n)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
    }
}
