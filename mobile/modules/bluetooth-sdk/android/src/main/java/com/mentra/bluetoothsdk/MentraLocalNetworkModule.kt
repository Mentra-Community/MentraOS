package com.mentra.bluetoothsdk

import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Base64
import com.mentra.bluetoothsdk.hotspot.LinkAnswers
import com.mentra.bluetoothsdk.hotspot.ScopedNetworkError
import com.mentra.bluetoothsdk.hotspot.ScopedSoftApNetwork
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * MentraOS-internal transport for glasses-local traffic without process network binding. The
 * glasses Wi-Fi service joins [ScopedSoftApNetwork.shared] here, once for every consumer; gallery
 * sync and hotspot OTA send their HTTP over the `Network` it returns, and Mentra Call and the
 * managed relay borrow it.
 */
class MentraLocalNetworkModule : Module() {
    private companion object {
        const val TAG = "MentraLocalNetwork"
    }

    private val lock = Any()
    private val executor = Executors.newCachedThreadPool()
    private val delays = Executors.newSingleThreadScheduledExecutor()
    // Joins block, so they run one at a time off the JS thread. Disconnect does not queue
    // behind them: releasing the network ends a join in progress at once.
    private val joins = Executors.newSingleThreadExecutor()
    private val activeConnections = ConcurrentHashMap<String, HttpURLConnection>()
    private val sockets = ConcurrentHashMap<String, WebSocket>()
    private var scoped: ScopedSoftApNetwork? = null
    /** Bumped by every connect and disconnect, so a join that was superseded knows it. */
    private var generation = 0
    /** Whether the glasses still answer on the network joined now; a new one for every join. */
    private var answers: LinkAnswers? = null

    override fun definition() = ModuleDefinition {
        Name("MentraLocalNetwork")
        Events("downloadProgress", "uploadProgress", "networkLost", "socketMessage", "socketClosed")

        /** Where the glasses Wi-Fi service saves files it fetches, such as deferred photos. */
        Function("cacheDirectory") { appContext.reactContext?.cacheDir?.absolutePath ?: "" }

        /** The service's timers: JS timers pause while the app is in the background. */
        AsyncFunction("delay") { ms: Long, promise: Promise ->
            delays.schedule({ promise.resolve(null) }, ms.coerceAtLeast(0), TimeUnit.MILLISECONDS)
        }

        Function("getNetworkDiagnostics") {
            val manager = connectivityManager()
            // Sample time marks the beginning of these sequential local OS reads.
            val sampledAtMs = System.currentTimeMillis()
            networkDiagnostics(
                sampledAtMs,
                manager.boundNetworkForProcess,
                manager.activeNetwork,
                synchronized(lock) { scoped }?.network(),
            ) { network ->
                manager.getNetworkCapabilities(network)?.let { capabilities ->
                    mapOf(
                        "wifi" to capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                        "cellular" to capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
                        "ethernet" to capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET),
                        "vpn" to capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN),
                        "internet" to capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
                        "validated" to capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
                        "captivePortal" to capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL),
                    )
                }
            }
        }

        AsyncFunction("connect") { ssid: String, password: String, incoming: Boolean, promise: Promise ->
            connect(ssid, password, incoming, wifiDirect = false, promise)
        }

        /** The glasses' Wi-Fi Direct group instead of their hotspot; this asks them for it too. */
        AsyncFunction("connectWifiDirect") { incoming: Boolean, promise: Promise ->
            connect("", "", incoming, wifiDirect = true, promise)
        }

        /** Whether the phone's Wi-Fi is on: with it off, the phone can join neither of the glasses' networks. */
        AsyncFunction("wifiEnabled") {
            appContext.reactContext?.let { ScopedSoftApNetwork.shared(it).isWifiEnabled() } ?: true
        }

        /** The link kind for the connected glasses and why; right after connecting, it waits for the glasses to say. */
        AsyncFunction("chooseLink") { promise: Promise ->
            // Off Expo's shared queue: the wait must not hold up the module's other calls.
            executor.execute {
                try {
                    val context = requireNotNull(appContext.reactContext) { "No React context" }
                    val choice = ScopedSoftApNetwork.shared(context).chooseLink()
                    promise.resolve(mapOf("kind" to if (choice.wifiDirect) "wifi_direct" else "hotspot", "reason" to choice.reason))
                } catch (error: Throwable) {
                    promise.reject("ERR_LINK_KIND", error.message ?: error.toString(), error)
                }
            }
        }

        /** Whether the phone's default network has validated internet now. */
        AsyncFunction("phoneHasInternet") {
            val manager = connectivityManager()
            manager.getNetworkCapabilities(manager.activeNetwork)?.let {
                it.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                    it.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            } == true
        }

        /**
         * Resolves true once the phone's default network has validated internet, or false after
         * [timeoutMs]. Joining the glasses' hotspot takes a phone with one Wi-Fi radio off its Wi-Fi
         * network, and Android needs a few seconds to bring mobile data up and validate it.
         */
        AsyncFunction("awaitPhoneInternet") { timeoutMs: Long, promise: Promise -> awaitInternet(timeoutMs, promise) }

        AsyncFunction("request") {
            requestId: String,
            url: String,
            method: String,
            headers: Map<String, String>,
            body: String?,
            timeoutMs: Int,
            promise: Promise ->
            executor.execute { performRequest(requestId, url, method, headers, body, timeoutMs, promise) }
        }

        AsyncFunction("download") {
            requestId: String,
            url: String,
            destination: String,
            headers: Map<String, String>,
            connectionTimeoutMs: Int,
            readTimeoutMs: Int,
            promise: Promise ->
            executor.execute {
                performDownload(
                    requestId,
                    url,
                    destination,
                    headers,
                    connectionTimeoutMs,
                    readTimeoutMs,
                    promise,
                )
            }
        }

        /** Sends a file as the body of one POST, streamed from disk, with `uploadProgress` events. */
        AsyncFunction("upload") {
            requestId: String,
            url: String,
            source: String,
            headers: Map<String, String>,
            connectionTimeoutMs: Int,
            readTimeoutMs: Int,
            promise: Promise ->
            executor.execute {
                performUpload(requestId, url, source, headers, connectionTimeoutMs, readTimeoutMs, promise)
            }
        }

        /**
         * A WebSocket to the glasses over the joined network. Resolves once it is open; its text
         * messages come as `socketMessage` and its end as `socketClosed`, once.
         */
        AsyncFunction("openSocket") { socketId: String, url: String, timeoutMs: Int, promise: Promise ->
            openSocket(socketId, url, timeoutMs, promise)
        }

        /** False when the socket is gone or its send buffer is full. */
        AsyncFunction("socketSend") { socketId: String, text: String -> sockets[socketId]?.send(text) ?: false }

        AsyncFunction("closeSocket") { socketId: String -> sockets.remove(socketId)?.close(1000, null) }

        AsyncFunction("cancel") { requestId: String -> cancel(requestId) }
        AsyncFunction("disconnect") { disconnect() }

        OnDestroy {
            disconnect()
            joins.shutdown()
        }
    }

    private fun awaitInternet(timeoutMs: Long, promise: Promise) {
        val manager = connectivityManager()
        val settled = AtomicBoolean(false)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                    capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                ) {
                    settle(true)
                }
            }

            fun settle(internet: Boolean) {
                if (!settled.compareAndSet(false, true)) return
                runCatching { manager.unregisterNetworkCallback(this) }
                promise.resolve(internet)
            }
        }
        // Delivers the current default network's capabilities at once, so a phone that never lost
        // its internet (another Wi-Fi radio, Wi-Fi Direct) resolves without waiting.
        manager.registerDefaultNetworkCallback(callback)
        delays.schedule({ callback.settle(false) }, timeoutMs.coerceAtLeast(0), TimeUnit.MILLISECONDS)
    }

    private fun connectivityManager(): ConnectivityManager =
        requireNotNull(appContext.reactContext?.getSystemService(ConnectivityManager::class.java)) {
            "ConnectivityManager is unavailable"
        }

    private fun connect(ssid: String, password: String, incoming: Boolean, wifiDirect: Boolean, promise: Promise) {
        joins.execute {
            disconnect()
            val context = appContext.reactContext?.applicationContext
            if (context == null) {
                promise.reject("ERR_LOCAL_WIFI_REQUEST", "No React context", null)
                return@execute
            }
            // The process's one glasses network: Mentra Call and the relay borrow what this joins.
            val network = ScopedSoftApNetwork.shared(context)
            val mine = synchronized(lock) {
                scoped = network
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
                        sendEvent("networkLost", mapOf("ssid" to ssid))
                    }
                }
            try {
                val name = if (wifiDirect) network.joinWifiDirect(listener) else ssid.also { network.join(it, password, listener, incoming) }
                if (!current()) {
                    promise.reject("ERR_LOCAL_WIFI_CANCELLED", "Local WiFi connection cancelled", null)
                    return@execute
                }
                Log.i(TAG, "Glasses WiFi network=${network.network()} is ready")
                promise.resolve(
                    buildMap<String, Any> {
                        put("connected", true)
                        put("ssid", name)
                        network.localIpv4()?.let { put("localAddress", it) }
                        network.gatewayIpv4()?.let { put("gateway", it) }
                    },
                )
            } catch (error: Exception) {
                if (!current()) {
                    promise.reject("ERR_LOCAL_WIFI_CANCELLED", "Local WiFi connection cancelled", error)
                } else {
                    disconnect()
                    val code = (error as? ScopedNetworkError)?.code ?: "ERR_LOCAL_WIFI_REQUEST"
                    promise.reject(code, error.message ?: "Could not connect to $ssid", error)
                }
            }
        }
    }

    private fun performRequest(
        requestId: String,
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String?,
        timeoutMs: Int,
        promise: Promise,
    ) {
        var connection: HttpURLConnection? = null
        try {
            connection = openConnection(requestId, url)
            connection.requestMethod = method
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            headers.forEach(connection::setRequestProperty)
            if (body != null) connection.doOutput = true
            connectToGlasses(connection)
            if (body != null) connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            promise.resolve(
                mapOf(
                    "status" to status,
                    "headers" to responseHeaders(connection),
                    "bodyBase64" to Base64.encodeToString(bytes, Base64.NO_WRAP),
                ),
            )
        } catch (error: Exception) {
            promise.reject("ERR_LOCAL_HTTP", error.message ?: "Local HTTP request failed", error)
        } finally {
            activeConnections.remove(requestId)
            connection?.disconnect()
        }
    }

    private fun performDownload(
        requestId: String,
        url: String,
        destination: String,
        headers: Map<String, String>,
        connectionTimeoutMs: Int,
        readTimeoutMs: Int,
        promise: Promise,
    ) {
        var connection: HttpURLConnection? = null
        try {
            connection = openConnection(requestId, url)
            connection.requestMethod = "GET"
            connection.connectTimeout = connectionTimeoutMs
            connection.readTimeout = readTimeoutMs
            headers.forEach(connection::setRequestProperty)
            connectToGlasses(connection)
            val status = connection.responseCode
            if (status !in 200..299) throw IllegalStateException("HTTP $status")
            val contentLength = connection.contentLengthLong
            val responseHeaders = responseHeaders(connection)

            // Match RNFS's begin callback contract before the first response byte. Gallery
            // resumable downloads need the real status and Content-Range to validate segments.
            sendEvent(
                "downloadProgress",
                mapOf(
                    "requestId" to requestId,
                    "bytesWritten" to 0L,
                    "contentLength" to contentLength,
                    "statusCode" to status,
                    "headers" to responseHeaders,
                ),
            )

            val destinationFile = File(destination)
            destinationFile.parentFile?.mkdirs()
            var bytesWritten = 0L
            connection.inputStream.use { input ->
                FileOutputStream(destinationFile, false).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        bytesWritten += count
                        sendEvent(
                            "downloadProgress",
                            mapOf(
                                "requestId" to requestId,
                                "bytesWritten" to bytesWritten,
                                "contentLength" to contentLength,
                            ),
                        )
                    }
                }
            }
            promise.resolve(
                mapOf(
                    "statusCode" to status,
                    "bytesWritten" to bytesWritten,
                    "headers" to responseHeaders,
                ),
            )
        } catch (error: Exception) {
            promise.reject("ERR_LOCAL_DOWNLOAD", error.message ?: "Local download failed", error)
        } finally {
            activeConnections.remove(requestId)
            connection?.disconnect()
        }
    }

    private fun performUpload(
        requestId: String,
        url: String,
        source: String,
        headers: Map<String, String>,
        connectionTimeoutMs: Int,
        readTimeoutMs: Int,
        promise: Promise,
    ) {
        var connection: HttpURLConnection? = null
        try {
            val file = File(source)
            val length = file.length()
            connection = openConnection(requestId, url)
            connection.requestMethod = "POST"
            connection.connectTimeout = connectionTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(length)
            connection.setRequestProperty("Content-Type", "application/octet-stream")
            headers.forEach(connection::setRequestProperty)
            connectToGlasses(connection)
            var bytesSent = 0L
            FileInputStream(file).use { input ->
                connection.outputStream.use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        bytesSent += count
                        sendEvent(
                            "uploadProgress",
                            mapOf("requestId" to requestId, "bytesSent" to bytesSent, "contentLength" to length),
                        )
                    }
                }
            }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            val body = stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            promise.resolve(mapOf("statusCode" to status, "body" to body))
        } catch (error: Exception) {
            promise.reject("ERR_LOCAL_UPLOAD", error.message ?: "Local upload failed", error)
        } finally {
            activeConnections.remove(requestId)
            connection?.disconnect()
        }
    }

    private fun openSocket(socketId: String, url: String, timeoutMs: Int, promise: Promise) {
        val scoped = synchronized(lock) { scoped }?.takeIf { it.isAvailable() }
        if (scoped == null) {
            promise.reject("ERR_LOCAL_SOCKET", "Local WiFi is not connected", null)
            return
        }
        val builder = OkHttpClient.Builder().connectTimeout(timeoutMs.toLong(), TimeUnit.MILLISECONDS)
        // A Wi-Fi Direct group has no Network: its subnet is directly reachable.
        scoped.network()?.let { builder.socketFactory(it.socketFactory) }
        val settled = AtomicBoolean(false)
        val closed = AtomicBoolean(false)
        fun ended(reason: String) {
            sockets.remove(socketId)
            if (!settled.getAndSet(true)) promise.reject("ERR_LOCAL_SOCKET", reason, null)
            else if (!closed.getAndSet(true)) sendEvent("socketClosed", mapOf("socketId" to socketId, "reason" to reason))
        }
        val socket = builder.build().newWebSocket(
            Request.Builder().url(url).build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (!settled.getAndSet(true)) promise.resolve(null)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    sendEvent("socketMessage", mapOf("socketId" to socketId, "text" to text))
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    ended("closed by the glasses ($code)")
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = ended("closed ($code)")

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                    ended(t.message ?: "socket failed")
            },
        )
        sockets[socketId] = socket
    }

    private fun openConnection(requestId: String, url: String): HttpURLConnection {
        val scoped = synchronized(lock) { scoped }?.takeIf { it.isAvailable() }
            ?: throw IllegalStateException("Local WiFi is not connected")
        // A Wi-Fi Direct group has no Network: its subnet is directly reachable.
        val connection = (scoped.network()?.openConnection(URL(url)) ?: URL(url).openConnection()) as HttpURLConnection
        activeConnections[requestId] = connection
        return connection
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
        sendEvent("networkLost", mapOf("reason" to "the glasses stopped answering on the link"))
    }

    private fun responseHeaders(connection: HttpURLConnection): Map<String, String> =
        connection.headerFields
            .filterKeys { it != null }
            .mapValues { (_, values) -> values.joinToString(", ") }

    private fun cancel(requestId: String) {
        activeConnections.remove(requestId)?.disconnect()
    }

    private fun cancelAll() {
        activeConnections.keys.toList().forEach(::cancel)
        sockets.keys.toList().forEach { sockets.remove(it)?.cancel() }
    }

    private fun disconnect() {
        cancelAll()
        val network = synchronized(lock) {
            generation++
            answers = null
            scoped.also { scoped = null }
        }
        network?.release()
    }
}
