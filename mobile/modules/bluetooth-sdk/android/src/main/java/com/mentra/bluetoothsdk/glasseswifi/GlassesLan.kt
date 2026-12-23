package com.mentra.bluetoothsdk.glasseswifi

import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import com.mentra.bluetoothsdk.hotspot.GlassesWifiDirect
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Proxy
import java.net.URL
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import org.json.JSONException
import org.json.JSONObject

/** A fresh name for one BLE-negotiated endpoint. A stale URL must never resolve on a later link. */
internal class LanEndpoint(val id: String, val address: String, private val token: String, private val fingerprint: String) {
    val gateway = "mentra-$id.invalid"
    val authorization get() = "Bearer $token"

    init {
        val bytes = address.split('.').map { it.toIntOrNull() }
        require(bytes.size == 4 && bytes.all { it != null && it in 0..255 } && bytes.joinToString(".") == address)
        require(bytes[0] == 10 || bytes[0] == 172 && bytes[1] in 16..31 || bytes[0] == 192 && bytes[1] == 168)
        val hex = Regex("[0-9a-f]{64}")
        require(hex.matches(token) && hex.matches(fingerprint))
    }

    fun secure(url: URL): URL {
        if (url.protocol != "http" || url.host != gateway || url.port != 8089 || url.userInfo != null) {
            throw IOException("URL does not belong to the active glasses LAN session")
        }
        return URL("https", address, 8090, url.file)
    }

    fun verify(der: ByteArray) {
        val digest = MessageDigest.getInstance("SHA-256").digest(der).joinToString("") { "%02x".format(it) }
        if (digest != fingerprint) throw CertificateException("Glasses LAN certificate mismatch")
    }
}

/** Authenticate the very first TLS connection with the leaf fingerprint delivered over paired Bluetooth.
 * Keep normal hostname checks: the glasses put their station IP in the certificate SAN. */
internal class GlassesLan(private val endpoint: LanEndpoint, val network: Network, val local: String) {
    private val trust = object : X509TrustManager {
        override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException()
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            endpoint.verify(chain.firstOrNull()?.encoded ?: throw CertificateException())
        }
    }
    private val tls = SSLContext.getInstance("TLS").apply { init(arrayOf(), arrayOf(trust), null) }.socketFactory
    val gateway get() = endpoint.gateway
    val peer get() = endpoint.address

    fun open(url: URL): HttpsURLConnection =
        (network.openConnection(endpoint.secure(url), Proxy.NO_PROXY) as HttpsURLConnection).apply {
            sslSocketFactory = tls
            instanceFollowRedirects = false
            setRequestProperty("Authorization", endpoint.authorization)
        }

    /** OkHttp has normalized ws to http before running application interceptors. */
    fun client(builder: OkHttpClient.Builder): OkHttpClient = builder
        .socketFactory(network.socketFactory)
        .sslSocketFactory(tls, trust)
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .addInterceptor { chain ->
            val request = chain.request()
            chain.proceed(request.newBuilder().url(endpoint.secure(request.url.toUrl()))
                .header("Authorization", endpoint.authorization).build())
        }.build()

    private val health by lazy {
        LanHealth(client(OkHttpClient.Builder().retryOnConnectionFailure(false).callTimeout(2, TimeUnit.SECONDS)),
            "http://$gateway:8089/api/health")
    }

    suspend fun healthy(measureUpload: Boolean = false) = health.check(measureUpload)
}

/** Measure local upload at selection. Renewals and older servers only need the authenticated GET. */
internal class LanHealth(private val client: OkHttpClient, url: String) {
    private val get = Request.Builder().url(url).build()

    suspend fun check(measureUpload: Boolean): Boolean {
        val advertised = request(get) { it.header("X-Lan-Probe-Bytes").orEmpty() } ?: return false
        if (!measureUpload || advertised != Probe.contentLength().toString()) return true
        val upload = get.newBuilder().post(Probe).build()
        // Confirm a slow sample once, without repeating discovery or the authenticated GET.
        repeat(2) {
            val micros = request(upload) { JSONObject(it.peekBody(128).string()).optLong("upload_us") } ?: return false
            if (micros <= 0) return false
            // Both ASGs exclude 128 KiB of warm-up. Bits per microsecond = Mbps.
            if ((Probe.contentLength() - 128 * 1024) * 8.0 / micros >= 20.0) return true
        }
        return false
    }

    private object Probe : RequestBody() {
        private val zeros = ByteArray(16 * 1024)
        override fun contentType() = "application/octet-stream".toMediaType()
        override fun contentLength() = 1024L * 1024
        override fun isOneShot() = true
        override fun writeTo(sink: BufferedSink) {
            repeat((contentLength() / zeros.size).toInt()) { sink.write(zeros) }
        }
    }

    private suspend fun <T> request(request: Request, read: (Response) -> T): T? =
        suspendCancellableCoroutine { continuation ->
            val call = client.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resume(null)
                override fun onResponse(call: Call, response: Response) {
                    val result = try {
                        response.use { if (it.isSuccessful) read(it) else null }
                    } catch (_: IOException) { null } catch (_: JSONException) { null }
                    continuation.resume(result)
                }
            })
        }
}

// IpPrefix(InetAddress, prefixLength) is only public from Android 13 onward.
internal fun sameLan(local: InetAddress, peer: InetAddress, prefix: Int): Boolean {
    if (local !is Inet4Address || peer !is Inet4Address || local == peer || prefix !in 1..32) return false
    val differing = ByteBuffer.wrap(local.address).int xor ByteBuffer.wrap(peer.address).int
    return differing.ushr(32 - prefix) == 0
}

/** Only the glasses Wi-Fi service can start a lease. The authenticated Wi-Fi health check renews it. */
internal class LanLease {
    companion object {
        private val pending = ConcurrentHashMap<String, CompletableDeferred<JSONObject>>()

        fun status(message: JSONObject) {
            pending[message.optString("request_id")]?.complete(message)
        }
    }

    private val id = UUID.randomUUID().toString()
    private val response = CompletableDeferred<JSONObject>()
    private val sender = GlassesWifiDirect.sender
    private val native = GlassesWifiDirect.protocol == GlassesWifiDirect.Protocol.REQUESTS
    private var refresh: Job? = null
    private var closed = false
    private var requested = false

    @Synchronized private fun start(): Boolean {
        if (closed) return false
        if (native) {
            requested = true
            GlassesTransport.shared.messages.request(Nodes.ASG, MessageType.WIFI_LAN_START,
                JSONObject().put("lease_id", id), timeoutMs = 3000) { answer ->
                response.complete(if (answer.ok) answer.body ?: JSONObject() else JSONObject())
            }
            return true
        }
        if (sender == null) return false
        val sent = sender.invoke(JSONObject().put("type", "wifi_lan_start").put("request_id", id))
        requested = requested || sent
        return sent
    }

    suspend fun discover(connectivity: ConnectivityManager, measureUpload: Boolean): GlassesLan? {
        if (!GlassesWifiDirect.lan) return null
        val wifi = connectivity.allNetworks.filter {
            connectivity.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        }
        if (wifi.isEmpty()) return null
        if (!native) pending[id] = response
        val reply = try {
            if (!start()) return null
            if (native) response.await() else withTimeoutOrNull(3000) { response.await() } ?: return null
        } finally { pending.remove(id) }
        if ((!native && reply.optString("state") != "ready") || reply.optInt("port") != 8090) return null
        val endpoint = try {
            LanEndpoint(id, reply.optString("address"), reply.optString("token"), reply.optString("certificate_sha256"))
        } catch (_: IllegalArgumentException) { return null }
        val peer = InetAddress.getByName(endpoint.address)
        for (network in wifi) {
            val local = connectivity.getLinkProperties(network)?.linkAddresses?.firstOrNull {
                sameLan(it.address, peer, it.prefixLength)
            } ?: continue
            val link = GlassesLan(endpoint, network, local.address.hostAddress ?: continue)
            if (link.healthy(measureUpload)) return link
        }
        return null
    }

    @Synchronized fun maintain(link: GlassesLan, lost: () -> Unit) {
        if (closed) return
        refresh = kotlinx.coroutines.CoroutineScope(Dispatchers.IO).launch {
            while (true) {
                delay(30_000)
                if (!link.healthy()) {
                    currentCoroutineContext().ensureActive()
                    lost()
                    break
                }
            }
        }
    }

    @Synchronized fun close() {
        if (closed) return
        closed = true
        response.cancel()
        refresh?.cancel()
        if (requested && native) {
            GlassesTransport.shared.messages.request(Nodes.ASG, MessageType.WIFI_LAN_STOP,
                JSONObject().put("lease_id", id)) {}
        } else if (requested) sender?.invoke(JSONObject().put("type", "wifi_lan_stop").put("request_id", id))
    }
}
