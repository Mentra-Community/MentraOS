package com.mentra.bluetoothsdk.transport

import com.mentra.glasses.messages.MessageClock
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import android.util.Log
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiNetwork
import java.util.UUID
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import kotlinx.coroutines.launch
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject

/**
 * The transport's Wi-Fi link: one WebSocket to the glasses' camera server
 * (`ws://<gateway>:8089/transport`) while the glasses Wi-Fi link is up and the glasses serve the
 * transport over it. It rides the link without holding it: whoever brought the link up decides
 * when it goes down, and the socket goes with it. A socket that closes while the link stays up is
 * opened again, backing off from [RETRY_MS] to [RETRY_MAX_MS]. Each socket has a name, in its URL:
 * when one ends, the phone names it to the glasses in a `wifi_link_lost` message.
 *
 * It carries files too, while the socket is up: to the glasses, one POST of the whole file, or of
 * the range sent, to the camera server (`/transport/file`), holding the glasses Wi-Fi link for its
 * duration so it isn't taken down under it; from the glasses, the socket's binary frames, a file's
 * header and then its bytes, which go to the transport's [GlassesTransport.incomingFiles]. It never
 * brings the link up itself.
 *
 * Every edge is reported to the transport, which then tries its waiting sends again.
 */
internal class TransportWifiLink(
    private val transport: GlassesTransport,
    private val clock: MessageClock,
) : MessageLink, GlassesTransport.FileLink {
    /** One socket to the glasses. */
    interface Socket {
        /** False when the socket can't take it: it is closing or gone. */
        fun send(text: String): Boolean

        /** Ends it here, telling the glasses nothing. */
        fun cancel()
    }

    /** Opens sockets over the glasses Wi-Fi link. */
    fun interface Sockets {
        /**
         * Opens [url]. [opened] hears once: the socket, or null when it didn't open. Once open,
         * [onMessage] hears its text frames, [onBytes] its binary frames and [onClosed] its end,
         * once.
         */
        fun open(
            url: String,
            onMessage: (String) -> Unit,
            onBytes: (ByteArray) -> Unit,
            onClosed: (String) -> Unit,
            opened: (Socket?) -> Unit,
        )
    }

    /** Posts files over the glasses Wi-Fi link. */
    fun interface Files {
        /**
         * Posts [file] to [path] on the glasses' camera server with [headers], holding the link
         * meanwhile. [done] hears once: null when the glasses answered 2xx, or why it failed.
         */
        fun post(
            path: String,
            file: GlassesTransport.OutgoingFile,
            headers: Map<String, String>,
            progress: (Long, Long) -> Unit,
            done: (String?) -> Unit,
        )
    }

    companion object {
        private const val TAG = "TransportWifiLink"
        const val PORT = 8089
        const val PATH = "/transport"
        const val FILE_PATH = "/transport/file"
        const val RETRY_MS = 5_000L
        const val RETRY_MAX_MS = 60_000L

        /** The phone's one Wi-Fi link, for [GlassesTransport.shared]. */
        val shared: TransportWifiLink by lazy {
            TransportWifiLink(GlassesTransport.shared, GlassesTransport.realClock())
        }
    }

    override val name = GlassesTransport.WIFI

    private class Named(val id: String, val socket: Socket)

    private val lock = Any()
    private var sockets: Sockets? = null
    @Volatile private var files: Files? = null
    private var gateway: String? = null
    private var socket: Named? = null
    private var opening = false
    private var retryMs = RETRY_MS
    private var cancelRetry: (() -> Unit)? = null
    /** Bumped on every change of gateway, so a late open or close of an older socket is ignored. */
    private var generation = 0

    override fun isUp(): Boolean = synchronized(lock) { socket != null }

    override fun send(frame: String): Boolean = synchronized(lock) { socket }?.socket?.send(frame) ?: false

    override fun carries(file: GlassesTransport.OutgoingFile) = true

    override fun sendFile(
        to: String,
        file: GlassesTransport.OutgoingFile,
        progress: (Long, Long) -> Unit,
        done: (String?) -> Unit,
    ) {
        val from = files ?: return done("the glasses Wi-Fi service isn't running")
        if (!isUp()) return done("the Wi-Fi link went down")
        val headers =
            mapOf(
                "X-Transport-Endpoint" to to,
                "X-File-Name" to file.name,
                "X-File-Sha256" to file.sha256,
                "X-File-Offset" to file.offset.toString(),
            )
        from.post(FILE_PATH, file, headers, progress, done)
    }

    /** Where file posts go: the glasses Wi-Fi service, once it exists. */
    fun attachFiles(files: Files) {
        this.files = files
    }

    /** Where sockets come from: the glasses Wi-Fi service's network, once it exists. */
    fun attach(sockets: Sockets) {
        synchronized(lock) { this.sockets = sockets }
        refresh()
    }

    /** The glasses Wi-Fi link went up at [gateway], or down (null). */
    fun linkChanged(gateway: String?) {
        val dropped =
            synchronized(lock) {
                if (gateway == this.gateway) return@synchronized null
                this.gateway = gateway
                generation++
                retryMs = RETRY_MS
                cancelRetry?.invoke()
                cancelRetry = null
                opening = false
                socket.also { socket = null }
            }
        if (dropped != null) {
            dropped.socket.cancel()
            tellGlasses(dropped.id)
            transport.incomingFiles.linkClosed(name)
            transport.linkChanged()
        }
        refresh()
    }

    /**
     * The glasses hear that socket [id] ended as a message, over Bluetooth once Wi-Fi is gone: a close
     * sent on the socket after the phone left their network never arrives, and they'd wait on it.
     */
    private fun tellGlasses(id: String) {
        transport.send(Nodes.ASG, MessageType.WIFI_LINK_LOST, JSONObject().put("socket", id)) {}
    }

    /** Opens the socket if it can. */
    private fun refresh() {
        val id = UUID.randomUUID().toString()
        val (url, mine, from) =
            synchronized(lock) {
                val from = sockets
                val at = gateway
                if (from == null || at == null || socket != null || opening || cancelRetry != null) return
                opening = true
                Triple("ws://$at:$PORT$PATH?socket=$id", generation, from)
            }
        from.open(
            url,
            { text -> if (current(mine)) transport.receive(text, this) },
            { bytes -> if (current(mine)) transport.incomingFiles.add(name, bytes) },
            { reason -> closed(mine, reason) },
        ) { opened -> opened(mine, opened?.let { Named(id, it) }) }
    }

    private fun current(mine: Int) = synchronized(lock) { generation == mine }

    private fun opened(mine: Int, opened: Named?) {
        val kept =
            synchronized(lock) {
                if (generation != mine) return@synchronized false
                opening = false
                if (opened == null) {
                    retryLater()
                    return@synchronized false
                }
                socket = opened
                retryMs = RETRY_MS
                true
            }
        if (kept) {
            Log.i(TAG, "The transport's Wi-Fi socket is open")
            transport.linkChanged()
        } else if (opened != null) {
            opened.socket.cancel()
            tellGlasses(opened.id)
        }
    }

    private fun closed(mine: Int, reason: String) {
        val ended =
            synchronized(lock) {
                if (generation != mine) return
                val ended = socket ?: return
                socket = null
                retryLater()
                ended
            }
        Log.w(TAG, "The transport's Wi-Fi socket closed: $reason")
        tellGlasses(ended.id)
        transport.incomingFiles.linkClosed(name)
        transport.linkChanged()
    }

    /** Under [lock]: try again later, for as long as the link stays up. */
    private fun retryLater() {
        val delay = retryMs
        retryMs = minOf(retryMs * 2, RETRY_MAX_MS)
        val mine = generation
        cancelRetry =
            clock.schedule(delay) {
                synchronized(lock) {
                    if (generation != mine) return@schedule
                    cancelRetry = null
                }
                refresh()
            }
    }
}

/** [TransportWifiLink.Sockets] over the glasses Wi-Fi service's network. */
internal class GlassesWifiSockets(private val network: GlassesWifiNetwork) : TransportWifiLink.Sockets {
    private companion object {
        const val OPEN_TIMEOUT_MS = 5_000L
    }

    override fun open(
        url: String,
        onMessage: (String) -> Unit,
        onBytes: (ByteArray) -> Unit,
        onClosed: (String) -> Unit,
        opened: (TransportWifiLink.Socket?) -> Unit,
    ) {
        val client =
            try {
                network.okHttpClient(OPEN_TIMEOUT_MS)
            } catch (e: Exception) {
                opened(null)
                return
            }
        val id = "transport-" + UUID.randomUUID()
        val listener =
            object : WebSocketListener() {
                private var open = false
                private var ended = false

                private fun end(reason: String) {
                    synchronized(this) {
                        if (ended) return
                        ended = true
                    }
                    network.untrackSocket(id)
                    if (open) onClosed(reason) else opened(null)
                }

                override fun onOpen(webSocket: WebSocket, response: Response) {
                    synchronized(this) { open = true }
                    network.trackSocket(id, webSocket)
                    opened(
                        object : TransportWifiLink.Socket {
                            override fun send(text: String) = webSocket.send(text)

                            override fun cancel() = webSocket.cancel()
                        },
                    )
                }

                override fun onMessage(webSocket: WebSocket, text: String) = onMessage(text)

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) = onBytes(bytes.toByteArray())

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    end("closed ($code $reason)")
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = end("closed ($code $reason)")

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                    end(t.message ?: t.javaClass.simpleName)
            }
        client.newWebSocket(Request.Builder().url(url).build(), listener)
    }
}

/** [TransportWifiLink.Files] over the glasses Wi-Fi service: a hold for the post, if the link is up. */
internal class GlassesWifiFiles(
    private val wifi: com.mentra.bluetoothsdk.glasseswifi.GlassesWifi,
    private val scope: kotlinx.coroutines.CoroutineScope =
        kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO),
) : TransportWifiLink.Files {
    override fun post(
        path: String,
        file: GlassesTransport.OutgoingFile,
        headers: Map<String, String>,
        progress: (Long, Long) -> Unit,
        done: (String?) -> Unit,
    ) {
        scope.launch {
            val error =
                try {
                    val hold = wifi.holdIfUp("transport ${file.name}")
                    if (hold == null) {
                        "the Wi-Fi link went down"
                    } else {
                        try {
                            val url = "http://${hold.binding.gateway}:${TransportWifiLink.PORT}$path"
                            val answer =
                                wifi.network.upload(
                                    url,
                                    java.io.File(file.path),
                                    headers,
                                    10_000,
                                    60_000,
                                    offset = file.offset,
                                    length = file.length,
                                ) { sent, total -> progress(sent, total) }
                            if (answer.statusCode in 200..299) null else "the glasses answered ${answer.statusCode}: ${answer.body}"
                        } finally {
                            hold.release()
                        }
                    }
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: Exception) {
                    e.message ?: e.javaClass.simpleName
                }
            done(error)
        }
    }
}
