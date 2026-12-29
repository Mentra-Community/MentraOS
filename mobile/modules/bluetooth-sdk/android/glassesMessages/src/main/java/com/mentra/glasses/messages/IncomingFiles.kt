package com.mentra.glasses.messages

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import org.json.JSONObject

/**
 * Files another node sends to this one: one receiver, whichever link carries them. Each link hands
 * over its bytes as they come, [FileRecords]: a file's header, then its data. Once `size` bytes
 * arrived and the sha256 matches, [onFile] takes the file. [answer] hears how each file ended, and
 * the link that carried it, for its sender: null, or `file_size`, `file_sha256`, `file_timeout` (no bytes for [STALL_MS], or the
 * link carrying them closed), `busy` (a file is already coming on another link) or `failed`
 * (nothing took it, or no room). One file at a time.
 *
 * A file streams to [directory], so its size never weighs on memory.
 */
class IncomingFiles(
    private val clock: MessageClock,
    private val directory: File,
    private val answer: (link: String, id: String, code: String?) -> Unit,
    private val log: (String) -> Unit = {},
) {
    /** A whole, checked file: its name, where it lies and its sha256. True when taken: it is then the listener's. */
    @Volatile var onFile: (name: String, file: File, sha256: String) -> Boolean = { _, _, _ -> false }

    /** A file's header arrived: its bytes follow. */
    @Volatile var accept: (link: String, name: String, size: Long) -> Boolean = { _, _, _ -> true }
    @Volatile var onStart: (name: String) -> Unit = {}

    /** Report each percent, or continued progress on a slow file before an observer times out. */
    @Volatile var onProgress: (name: String, received: Long, size: Long) -> Unit = { _, _, _ -> }

    private class Incoming(
        val link: String,
        val id: String,
        val name: String,
        val size: Long,
        val sha256: String,
        val file: File,
    ) {
        val out = FileOutputStream(file)
        val digest: MessageDigest = MessageDigest.getInstance("SHA-256")
        var received = 0L
        var percent = 0L
        var lastProgress = 0L
        var cancelStall: (() -> Unit)? = null
    }

    private val lock = Any()
    private val readers = HashMap<String, FileRecords.Reader>()
    private var current: Incoming? = null

    init {
        // Files left by an earlier process: nobody takes them now.
        directory.deleteRecursively()
    }

    /** The name of the file coming now, or null. */
    fun receiving(): String? = synchronized(lock) { current?.name }

    /** Bytes [link] carried, in its order. Each link has one reading thread. */
    fun add(link: String, bytes: ByteArray) {
        val reader =
            synchronized(lock) {
                readers.getOrPut(link) {
                    FileRecords.Reader(
                        onHeader = { begin(link, it) },
                        onData = { data, offset, length -> append(link, data, offset, length) },
                        onUnreadable = { log("$link: $it, dropped") },
                    )
                }
            }
        reader.add(bytes)
    }

    /** [link] closed, or starts a new stream: the file it carried is lost, and its sender hears so. */
    fun linkClosed(link: String) {
        val lost =
            synchronized(lock) {
                readers.remove(link)
                current?.takeIf { it.link == link }?.also { end(it) }
            } ?: return
        fail(lost, FILE_TIMEOUT)
    }

    private fun begin(link: String, header: JSONObject) {
        // One link carries one file at a time: what the last one misses won't come.
        synchronized(lock) { current?.takeIf { it.link == link }?.also { end(it) } }?.let { fail(it, FILE_SIZE) }
        val id = header.optString("id")
        val name = header.optString("name")
        val size = header.optLong("size", -1)
        val refused =
            synchronized(lock) {
                when {
                    current != null -> BUSY
                    size < 0 || !accept(link, name, size) -> FILE_SIZE
                    else ->
                        try {
                            directory.mkdirs()
                            val file = File.createTempFile("file", null, directory)
                            current = Incoming(link, id, name, size, header.optString("sha256").lowercase(), file)
                            armStall(current!!)
                            null
                        } catch (e: IOException) {
                            log("file $name: no room: ${e.message}")
                            Codes.FAILED
                        }
                }
            }
        if (refused != null) {
            log("file $name refused: $refused")
            answer(link, id, refused)
            return
        }
        onStart(name)
        if (size == 0L) finish(link)
    }

    private fun append(link: String, bytes: ByteArray, offset: Int, length: Int) {
        var broken: Incoming? = null
        var progress: Incoming? = null
        val complete =
            synchronized(lock) {
                // Data of a file refused or given up: it goes nowhere, up to the next header.
                val incoming = current?.takeIf { it.link == link } ?: return
                try {
                    incoming.out.write(bytes, offset, length)
                } catch (e: IOException) {
                    log("file ${incoming.name}: write failed: ${e.message}")
                    end(incoming)
                    broken = incoming
                    return@synchronized false
                }
                incoming.digest.update(bytes, offset, length)
                incoming.received += length
                armStall(incoming)
                val percent = if (incoming.size > 0) incoming.received * 100 / incoming.size else 100
                val now = clock.now()
                if (percent != incoming.percent || now - incoming.lastProgress >= STALL_MS) {
                    incoming.lastProgress = now
                    incoming.percent = percent
                    progress = incoming
                }
                incoming.received >= incoming.size
            }
        broken?.let { fail(it, Codes.FAILED) }
        progress?.let { onProgress(it.name, it.received, it.size) }
        if (complete) finish(link)
    }

    private fun finish(link: String) {
        val incoming = synchronized(lock) { current?.takeIf { it.link == link }?.also { end(it) } } ?: return
        val sha256 = incoming.digest.digest().joinToString("") { "%02x".format(it) }
        when {
            incoming.received != incoming.size -> fail(incoming, FILE_SIZE)
            sha256 != incoming.sha256 -> fail(incoming, FILE_SHA256)
            else -> {
                val taken =
                    try {
                        onFile(incoming.name, incoming.file, sha256)
                    } catch (e: Exception) {
                        log("file ${incoming.name}: its receiver failed: $e")
                        false
                    }
                if (taken) answer(link, incoming.id, null) else fail(incoming, Codes.FAILED)
            }
        }
    }

    private fun fail(incoming: Incoming, code: String) {
        log("file ${incoming.name}: $code after ${incoming.received} of ${incoming.size} bytes")
        incoming.file.delete()
        answer(incoming.link, incoming.id, code)
    }

    /** Under [lock]: [incoming], the current file, stops being it. */
    private fun end(incoming: Incoming) {
        current = null
        incoming.cancelStall?.invoke()
        runCatching { incoming.out.close() }
    }

    private fun armStall(incoming: Incoming) {
        incoming.cancelStall?.invoke()
        incoming.cancelStall =
            clock.schedule(STALL_MS) {
                synchronized(lock) {
                    if (current !== incoming) return@schedule
                    end(incoming)
                }
                fail(incoming, FILE_TIMEOUT)
            }
    }

    companion object {
        const val BUSY = "busy"
        const val FILE_SIZE = "file_size"
        const val FILE_SHA256 = "file_sha256"
        const val FILE_TIMEOUT = "file_timeout"
        const val STALL_MS = 10_000L
    }
}
