package com.mentra.bluetoothsdk

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Base64
import com.mentra.bluetoothsdk.glasseswifi.CodedError
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifi
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiEvent
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiException
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiHold
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiHoldOptions
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiPurpose
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * The glasses Wi-Fi link for the app's JavaScript: a bridge to the SDK's [GlassesWifi], which owns
 * the link (holds, joins, losses and restores) and the requests bound to it. `glasses-wifi` in
 * `@mentra/bluetooth-sdk` is its only caller.
 */
class MentraLocalNetworkModule : Module() {
    private class Entry {
        @Volatile var job: Job? = null
        @Volatile var hold: GlassesWifiHold? = null
        @Volatile var removeListener: (() -> Unit)? = null
        @Volatile var beforeJoin: CompletableDeferred<String?>? = null
    }

    private val executor = Executors.newCachedThreadPool()
    private val delays = Executors.newSingleThreadScheduledExecutor()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val holds = ConcurrentHashMap<String, Entry>()
    private val lock = Any()
    private var wired: GlassesWifi? = null
    private var unwire: (() -> Unit)? = null

    override fun definition() = ModuleDefinition {
        Name("MentraLocalNetwork")
        Events(
            "downloadProgress",
            "uploadProgress",
            "socketMessage",
            "socketClosed",
            "glassesWifiLinkChanged",
            "glassesWifiHoldEvent",
            "glassesWifiBeforeJoin",
            "glassesWifiPermissionRequired",
            "glassesWifiReport",
            "glassesWifiJoinFailure",
        )

        /** Where the glasses Wi-Fi service saves files it fetches, such as deferred photos. */
        Function("cacheDirectory") { appContext.reactContext?.cacheDir?.absolutePath ?: "" }

        /** A wait that keeps running in the background, where JS timers pause. */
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
                runCatching { glassesWifi().network.network }.getOrNull(),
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

        /** Whether the phone's default network has validated internet now. */
        AsyncFunction("phoneHasInternet") {
            val manager = connectivityManager()
            manager.getNetworkCapabilities(manager.activeNetwork)?.let {
                it.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                    it.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            } == true
        }

        /** Resolves true once the phone's default network has validated internet, or false after [timeoutMs]. */
        AsyncFunction("awaitPhoneInternet") { timeoutMs: Long, promise: Promise ->
            scope.launch { promise.resolve(glassesWifi().awaitPhoneInternet(timeoutMs)) }
        }

        // The link.

        /** The link as it is now, or null when it is down. */
        Function("glassesWifiLink") { runCatching { glassesWifi().link?.toMap() }.getOrNull() }

        /**
         * Holds the link, bringing it up if nobody holds it yet. Resolves `{ok: true, binding}` once
         * it is up, or `{ok: false, stage, code, message, cancelled}`.
         */
        AsyncFunction("glassesWifiHold") { holdId: String, consumer: String, purpose: String, beforeJoin: Boolean, wifiDirectOnly: Boolean, promise: Promise ->
            val wifi = glassesWifi()
            val entry = Entry()
            holds[holdId] = entry
            val options =
                GlassesWifiHoldOptions(
                    consumer,
                    GlassesWifiPurpose.fromWire(purpose),
                    beforeJoin =
                        if (!beforeJoin) {
                            null
                        } else {
                            { ssid ->
                                val done = CompletableDeferred<String?>()
                                entry.beforeJoin = done
                                sendEvent("glassesWifiBeforeJoin", mapOf("holdId" to holdId, "ssid" to ssid))
                                done.await()?.let { throw Exception(it) }
                            }
                        },
                    onPermissionRequired = { answer ->
                        sendEvent("glassesWifiPermissionRequired", mapOf("holdId" to holdId, "systemAnswer" to answer))
                    },
                    report = { line -> sendEvent("glassesWifiReport", mapOf("holdId" to holdId, "line" to line)) },
                    wifiDirectOnly = wifiDirectOnly,
                )
            entry.job =
                scope.launch {
                    try {
                        val hold = wifi.hold(options)
                        entry.hold = hold
                        entry.removeListener = hold.addListener { event -> sendEvent("glassesWifiHoldEvent", eventMap(holdId, event)) }
                        promise.resolve(mapOf("ok" to true, "binding" to hold.binding.toMap()))
                    } catch (error: CancellationException) {
                        holds.remove(holdId)
                        promise.resolve(failure(null, null, "Glasses Wi-Fi hold cancelled", cancelled = true))
                    } catch (error: GlassesWifiException) {
                        holds.remove(holdId)
                        promise.resolve(failure(error.stage.wire, error.code, error.message ?: "Glasses Wi-Fi failed", cancelled = false))
                    } catch (error: Exception) {
                        holds.remove(holdId)
                        promise.resolve(failure(null, (error as? CodedError)?.code, error.message ?: error.toString(), cancelled = false))
                    }
                }
        }

        /** The JavaScript step before the join finished: with [error], it failed. */
        AsyncFunction("glassesWifiBeforeJoinDone") { holdId: String, error: String? ->
            holds[holdId]?.beforeJoin?.complete(error)
        }

        /** Holds the link only if it is up now; null when it is down. */
        AsyncFunction("glassesWifiHoldIfUp") { holdId: String, consumer: String, promise: Promise ->
            val wifi = glassesWifi()
            scope.launch {
                try {
                    val hold = wifi.holdIfUp(consumer)
                    if (hold == null) {
                        promise.resolve(null)
                        return@launch
                    }
                    val entry = Entry()
                    entry.hold = hold
                    entry.removeListener = hold.addListener { event -> sendEvent("glassesWifiHoldEvent", eventMap(holdId, event)) }
                    holds[holdId] = entry
                    promise.resolve(mapOf("ok" to true, "binding" to hold.binding.toMap()))
                } catch (error: Exception) {
                    promise.reject("ERR_GLASSES_WIFI", error.message ?: error.toString(), error)
                }
            }
        }

        /** Releases a hold, or gives back one still waiting for the link; resolves once released. Idempotent. */
        AsyncFunction("glassesWifiRelease") { holdId: String, promise: Promise ->
            val entry = holds.remove(holdId)
            if (entry == null) {
                promise.resolve(null)
                return@AsyncFunction
            }
            entry.removeListener?.invoke()
            entry.job?.takeIf { entry.hold == null }?.cancel()
            scope.launch {
                try {
                    entry.hold?.release()
                } finally {
                    promise.resolve(null)
                }
            }
        }

        // Requests to the glasses over the link.

        AsyncFunction("request") {
            requestId: String,
            url: String,
            method: String,
            headers: Map<String, String>,
            body: String?,
            timeoutMs: Int,
            promise: Promise ->
            executor.execute {
                try {
                    val response =
                        glassesWifi().network.request(url, method, headers, body?.toByteArray(Charsets.UTF_8), timeoutMs, requestId)
                    promise.resolve(
                        mapOf(
                            "status" to response.statusCode,
                            "headers" to response.headers,
                            "bodyBase64" to Base64.encodeToString(response.body, Base64.NO_WRAP),
                        ),
                    )
                } catch (error: Exception) {
                    promise.reject("ERR_LOCAL_HTTP", error.message ?: "Local HTTP request failed", error)
                }
            }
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
                try {
                    val result =
                        glassesWifi().network.download(
                            url,
                            File(destination),
                            headers,
                            connectionTimeoutMs,
                            readTimeoutMs,
                            requestId,
                            // Match RNFS's begin callback contract before the first response byte. Gallery
                            // resumable downloads need the real status and Content-Range to validate segments.
                            onBegin = { status, contentLength, responseHeaders ->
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
                            },
                            onProgress = { done, total ->
                                sendEvent(
                                    "downloadProgress",
                                    mapOf("requestId" to requestId, "bytesWritten" to done, "contentLength" to total),
                                )
                            },
                        )
                    promise.resolve(
                        mapOf("statusCode" to result.statusCode, "bytesWritten" to result.bytesWritten, "headers" to result.headers),
                    )
                } catch (error: Exception) {
                    promise.reject("ERR_LOCAL_DOWNLOAD", error.message ?: "Local download failed", error)
                }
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
                try {
                    val result =
                        glassesWifi().network.upload(url, File(source), headers, connectionTimeoutMs, readTimeoutMs, requestId) { done, total ->
                            sendEvent("uploadProgress", mapOf("requestId" to requestId, "bytesSent" to done, "contentLength" to total))
                        }
                    promise.resolve(mapOf("statusCode" to result.statusCode, "body" to result.body))
                } catch (error: Exception) {
                    promise.reject("ERR_LOCAL_UPLOAD", error.message ?: "Local upload failed", error)
                }
            }
        }

        /**
         * A WebSocket to the glasses over the link. Resolves once it is open; its text messages come
         * as `socketMessage` and its end as `socketClosed`, once.
         */
        AsyncFunction("openSocket") { socketId: String, url: String, timeoutMs: Int, promise: Promise ->
            openSocket(socketId, url, timeoutMs, promise)
        }

        /** False when the socket is gone or its send buffer is full. */
        AsyncFunction("socketSend") { socketId: String, text: String -> sockets[socketId]?.send(text) ?: false }

        AsyncFunction("closeSocket") { socketId: String ->
            sockets.remove(socketId)?.close(1000, null)
            wired?.network?.untrackSocket(socketId)
        }

        AsyncFunction("cancel") { requestId: String -> runCatching { glassesWifi().network.cancel(requestId) } }

        OnDestroy {
            // A reloaded bundle holds nothing: give its holds back.
            val entries = holds.values.toList()
            holds.clear()
            entries.forEach { entry ->
                entry.removeListener?.invoke()
                entry.job?.takeIf { entry.hold == null }?.cancel()
            }
            CoroutineScope(Dispatchers.Default).launch { entries.forEach { it.hold?.release() } }
            synchronized(lock) {
                unwire?.invoke()
                unwire = null
                wired = null
            }
            scope.cancel()
        }
    }

    private val sockets = ConcurrentHashMap<String, WebSocket>()

    private fun openSocket(socketId: String, url: String, timeoutMs: Int, promise: Promise) {
        val network = glassesWifi().network
        val client =
            try {
                network.okHttpClient(timeoutMs.toLong())
            } catch (error: Exception) {
                promise.reject("ERR_LOCAL_SOCKET", error.message ?: "Local WiFi is not connected", error)
                return
            }
        val settled = AtomicBoolean(false)
        val closed = AtomicBoolean(false)
        fun ended(reason: String) {
            sockets.remove(socketId)
            network.untrackSocket(socketId)
            if (!settled.getAndSet(true)) {
                promise.reject("ERR_LOCAL_SOCKET", reason, null)
            } else if (!closed.getAndSet(true)) {
                sendEvent("socketClosed", mapOf("socketId" to socketId, "reason" to reason))
            }
        }
        val socket =
            client.newWebSocket(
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

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = ended(t.message ?: "socket failed")
                },
            )
        sockets[socketId] = socket
        network.trackSocket(socketId, socket)
    }

    /** The SDK's glasses Wi-Fi, with this module listening to it. */
    private fun glassesWifi(): GlassesWifi {
        val sdk =
            (appContext.registry.getModule("BluetoothSdk") as? BluetoothSdkModule)?.sdkInstance
                ?: throw CodedException("sdk_not_initialized", "The Bluetooth SDK is not initialized", null)
        val wifi = sdk.glassesWifi
        synchronized(lock) {
            if (wired !== wifi) {
                unwire?.invoke()
                val removeLink = wifi.addLinkListener { binding -> sendEvent("glassesWifiLinkChanged", mapOf("binding" to binding?.toMap())) }
                val removeFailure =
                    wifi.addWifiDirectJoinFailureListener { failure ->
                        sendEvent(
                            "glassesWifiJoinFailure",
                            buildMap {
                                put("stage", failure.error.stage.wire)
                                failure.error.code?.let { put("code", it) }
                                put("message", failure.error.message ?: "")
                                put("consumers", failure.consumers)
                            },
                        )
                    }
                unwire = {
                    removeLink()
                    removeFailure()
                }
                wired = wifi
            }
        }
        return wifi
    }

    private fun eventMap(holdId: String, event: GlassesWifiEvent): Map<String, Any> =
        when (event) {
            is GlassesWifiEvent.Lost -> mapOf("holdId" to holdId, "type" to "lost", "reason" to event.reason, "deadlineAt" to event.deadlineAt)
            is GlassesWifiEvent.Restored -> mapOf("holdId" to holdId, "type" to "restored", "binding" to event.binding.toMap())
            is GlassesWifiEvent.Ended -> mapOf("holdId" to holdId, "type" to "ended", "reason" to event.reason)
        }

    private fun failure(stage: String?, code: String?, message: String, cancelled: Boolean): Map<String, Any> =
        buildMap {
            put("ok", false)
            stage?.let { put("stage", it) }
            code?.let { put("code", it) }
            put("message", message)
            put("cancelled", cancelled)
        }

    private fun connectivityManager(): ConnectivityManager =
        requireNotNull(appContext.reactContext?.getSystemService(ConnectivityManager::class.java)) {
            "ConnectivityManager is unavailable"
        }
}
