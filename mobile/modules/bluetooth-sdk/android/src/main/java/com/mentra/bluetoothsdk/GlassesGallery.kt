package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeout
import org.json.JSONObject

/**
 * The glasses' gallery over the glasses transport: the same calls as the app's
 * `glassesGallery.ts`. The list, fetches and acks are glasses messages; each file comes as a
 * transport file named `gallery/<name>`, over the transport's route for files, by priority.
 *
 * It takes every gallery file the glasses send: a file no fetch waits for any more (one cancelled
 * or failed) is deleted.
 */
class GlassesGallery internal constructor(
    private val transport: GlassesTransport,
    private val request: suspend (type: String, body: JSONObject, timeoutMs: Long) -> MessageNode.Answer = { type, body, timeoutMs ->
        transport.request(Nodes.ASG, type, body, timeoutMs = timeoutMs)
    },
) {
    /** One file of a capture: `primary`, or a sidecar such as its IMU data. */
    data class CaptureFile(val name: String, val size: Long, val role: String)

    /** A photo or video on the glasses. [requestId] is the photo request's, when it had one. */
    data class Capture(
        val captureId: String,
        val type: String,
        val timestamp: Long,
        val totalSize: Long,
        val files: List<CaptureFile>,
        val requestId: String?,
    )

    private class Waiter(val onProgress: (Long) -> Unit) {
        val arrived = CompletableDeferred<GlassesTransport.AppFile>()
        var file: GlassesTransport.AppFile? = null
    }

    private val waiting = mutableMapOf<String, Waiter>()

    init {
        transport.appFiles = { file ->
            if (file.path == null) {
                synchronized(waiting) { waiting[file.name] }?.onProgress?.invoke(file.received)
            } else {
                val waiter = synchronized(waiting) { waiting.remove(file.name)?.also { it.file = file } }
                if (waiter == null) File(file.path).delete() else waiter.arrived.complete(file)
            }
        }
    }

    /** Every capture on the glasses that may be synced, newest first. */
    suspend fun listCaptures(): List<Capture> {
        val captures = mutableListOf<Capture>()
        var cursor: String? = null
        do {
            val page = ask(MessageType.GALLERY_LIST, JSONObject().apply { cursor?.let { put("cursor", it) } })
            val list = page.optJSONArray("captures")
            for (i in 0 until (list?.length() ?: 0)) {
                val capture = list!!.getJSONObject(i)
                val files = capture.optJSONArray("files")
                captures += Capture(
                    captureId = capture.getString("capture_id"),
                    type = capture.optString("type"),
                    timestamp = capture.optLong("timestamp"),
                    totalSize = capture.optLong("total_size"),
                    files = (0 until (files?.length() ?: 0)).map { j ->
                        val file = files!!.getJSONObject(j)
                        CaptureFile(file.getString("name"), file.optLong("size"), file.optString("role"))
                    },
                    requestId = capture.optString("request_id").takeIf { it.isNotEmpty() },
                )
            }
            cursor = page.optString("next_cursor").takeIf { it.isNotEmpty() }
        } while (cursor != null)
        return captures
    }

    /**
     * Asks the glasses for capture file [name] (of [size] bytes) and moves it to [destination] once
     * it arrived whole and checked. Returns its sha256, in lowercase hex.
     */
    suspend fun fetchFile(name: String, size: Long, destination: File, onProgress: (Long) -> Unit = {}): String {
        val key = GlassesTransport.GALLERY_FILES + name
        val waiter = Waiter(onProgress)
        synchronized(waiting) { waiting[key] = waiter }
        var moved = false
        try {
            // The glasses answer once the file was taken, so it has arrived by then or is about to.
            ask(MessageType.GALLERY_FETCH, JSONObject().put("name", name), fetchTimeoutMs(size))
            val file = withTimeout(FILE_AFTER_ANSWER_MS) { waiter.arrived.await() }
            val received = File(file.path!!)
            destination.delete()
            if (!received.renameTo(destination)) {
                received.copyTo(destination, overwrite = true)
                received.delete()
            }
            moved = true
            return file.sha256!!.lowercase()
        } finally {
            // A file that arrived for a fetch that then failed or was cancelled is deleted; one that
            // arrives later finds no fetch waiting, and is deleted then.
            val unclaimed = synchronized(waiting) {
                if (waiting[key] === waiter) waiting.remove(key)
                waiter.file
            }
            if (!moved) unclaimed?.path?.let { File(it).delete() }
        }
    }

    /** The capture is on the phone: the glasses move it to their trash. */
    suspend fun acknowledgeCapture(captureId: String, ackId: String) {
        ask(MessageType.GALLERY_ACK, JSONObject().put("capture_id", captureId).put("ack_id", ackId))
    }

    private suspend fun ask(type: String, body: JSONObject, timeoutMs: Long = MessageNode.REQUEST_TIMEOUT_MS): JSONObject {
        val answer = request(type, body, timeoutMs)
        if (!answer.ok) throw IOException("${type} failed: ${answer.message ?: answer.code}")
        return answer.body ?: JSONObject()
    }

    private companion object {
        /** The glasses take 15 s plus size at 10 kB/s; the phone waits a little longer. */
        fun fetchTimeoutMs(size: Long) = 30_000 + (size + 9) / 10

        /** The glasses answer once the file was taken: its last event may come just after. */
        const val FILE_AFTER_ANSWER_MS = 10_000L
    }
}
