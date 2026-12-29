package com.mentra.bluetoothsdk.transport

import android.util.Log
import com.mentra.glasses.messages.Codes
import com.mentra.glasses.messages.Envelope
import com.mentra.glasses.messages.IncomingFiles
import com.mentra.glasses.messages.MessageClock
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import com.mentra.glasses.messages.OutgoingFiles
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject

/**
 * The phone's end of the glasses messages (design_docs/platform/connectivity/glasses-messages):
 * the phone's [MessageNode], shared with the glasses' ASG client, on the phone's links, plus whole
 * files and whether the glasses are reachable.
 *
 * The transport owns each route, by type of send: messages take [MESSAGE_ROUTE], files
 * [FILE_ROUTE], the first link up in the list. Devices only say which links reach a node; no
 * feature picks a link. Files go whole over the first link to their node that is up and carries
 * them, waiting up to [fileWaitMs] for one. A link that failed a file is passed over until a link
 * changes. Files from the glasses arrive in [incomingFiles], whichever link carried their bytes.
 */
internal class GlassesTransport(
    val clock: MessageClock,
    private val fileWaitMs: Long = FILE_WAIT_MS,
    /** How often a waiting file looks for a link that came up without saying so. */
    private val fileLookMs: Long = FILE_LOOK_MS,
    ses: Long? = null,
) {
    /** The phone's node: messages and requests to the glasses' nodes. */
    val messages = if (ses == null) MessageNode(Nodes.PHONE, clock) else MessageNode(Nodes.PHONE, clock, ses)

    /** Files to the glasses over Bluetooth, and how each ended. */
    val outgoingFiles = OutgoingFiles(clock)

    /** Files from the glasses: one receiver for every link's file bytes. */
    val incomingFiles =
        IncomingFiles(
            clock,
            File(System.getProperty("java.io.tmpdir"), "glasses-files"),
            // On the link that carried the file: the glasses wait for it before the next one.
            answer = { link, id, code ->
                val body = JSONObject().put("id", id)
                if (code != null) body.put("code", code)
                messages.send(Nodes.ASG, MessageType.FILE_RESULT, body, MessageNode.Options(link = link)) {}
            },
            log = { Log.w(TAG, it) },
        )

    /** An incoming file as [appFiles] hears it: [path] is set once it arrived whole and checked. */
    data class AppFile(val name: String, val received: Long, val size: Long, val path: String?, val sha256: String?)

    /**
     * Gallery media and finished recordings go to the app on disk. The app receives their
     * progress, then the whole file, which is then the listener's. Without a listener they're refused.
     */
    @Volatile var appFiles: ((AppFile) -> Unit)? = null

    /** Every other file from the glasses, whole and checked, as bytes: the connected device's. */
    @Volatile var deviceFiles: (name: String, data: ByteArray) -> Unit = { _, _ -> }

    init {
        incomingFiles.accept = { link, name, size ->
            when {
                name.startsWith("rtc-offer-") -> link == WIFI && size in 1L..65536L
                name.startsWith(StillPhotoInbox.PREFIX) -> link == WIFI && StillPhotoInbox.accepts(name, size)
                else -> true
            }
        }
        incomingFiles.onProgress = { name, received, size ->
            if (isAppFile(name)) appFiles?.invoke(AppFile(name, received, size, null, null))
        }
        incomingFiles.onFile = { name, file, sha256 ->
            if (name.startsWith("rtc-offer-")) {
                LocalRtcSignaling.receive(name, file, this)
            } else if (name.startsWith(StillPhotoInbox.PREFIX)) {
                StillPhotoInbox.receive(name, file)
            } else if (isAppFile(name)) {
                val listener = appFiles
                listener?.invoke(AppFile(name, file.length(), file.length(), file.path, sha256))
                listener != null
            } else {
                val data = file.readBytes()
                file.delete()
                deviceFiles(name, data)
                true
            }
        }
        messages.onUnhandled = { type, from, id -> Log.w(TAG, MessageNode.unhandledLine(type, from, id)) }
        messages.addEventListener { if (it.type == MessageType.FILE_RESULT) outgoingFiles.result(it.body) }
    }

    /**
     * A file the phone sends to the glasses, or the range of it from [offset], [length] bytes long:
     * [size] and [sha256] are the whole file's.
     */
    data class OutgoingFile(
        val path: String,
        val name: String,
        val size: Long,
        val sha256: String,
        /** Too big for Bluetooth, such as a system image: only Wi-Fi carries it. */
        val needsFastLink: Boolean = false,
        val offset: Long = 0,
        val length: Long = size - offset,
    ) {
        /** The whole file, not a range of it: the links that check a file's sha256 carry only these. */
        val whole get() = offset == 0L && length == size
    }

    /** A link's way to carry whole files. */
    interface FileLink {
        val name: String

        fun isUp(): Boolean

        /** Whether it can carry [file] at all, up or not. */
        fun carries(file: OutgoingFile): Boolean

        /**
         * Sends the whole file, off the caller's thread. [done] hears once: null when the receiver
         * has it all, or why it failed. [progress] hears bytes sent of the total.
         */
        fun sendFile(to: String, file: OutgoingFile, progress: (Long, Long) -> Unit, done: (String?) -> Unit)
    }

    private inner class FileSend(
        val to: String,
        val file: OutgoingFile,
        val links: List<FileLink>,
        val deadline: Long,
        val progress: (Long, Long) -> Unit,
        val done: (MessageNode.Result) -> Unit,
    ) {
        /** Links that failed it, with the [edges] count then: passed over until a link changes. */
        val failed = HashMap<FileLink, Long>()
        var lastError: String? = null
        var sending = false
        var cancelWait: (() -> Unit)? = null
    }

    private val lock = Any()
    private val links = HashMap<String, List<MessageLink>>()
    private val fileLinks = HashMap<String, List<FileLink>>()
    private val files = LinkedHashSet<FileSend>()
    /** Counts link changes, so a link that failed a file is tried again once anything changed. */
    private var edges = 0L
    private var peer: String? = null

    /**
     * Whether the device's own link carries messages to the ASG client of glasses that don't speak
     * the glasses messages (Mentra Live): set by the device that connects them.
     */
    @Volatile var ownLinkReady: () -> Boolean = { false }

    @Volatile private var reachabilityListener: (() -> Unit)? = null

    /**
     * Whether a message reaches the glasses' ASG client now: over a route of the glasses messages,
     * or over the device's own link. The glasses count as connected while it holds, and every
     * feature asks it rather than a link's state.
     */
    fun reachable(): Boolean = messages.reachable(Nodes.ASG) || ownLinkReady()

    /** Hears every link change, after which [reachable] may read otherwise. */
    fun setReachabilityListener(listener: (() -> Unit)?) {
        reachabilityListener = listener
    }

    /** The links that carry messages to [to]; they are tried in [MESSAGE_ROUTE]'s order. */
    fun setLinks(to: String, links: List<MessageLink>) {
        val routes = links.sortedBy { routeIndex(MESSAGE_ROUTE, it.name) }
        synchronized(lock) { this.links[to] = routes }
        messages.setRoutes(to, routes)
    }

    /** The links that carry files to [to]; they are tried in [FILE_ROUTE]'s order. */
    fun setFileLinks(to: String, links: List<FileLink>) {
        val routes = links.sortedBy { routeIndex(FILE_ROUTE, it.name) }
        synchronized(lock) { fileLinks[to] = routes }
    }

    /** The links up now to [to], for status. */
    fun routes(to: String): List<String> = synchronized(lock) { links[to].orEmpty() }.filter { it.isUp() }.map { it.name }

    /** The file links up now to [to], for status. */
    fun fileRoutes(to: String): List<String> = synchronized(lock) { fileLinks[to].orEmpty() }.filter { it.isUp() }.map { it.name }

    /** Sends event [type] to [to]; [done] hears once whether it was acknowledged. */
    fun send(to: String, type: String, body: JSONObject, options: MessageNode.Options = MessageNode.Options(), done: (MessageNode.Result) -> Unit) =
        messages.send(to, type, body, options, done)

    /** [send], suspending until it was acknowledged or failed. */
    suspend fun send(to: String, type: String, body: JSONObject, options: MessageNode.Options = MessageNode.Options()): MessageNode.Result =
        suspendCancellableCoroutine { continuation -> send(to, type, body, options) { continuation.resume(it) } }

    /** [MessageNode.request], suspending until its ok or its error. */
    suspend fun request(
        to: String,
        type: String,
        body: JSONObject,
        options: MessageNode.Options = MessageNode.Options(),
        timeoutMs: Long = MessageNode.REQUEST_TIMEOUT_MS,
        onProgress: (JSONObject) -> Unit = {},
    ): MessageNode.Answer =
        suspendCancellableCoroutine { continuation ->
            messages.request(to, type, body, options, timeoutMs, onProgress) { continuation.resume(it) }
        }

    /** The text of a frame [link] carried: false when it isn't an envelope. */
    fun receive(text: String, link: MessageLink): Boolean = messages.receive(text, link)

    fun receive(message: Envelope, link: MessageLink) = messages.receive(message, link)

    /**
     * Sends [file] to [to]; [done] hears once whether the glasses have it all, and over which link.
     * It waits up to [fileWaitMs] for a link that is up and carries it.
     */
    fun sendFile(to: String, file: OutgoingFile, progress: (Long, Long) -> Unit, done: (MessageNode.Result) -> Unit) {
        val carrying = synchronized(lock) { fileLinks[to].orEmpty() }.filter { it.carries(file) }
        if (carrying.isEmpty()) {
            done(MessageNode.Result(null, Codes.UNREACHABLE, "no link carries ${file.name}"))
            return
        }
        val entry = FileSend(to, file, carrying, clock.now() + fileWaitMs, progress, done)
        synchronized(lock) { files += entry }
        tryFile(entry)
    }

    /** [sendFile], suspending until it ended. */
    suspend fun sendFile(to: String, file: OutgoingFile, progress: (Long, Long) -> Unit): MessageNode.Result =
        suspendCancellableCoroutine { continuation -> sendFile(to, file, progress) { continuation.resume(it) } }

    /** Starts [entry] on a link if one can take it, or waits for one until its deadline. */
    private fun tryFile(entry: FileSend) {
        var gaveUp = false
        val link =
            synchronized(lock) {
                if (entry !in files || entry.sending) return
                entry.cancelWait?.invoke()
                entry.cancelWait = null
                val ready = entry.links.firstOrNull { it.isUp() && entry.failed[it] != edges }
                when {
                    ready != null -> entry.sending = true
                    clock.now() >= entry.deadline -> {
                        files -= entry
                        gaveUp = true
                    }
                    // Waits for a link to change, looking again now and then in case one came up
                    // without saying so.
                    else -> entry.cancelWait = clock.schedule(minOf(fileLookMs, entry.deadline - clock.now())) { tryFile(entry) }
                }
                ready
            }
        if (gaveUp) {
            val waited = entry.links.joinToString(" or ") { it.name }
            val last = entry.lastError?.let { " (last: $it)" } ?: ""
            entry.done(MessageNode.Result(null, Codes.UNREACHABLE, "${entry.file.name} waited $fileWaitMs ms for $waited$last"))
            return
        }
        link ?: return
        link.sendFile(entry.to, entry.file, entry.progress) { error ->
            val finished =
                synchronized(lock) {
                    if (entry !in files) return@sendFile // the glasses changed meanwhile
                    entry.sending = false
                    if (error == null) files -= entry else entry.failed[link] = edges
                    error == null
                }
            if (finished) {
                entry.done(MessageNode.Result(link.name, null, null))
            } else {
                Log.w(TAG, "${entry.file.name} over ${link.name} failed: $error")
                entry.lastError = error
                tryFile(entry)
            }
        }
    }

    /**
     * The glasses the links reach: their id when a link comes up to them, null when the device is
     * disposed (forgotten, disconnected on purpose). A message never reaches other glasses than the
     * ones it was sent to: what waits fails when the device is disposed or other glasses come up,
     * as on a line that connects pair after pair.
     */
    fun peer(id: String?) {
        val waitingFiles =
            synchronized(lock) {
                val changed = id == null || (peer != null && peer != id)
                peer = id
                if (!changed) return
                files.toList().onEach { it.cancelWait?.invoke() }.also { files.clear() }
            }
        messages.reset("the glasses changed")
        waitingFiles.forEach { it.done(MessageNode.Result(null, Codes.UNREACHABLE, "the glasses changed")) }
    }

    /** A link came up or went down; links call it on each edge. */
    fun linkChanged() {
        val waitingFiles =
            synchronized(lock) {
                edges++
                files.filter { !it.sending }
            }
        messages.linkChanged()
        waitingFiles.forEach(::tryFile)
        reachabilityListener?.invoke()
    }

    companion object {
        private const val TAG = "GlassesTransport"
        const val BLUETOOTH = "bluetooth"
        const val WIFI = "wifi"
        const val BES_UPDATE = "bes-update"
        const val FILE_WAIT_MS = 3 * 60_000L
        const val FILE_LOOK_MS = 3_000L

        /** The name prefix of gallery media from the glasses: `gallery/<their gallery name>`. */
        const val GALLERY_FILES = "gallery/"

        private fun isAppFile(name: String) = name.startsWith(GALLERY_FILES) || name.startsWith("recording/")

        /** Messages' route by priority: Bluetooth, then Wi-Fi while Bluetooth is down. */
        val MESSAGE_ROUTE = listOf(BLUETOOTH, WIFI)

        /** Files' route by priority, both directions: Wi-Fi, then Bluetooth while Wi-Fi is down. */
        val FILE_ROUTE = listOf(WIFI, BLUETOOTH)

        /** A link's place in [route]; one not in it (the BES update channel) comes last. */
        private fun routeIndex(route: List<String>, name: String) = route.indexOf(name).let { if (it < 0) route.size else it }

        /** The process's one transport to the connected glasses. */
        val shared: GlassesTransport by lazy { GlassesTransport(realClock()) }

        /** Real time, with the work on one background thread. */
        fun realClock(): MessageClock {
            val timer: ScheduledExecutorService =
                Executors.newSingleThreadScheduledExecutor { Thread(it, "GlassesTransport").apply { isDaemon = true } }
            return object : MessageClock {
                override fun now(): Long = System.currentTimeMillis()

                override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit {
                    val future = timer.schedule(work, delayMs, TimeUnit.MILLISECONDS)
                    return { future.cancel(false) }
                }
            }
        }
    }
}
