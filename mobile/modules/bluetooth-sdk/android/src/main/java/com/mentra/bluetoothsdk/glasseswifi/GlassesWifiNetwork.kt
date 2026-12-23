package com.mentra.bluetoothsdk.glasseswifi

import com.mentra.bluetoothsdk.transport.LocalRtcSignaling

import android.content.Context
import android.net.Network
import com.mentra.bluetoothsdk.hotspot.GlassesWifiDirect
import android.net.ConnectivityManager
import com.mentra.bluetoothsdk.hotspot.LinkAnswers
import com.mentra.bluetoothsdk.hotspot.ScopedNetworkError
import com.mentra.bluetoothsdk.hotspot.ScopedSoftApNetwork
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.OkHttpClient
import okhttp3.WebSocket

/**
 * The phone's side of the glasses Wi-Fi link on Android: the one join, through the process's
 * [ScopedSoftApNetwork], and the requests to the glasses that go over it. Only these requests use
 * the glasses' network: the process is never bound to it and the network is never offered as an
 * internet gateway, so every other request takes the phone's own default network.
 */
class GlassesWifiNetwork internal constructor(
    context: Context,
    private val measureLanUpload: Boolean,
    /** The phone left the glasses' network (null), or the glasses stopped answering on it. */
    private val onLost: (reason: String?) -> Unit,
) {
    private companion object {
        const val TAG = "GlassesWifiNetwork"
        const val NOT_ANSWERING = "the glasses stopped answering on the link"
    }

    /** The beginning of a download, before its first byte: its status, length and headers. */
    fun interface DownloadBegin {
        fun onBegin(statusCode: Int, contentLength: Long, headers: Map<String, String>)
    }

    /** Bytes done of [total]; [total] is -1 when the glasses didn't say. */
    fun interface Progress {
        fun onProgress(done: Long, total: Long)
    }

    class Response(val statusCode: Int, val headers: Map<String, String>, val body: ByteArray)

    class Download(val statusCode: Int, val bytesWritten: Long, val headers: Map<String, String>)

    class Upload(val statusCode: Int, val body: String)

    private val appContext = context.applicationContext
    private val shared = ScopedSoftApNetwork.shared(appContext)
    private val lock = Any()
    // Joins block, so they run one at a time off the caller's thread. Leaving does not queue
    // behind them: releasing the network ends a join in progress at once.
    private val joins = Executors.newSingleThreadExecutor()
    private val activeConnections = ConcurrentHashMap<String, HttpURLConnection>()
    private val sockets = ConcurrentHashMap<String, WebSocket>()
    private var joined: ScopedSoftApNetwork? = null
    private var lease: LanLease? = null
    private var lan: GlassesLan? = null

    /** Bumped by every join and leave, so a join that was superseded knows it. */
    private var generation = 0

    /** Whether the glasses still answer on the network joined now; a new one for every join. */
    private var answers: LinkAnswers? = null

    /** The joined `Network` when it is the glasses' hotspot; null for a Wi-Fi Direct group, whose subnet is directly reachable. */
    val network: Network?
        get() = synchronized(lock) { joined }?.network()

    internal fun isWifiEnabled(): Boolean = shared.isWifiEnabled()

    internal fun chooseLink(): GlassesWifiPlatform.LinkChoice {
        val choice = shared.chooseLink()
        return GlassesWifiPlatform.LinkChoice(
            if (choice.wifiDirect) GlassesWifiKind.WIFI_DIRECT else GlassesWifiKind.HOTSPOT,
            choice.reason,
            updateOnly = GlassesWifiDirect.protocol == GlassesWifiDirect.Protocol.UPDATE_ONLY,
        )
    }

    internal suspend fun tryLan(connectivity: ConnectivityManager): GlassesWifiBinding? {
        if (!GlassesWifiDirect.lan) return null
        if (!shared.hasLocalNetworkPermission()) {
            throw CodedError(ScopedNetworkError.CODE_PERMISSION_DENIED, "Local network permission is required")
        }
        val pending = LanLease()
        synchronized(lock) { lease = pending }
        var adopted = false
        try {
            val link = pending.discover(connectivity, measureLanUpload) ?: return null
            synchronized(lock) {
                if (lease !== pending) throw kotlinx.coroutines.CancellationException("LAN join cancelled")
                lan = link
                LocalRtcSignaling.lan = LocalRtcSignaling.Addresses(link.local, link.peer)
                answers = LinkAnswers()
                adopted = true
            }
            pending.maintain(link) {
                if (synchronized(lock) { lease === pending }) onLost(NOT_ANSWERING)
            }
            return GlassesWifiBinding("", "", link.gateway, link.local, kind = GlassesWifiKind.LAN)
        } finally {
            if (!adopted) {
                synchronized(lock) { if (lease === pending) lease = null }
                pending.close()
            }
        }
    }

    /** Joins the glasses' hotspot; returns the phone's address on it. */
    internal suspend fun joinHotspot(ssid: String, password: String, incoming: Boolean): String? =
        runJoin(ssid) { listener -> shared.join(ssid, password, listener, incoming) }.localAddress

    /** Asks the glasses for their Wi-Fi Direct group over Bluetooth and joins it. */
    internal suspend fun joinWifiDirect(): GlassesWifiPlatform.DirectJoin {
        val result = runJoin("Wi-Fi Direct") { listener -> shared.joinWifiDirect(listener) }
        return GlassesWifiPlatform.DirectJoin(result.ssid, result.localAddress, result.gateway)
    }

    private class Joined(val ssid: String, val localAddress: String?, val gateway: String?)

    private suspend fun runJoin(name: String, join: (ScopedSoftApNetwork.Listener) -> Any): Joined =
        suspendCancellableCoroutine { continuation ->
            joins.execute {
                leaveNow()
                val mine =
                    synchronized(lock) {
                        joined = shared
                        answers = LinkAnswers()
                        ++generation
                    }
                val current = { synchronized(lock) { generation == mine } }
                val listener =
                    object : ScopedSoftApNetwork.Listener {
                        override fun onAvailable(network: Network, localIpv4: String) = Unit

                        override fun onLost(error: ScopedNetworkError) {
                            if (!current()) return
                            cancelAll()
                            onLost(null)
                        }
                    }
                try {
                    val ssid = (join(listener) as? String) ?: name
                    if (!current()) {
                        continuation.resumeWithException(CodedError("ERR_LOCAL_WIFI_CANCELLED", "Local WiFi connection cancelled"))
                        return@execute
                    }
                    Log.i(TAG, "Glasses Wi-Fi network=${shared.network()} is ready")
                    continuation.resume(Joined(ssid, shared.localIpv4(), shared.gatewayIpv4()))
                } catch (error: Exception) {
                    if (!current()) {
                        continuation.resumeWithException(CodedError("ERR_LOCAL_WIFI_CANCELLED", "Local WiFi connection cancelled"))
                    } else {
                        leaveNow()
                        val reason = (error as? ScopedNetworkError.RequestFailed)?.reason
                        val code = if (reason == "wifi_direct_unsupported" || reason?.startsWith("wifi_direct_unavailable:") == true) {
                            "WIFI_DIRECT_UNAVAILABLE"
                        } else (error as? ScopedNetworkError)?.code ?: "ERR_LOCAL_WIFI_REQUEST"
                        continuation.resumeWithException(CodedError(code, error.message ?: "Could not connect to $name"))
                    }
                }
            }
        }

    /** Leaves whatever the phone joined, or stops a join in progress. Leaving a group also removes it. */
    internal fun leave() = leaveNow()

    private fun leaveNow() {
        val session = synchronized(lock) {
            if (lan != null) LocalRtcSignaling.lan = null
            lan = null
            lease.also { lease = null }
        }
        session?.close()
        cancelAll()
        val network =
            synchronized(lock) {
                generation++
                answers = null
                joined.also { joined = null }
            }
        network?.release()
    }

    // Requests over the link. Each blocks its caller: run it off the main thread.

    /**
     * A request to the glasses over the link. A link the glasses stopped answering on is reported
     * lost, and the glasses Wi-Fi service brings it back.
     */
    fun request(
        url: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Int = 10_000,
        requestId: String = newRequestId(),
    ): Response =
        withConnection(requestId, url, headers) { connection ->
            connection.requestMethod = method
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            if (body != null) connection.doOutput = true
            connectToGlasses(connection)
            if (body != null) connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            Response(status, responseHeaders(connection), stream?.use { it.readBytes() } ?: ByteArray(0))
        }

    /** Downloads [url] from the glasses into [destination]. Throws on a status outside 2xx. */
    fun download(
        url: String,
        destination: File,
        headers: Map<String, String> = emptyMap(),
        connectTimeoutMs: Int = 10_000,
        readTimeoutMs: Int = 30_000,
        requestId: String = newRequestId(),
        onBegin: DownloadBegin? = null,
        onProgress: Progress? = null,
    ): Download =
        withConnection(requestId, url, headers) { connection ->
            connection.requestMethod = "GET"
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connectToGlasses(connection)
            val status = connection.responseCode
            if (status !in 200..299) throw IOException("HTTP $status")
            val contentLength = connection.contentLengthLong
            val responseHeaders = responseHeaders(connection)
            onBegin?.onBegin(status, contentLength, responseHeaders)
            destination.parentFile?.mkdirs()
            var bytesWritten = 0L
            connection.inputStream.use { input ->
                FileOutputStream(destination, false).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        bytesWritten += count
                        onProgress?.onProgress(bytesWritten, contentLength)
                    }
                }
            }
            Download(status, bytesWritten, responseHeaders)
        }

    /** Sends [source], or its [length] bytes from [offset], to the glasses as the body of one POST, streamed from disk. */
    fun upload(
        url: String,
        source: File,
        headers: Map<String, String> = emptyMap(),
        connectTimeoutMs: Int = 10_000,
        readTimeoutMs: Int = 60_000,
        requestId: String = newRequestId(),
        offset: Long = 0,
        length: Long = source.length() - offset,
        onProgress: Progress? = null,
    ): Upload =
        withConnection(requestId, url, headers) { connection ->
            connection.requestMethod = "POST"
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(length)
            connection.setRequestProperty("Content-Type", "application/octet-stream")
            connectToGlasses(connection)
            var bytesSent = 0L
            FileInputStream(source).use { input ->
                input.channel.position(offset)
                connection.outputStream.use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (bytesSent < length) {
                        val count = input.read(buffer, 0, minOf(buffer.size.toLong(), length - bytesSent).toInt())
                        if (count < 0) throw IOException("${source.name} ended at ${offset + bytesSent} of ${offset + length}")
                        output.write(buffer, 0, count)
                        bytesSent += count
                        onProgress?.onProgress(bytesSent, length)
                    }
                }
            }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            Upload(status, stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: "")
        }

    /**
     * An OkHttp client whose connections go over the link, for WebSockets to the glasses. Throws
     * when the link is down. Sockets opened through [trackSocket] close when the link goes.
     */
    fun okHttpClient(connectTimeoutMs: Long = 10_000): OkHttpClient {
        val builder = OkHttpClient.Builder().connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
        val scoped = synchronized(lock) {
            lan?.let { return it.client(builder) }
            joined
        }?.takeIf { it.isAvailable() } ?: throw IOException("Local WiFi is not connected")
        // A Wi-Fi Direct group has no Network: its subnet is directly reachable.
        scoped.network()?.let { builder.socketFactory(it.socketFactory) }
        return builder.build()
    }

    /** Closes [socket] when the link goes down, until [untrackSocket]. */
    fun trackSocket(socketId: String, socket: WebSocket) {
        sockets[socketId] = socket
    }

    fun untrackSocket(socketId: String): WebSocket? = sockets.remove(socketId)

    /** Stops a request in progress. */
    fun cancel(requestId: String) {
        activeConnections.remove(requestId)?.disconnect()
    }

    private fun <T> withConnection(requestId: String, url: String, headers: Map<String, String>, use: (HttpURLConnection) -> T): T {
        var connection: HttpURLConnection? = null
        try {
            val (route, scoped) = synchronized(lock) { lan to joined }
            val target = URL(url)
            connection = if (route != null) route.open(target) else {
                if (scoped?.isAvailable() != true || target.host.endsWith(".invalid")) throw IOException("Local WiFi is not connected")
                // A Wi-Fi Direct group has no Network: its subnet is directly reachable.
                (scoped.network()?.openConnection(target) ?: target.openConnection()) as HttpURLConnection
            }
            headers.forEach { (key, value) ->
                if (route == null || !key.equals("Authorization", ignoreCase = true)) connection.setRequestProperty(key, value)
            }
            activeConnections[requestId] = connection
            return use(connection)
        } finally {
            activeConnections.remove(requestId)
            connection?.disconnect()
        }
    }

    /**
     * Opens the connection, and tells the link whether the glasses answered. A link that stopped
     * answering is reported lost, as Android reports a network it lost, and the glasses Wi-Fi
     * service brings it back: until then every request over it waits out its connect timeout.
     */
    private fun connectToGlasses(connection: HttpURLConnection) {
        val link = synchronized(lock) { answers }
        try {
            connection.connect()
        } catch (error: IOException) {
            if (link != null && LinkAnswers.isNoAnswer(error) && link.unanswered()) linkStoppedAnswering(link)
            throw error
        }
        link?.answered()
    }

    private fun linkStoppedAnswering(link: LinkAnswers) {
        if (synchronized(lock) { answers !== link }) return // the phone has joined again since
        Log.w(TAG, "The glasses stopped answering on the joined network; reporting it lost")
        cancelAll()
        onLost(NOT_ANSWERING)
    }

    private fun responseHeaders(connection: HttpURLConnection): Map<String, String> =
        connection.headerFields
            .filterKeys { it != null }
            .mapValues { (_, values) -> values.joinToString(", ") }

    private fun cancelAll() {
        activeConnections.keys.toList().forEach(::cancel)
        sockets.keys.toList().forEach { sockets.remove(it)?.cancel() }
    }

    internal fun close() {
        leaveNow()
        joins.shutdown()
    }

    private fun newRequestId() = "glasses_${System.nanoTime()}"
}
