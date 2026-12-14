package com.mentra.bluetoothsdk.transport

import android.util.Log
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject

/**
 * The phone's end of the glasses transport (design_docs/platform/connectivity/glasses-transport):
 * messages between the phone and an endpoint on the glasses, over whichever link is up. The
 * glasses' end (mentra_live_2's `io/transport/GlassesTransport`) has the same shape.
 *
 * Messages go over the first link of the endpoint that is up (Bluetooth, then Wi-Fi). Each carries
 * a sequence number in this side's session. A send ends when the glasses acknowledge it; one
 * nobody acknowledged is tried again after [ackMs] on whichever link is up then, until [giveUpMs].
 * The glasses' messages are acknowledged on the link they came on, every copy, and delivered once.
 *
 * Files go whole over the first link of the endpoint that is up and carries them, waiting up to
 * [fileWaitMs] for one. A link that failed a file is passed over until a link changes.
 *
 * Links stay below and don't know the envelope. An endpoint is reachable only while the connected
 * glasses serve the transport ([served]): on glasses that don't, a send fails at once.
 */
internal class GlassesTransport(
    private val clock: Clock,
    private val ackMs: Long = ACK_MS,
    private val giveUpMs: Long = GIVE_UP_MS,
    private val session: String = newSession(),
    private val fileWaitMs: Long = FILE_WAIT_MS,
) {
    /** A link's way to carry whole frames. */
    interface MessageLink {
        val name: String

        fun isUp(): Boolean

        /** Hands one frame to the link; false when it can't take it now. */
        fun send(frame: String): Boolean
    }

    /** A file the phone sends to the glasses. */
    data class OutgoingFile(
        val path: String,
        val name: String,
        val size: Long,
        val sha256: String,
        /** Too big for Bluetooth, such as a system image: only Wi-Fi carries it. */
        val needsFastLink: Boolean = false,
    )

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
        fun sendFile(endpoint: String, file: OutgoingFile, progress: (Long, Long) -> Unit, done: (String?) -> Unit)
    }

    /** Time, and work later. Tests drive it by hand. */
    interface Clock {
        fun now(): Long

        fun schedule(delayMs: Long, work: () -> Unit): () -> Unit
    }

    /** How a send ended: acknowledged over [link], or failed for [reason]. */
    data class Result(val acked: Boolean, val link: String?, val reason: String?)

    fun interface MessageListener {
        fun onMessage(endpoint: String, message: JSONObject, link: String)
    }

    private inner class Pending(
        val frame: TransportFrame,
        val deadline: Long,
        val done: (Result) -> Unit,
    ) {
        var cancelRetry: (() -> Unit)? = null
    }

    private inner class FileSend(
        val endpoint: String,
        val file: OutgoingFile,
        val links: List<FileLink>,
        val deadline: Long,
        val progress: (Long, Long) -> Unit,
        val done: (Result) -> Unit,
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
    private var nextSeq = 0L
    private val pending = HashMap<Long, Pending>()
    private var peer: String? = null
    private val repeats = HashMap<String, RepeatFilter>()
    @Volatile private var listener: MessageListener? = null

    /** Whether the connected glasses serve the transport now; set by the device that connects them. */
    @Volatile var served: () -> Boolean = { false }

    /**
     * Whether the device's own link carries messages to glasses that don't serve the transport
     * (Mentra Live): set by the device that connects them.
     */
    @Volatile var ownLinkReady: () -> Boolean = { false }

    @Volatile private var reachabilityListener: (() -> Unit)? = null

    /**
     * Whether a message reaches the glasses' ASG client now: over any of the transport's links to
     * glasses that serve it, or over the device's own link to glasses that don't. The glasses count
     * as connected while it holds, and every feature asks it rather than a link's state.
     */
    fun reachable(): Boolean = if (served()) linksOf(ASG).any { it.isUp() } else ownLinkReady()

    /** Hears every link change, after which [reachable] may read otherwise. */
    fun setReachabilityListener(listener: (() -> Unit)?) {
        reachabilityListener = listener
    }

    /** The links that reach [endpoint], first choice first. */
    fun setLinks(endpoint: String, routes: List<MessageLink>) {
        synchronized(lock) { links[endpoint] = routes }
    }

    /** The links that carry files to [endpoint], first choice first. */
    fun setFileLinks(endpoint: String, routes: List<FileLink>) {
        synchronized(lock) { fileLinks[endpoint] = routes }
    }

    fun setListener(listener: MessageListener?) {
        this.listener = listener
    }

    /** The links up now to [endpoint], for status. */
    fun routes(endpoint: String): List<String> =
        if (!served()) emptyList() else linksOf(endpoint).filter { it.isUp() }.map { it.name }

    /** The file links up now to [endpoint], for status. */
    fun fileRoutes(endpoint: String): List<String> =
        if (!served()) emptyList() else synchronized(lock) { fileLinks[endpoint].orEmpty() }.filter { it.isUp() }.map { it.name }

    private fun linksOf(endpoint: String): List<MessageLink> = synchronized(lock) { links[endpoint].orEmpty() }

    /**
     * Sends [file] to [endpoint]; [done] hears once whether the glasses have it all, and over which
     * link. It waits up to [fileWaitMs] for a link that is up and carries it.
     */
    fun sendFile(endpoint: String, file: OutgoingFile, progress: (Long, Long) -> Unit, done: (Result) -> Unit) {
        if (!served()) {
            done(Result(false, null, "the glasses don't serve the transport"))
            return
        }
        val carrying = synchronized(lock) { fileLinks[endpoint].orEmpty() }.filter { it.carries(file) }
        if (carrying.isEmpty()) {
            done(Result(false, null, "no link carries ${file.name}"))
            return
        }
        val entry = FileSend(endpoint, file, carrying, clock.now() + fileWaitMs, progress, done)
        synchronized(lock) { files += entry }
        tryFile(entry)
    }

    /** [sendFile], suspending until it ended. */
    suspend fun sendFile(endpoint: String, file: OutgoingFile, progress: (Long, Long) -> Unit): Result =
        suspendCancellableCoroutine { continuation -> sendFile(endpoint, file, progress) { continuation.resume(it) } }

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
                    else -> entry.cancelWait = clock.schedule(minOf(ackMs, entry.deadline - clock.now())) { tryFile(entry) }
                }
                ready
            }
        if (gaveUp) {
            val waited = entry.links.joinToString(" or ") { it.name }
            val last = entry.lastError?.let { " (last: $it)" } ?: ""
            entry.done(Result(false, null, "${entry.file.name} waited $fileWaitMs ms for $waited$last"))
            return
        }
        link ?: return
        link.sendFile(entry.endpoint, entry.file, entry.progress) { error ->
            val finished =
                synchronized(lock) {
                    if (entry !in files) return@sendFile // the glasses changed meanwhile
                    entry.sending = false
                    if (error == null) files -= entry else entry.failed[link] = edges
                    error == null
                }
            if (finished) {
                entry.done(Result(true, link.name, null))
            } else {
                Log.w(TAG, "${entry.file.name} over ${link.name} failed: $error")
                entry.lastError = error
                tryFile(entry)
            }
        }
    }

    /** Sends [message] to [endpoint]; [done] hears once whether the glasses acknowledged it. */
    fun send(endpoint: String, message: JSONObject, done: (Result) -> Unit) {
        if (!served()) {
            done(Result(false, null, "the glasses don't serve the transport"))
            return
        }
        val entry =
            synchronized(lock) {
                val seq = ++nextSeq
                Pending(TransportFrame.message(endpoint, session, seq, message), clock.now() + giveUpMs, done)
                    .also { pending[seq] = it }
            }
        attempt(entry)
    }

    /** [send], suspending until the glasses acknowledged it or it failed. */
    suspend fun send(endpoint: String, message: JSONObject): Result =
        suspendCancellableCoroutine { continuation -> send(endpoint, message) { continuation.resume(it) } }

    private fun attempt(entry: Pending) {
        val gaveUp =
            synchronized(lock) {
                if (pending[entry.frame.seq] !== entry) return // acknowledged meanwhile
                if (clock.now() >= entry.deadline) {
                    pending.remove(entry.frame.seq)
                    true
                } else {
                    // Waits for the acknowledgement, or for a link to come up, then tries again.
                    entry.cancelRetry = clock.schedule(ackMs) { attempt(entry) }
                    false
                }
            }
        if (gaveUp) {
            Log.w(TAG, "No acknowledgement for ${entry.frame.message?.optString("type")} (seq ${entry.frame.seq})")
            entry.done(Result(false, null, "no acknowledgement"))
            return
        }
        // Outside the lock: a link may call back into the transport.
        val encoded = entry.frame.encode()
        linksOf(entry.frame.endpoint).firstOrNull { it.isUp() && it.send(encoded) }
    }

    /**
     * The glasses the links reach: their id when a link comes up to them, null when the device is
     * disposed (forgotten, disconnected on purpose). A message never reaches other glasses than the
     * ones it was sent to: what waits fails when the device is disposed or other glasses come up,
     * as on a line that connects pair after pair.
     */
    fun peer(id: String?) {
        val failed =
            synchronized(lock) {
                val changed = id == null || (peer != null && peer != id)
                peer = id
                if (!changed) return
                val waitingFiles = files.toList().onEach { it.cancelWait?.invoke() }.also { files.clear() }
                pending.values.toList().onEach { it.cancelRetry?.invoke() }.also { pending.clear() } to waitingFiles
            }
        failed.first.sortedBy { it.frame.seq }.forEach { it.done(Result(false, null, "the glasses changed")) }
        failed.second.forEach { it.done(Result(false, null, "the glasses changed")) }
    }

    /** A link came up: what waits goes now rather than at its next retry. Links call it on each edge. */
    fun linkChanged() {
        val (waiting, waitingFiles) =
            synchronized(lock) {
                edges++
                pending.values.toList().onEach {
                    it.cancelRetry?.invoke()
                    it.cancelRetry = null
                } to files.filter { !it.sending }
            }
        waiting.sortedBy { it.frame.seq }.forEach(::attempt)
        waitingFiles.forEach(::tryFile)
        reachabilityListener?.invoke()
    }

    /**
     * The text of a frame [link] carried for [endpoint]: the glasses' message, acknowledged there
     * and delivered once, or their acknowledgement of ours. False when it isn't a transport frame.
     */
    fun receive(text: String, link: MessageLink): Boolean {
        val frame = TransportFrame.decode(text) ?: return false
        receive(frame, link)
        return true
    }

    fun receive(frame: TransportFrame, link: MessageLink) {
        if (frame.ack) {
            if (frame.session != session) return // ours from before a restart
            val entry = synchronized(lock) { pending.remove(frame.seq) } ?: return
            entry.cancelRetry?.invoke()
            entry.done(Result(true, link.name, null))
            return
        }
        // Acknowledge every copy, so a sender retrying one whose ack was lost stops; deliver once.
        link.send(frame.ackFrame().encode())
        val first =
            synchronized(lock) { repeats.getOrPut(frame.endpoint) { RepeatFilter() }.firstTime(frame.session, frame.seq) }
        if (!first) return
        val message = frame.message ?: return
        try {
            listener?.onMessage(frame.endpoint, message, link.name)
        } catch (e: RuntimeException) {
            Log.e(TAG, "The message listener failed", e)
        }
    }

    companion object {
        private const val TAG = "GlassesTransport"
        const val ASG = "asg"
        const val BES_UPDATER = "bes-updater"
        val ENDPOINTS = setOf(ASG, BES_UPDATER)
        const val BLUETOOTH = "bluetooth"
        const val WIFI = "wifi"
        const val ACK_MS = 3_000L
        const val GIVE_UP_MS = 30_000L
        const val FILE_WAIT_MS = 3 * 60_000L
        const val BES_UPDATE = "bes-update"

        /**
         * Whether the glasses serve the transport: Mentra Live 2 while connected, and the glasses
         * that reported a transport version, until they report another or are forgotten. Bluetooth
         * dropping leaves the second: their Wi-Fi link and its socket outlive it.
         */
        fun glassesServe(liveTwoConnected: Boolean, transportVersion: Any?): Boolean =
            liveTwoConnected || ((transportVersion as? Number)?.toInt() ?: 0) >= 1

        /** The process's one transport to the connected glasses. */
        val shared: GlassesTransport by lazy { GlassesTransport(realClock()) }

        private fun newSession(): String = java.lang.Long.toHexString(SecureRandom().nextLong())

        /** Real time, with the work on one background thread. */
        fun realClock(): Clock {
            val timer: ScheduledExecutorService =
                Executors.newSingleThreadScheduledExecutor { Thread(it, "GlassesTransport").apply { isDaemon = true } }
            return object : Clock {
                override fun now(): Long = System.currentTimeMillis()

                override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit {
                    val future = timer.schedule(work, delayMs, TimeUnit.MILLISECONDS)
                    return { future.cancel(false) }
                }
            }
        }
    }
}
