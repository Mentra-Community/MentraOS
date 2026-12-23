package com.mentra.bluetoothsdk.glasseswifi

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.telephony.TelephonyManager
import androidx.core.content.ContextCompat
import com.mentra.bluetoothsdk.MentraBluetoothSdk
import com.mentra.bluetoothsdk.BluetoothSdkException
import com.mentra.bluetoothsdk.GlassesRuntimeState
import com.mentra.bluetoothsdk.HotspotStatus
import com.mentra.bluetoothsdk.HotspotStatusEvent
import com.mentra.bluetoothsdk.MentraBluetoothSdkListener
import java.util.concurrent.CopyOnWriteArraySet
import com.mentra.bluetoothsdk.transport.GlassesWifiFiles
import com.mentra.bluetoothsdk.transport.GlassesWifiSockets
import com.mentra.bluetoothsdk.transport.TransportWifiLink
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

/**
 * The glasses Wi-Fi link, `MentraBluetoothSdk.glassesWifi`: the one owner of the phone's Wi-Fi
 * link to the glasses, for every feature that needs more than Bluetooth carries (photos and gallery
 * files, updates, video).
 *
 * Hold it with [hold] (or [holdIfUp] for a use that must not bring it up), make requests to the
 * glasses with [network]'s functions while you hold it, and release the hold. The first hold brings
 * the link up, later ones share it, and it goes down 5 s after the last release. The link comes
 * back by itself after the glasses restart. See [GlassesWifiService].
 *
 * Joining needs the Nearby devices permission (Android 13+; fine location before): ask for
 * [requiredPermission] before holding the link, or the hold fails with `WIFI_PERMISSION_DENIED`.
 *
 * Threads: everything here can be called from any thread. The service runs on its own thread,
 * "GlassesWifi", and calls listeners (and holds' event listeners) there: don't block in them.
 * [network]'s `request`, `download` and `upload` block, so call them off the main thread.
 */
class GlassesWifi internal constructor(
    context: Context,
    sdk: MentraBluetoothSdk,
    // Hardware tests can select one radio while keeping the SDK's link lifecycle and transport.
    measureLanUpload: Boolean = true,
    decorate: (GlassesWifiPlatform) -> GlassesWifiPlatform = { it },
) {
    private val dispatcher = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "GlassesWifi") }.asCoroutineDispatcher()
    private lateinit var service: GlassesWifiService

    /** Requests to the glasses over the link, bound to it. */
    val network: GlassesWifiNetwork = GlassesWifiNetwork(context, measureLanUpload) { reason -> service.onNetworkLost(reason) }

    private val platform = AndroidGlassesWifiPlatform(context.applicationContext, sdk, network)
    private val sdkListener =
        object : MentraBluetoothSdkListener {
            override fun onGlassesChanged(glasses: GlassesRuntimeState) {
                service.onGlassesLink(GlassesWifiPlatform.GlassesLink(glasses.connected, glasses.ready))
            }

            override fun onHotspotStatusChanged(event: HotspotStatusEvent) {
                service.onHotspotReport(event.status.state)
            }
        }
    private val sdkRef = sdk
    private val appContext = context.applicationContext

    private val radio = PhoneWifiRadio(appContext.getSystemService(WifiManager::class.java)?.wifiState)
    private val radioListeners = CopyOnWriteArraySet<(Boolean) -> Unit>()

    internal fun addPhoneWifiListener(listener: (Boolean) -> Unit): () -> Unit {
        radioListeners.add(listener)
        return { radioListeners.remove(listener) }
    }

    /** A change to the radio says nothing about who changed it, or where. */
    private val wifiStateReceiver =
        object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                val state = intent.getIntExtra(WifiManager.EXTRA_WIFI_STATE, WifiManager.WIFI_STATE_UNKNOWN)
                if (state == WifiManager.WIFI_STATE_ENABLED) service.onPhoneWifiEnabled()
                radio.changed(state)?.let { enabled -> radioListeners.forEach { it(enabled) } }
            }
        }

    init {
        service = GlassesWifiService(decorate(platform), dispatcher)
        sdk.addListener(sdkListener)
        val filter = IntentFilter(WifiManager.WIFI_STATE_CHANGED_ACTION)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            appContext.registerReceiver(wifiStateReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            appContext.registerReceiver(wifiStateReceiver, filter)
        }
        // The transport's Wi-Fi socket rides the link while it is up.
        val transport = TransportWifiLink.shared
        transport.attach(GlassesWifiSockets(network))
        transport.attachFiles(GlassesWifiFiles(this))
        addLinkListener { binding -> transport.linkChanged(binding?.gateway) }
        transport.linkChanged(link?.gateway)
    }

    /** The link as it is now, whoever holds it, or null when it is down. */
    val link: GlassesWifiBinding?
        get() = service.link

    /** Hold the link, bringing it up if nobody holds it yet. Cancel the call to give the hold back. */
    suspend fun hold(options: GlassesWifiHoldOptions): GlassesWifiHold = service.hold(options)

    /** Hold the link, bringing it up if nobody holds it yet. */
    suspend fun hold(consumer: String): GlassesWifiHold = service.hold(GlassesWifiHoldOptions(consumer))

    /** Hold the link only if it is up now; never brings it up. Null when it is down. */
    suspend fun holdIfUp(consumer: String): GlassesWifiHold? = service.holdIfUp(consumer)

    /** Hear the link go up (its binding) and down (null). Called on the service's thread. Returns a remover. */
    fun addLinkListener(listener: (GlassesWifiBinding?) -> Unit): () -> Unit = service.addLinkListener(listener)

    /** Hear every Wi-Fi Direct join that fails while the link is held. Returns a remover. */
    fun addWifiDirectJoinFailureListener(listener: (WifiDirectJoinFailure) -> Unit): () -> Unit =
        service.addWifiDirectJoinFailureListener(listener)

    /** The runtime permission a join needs on this phone. */
    val requiredPermission: String
        get() = AndroidGlassesWifiPlatform.permission()

    /** Whether the OS reports the phone's own internet within [timeoutMs]: a validated default network. */
    suspend fun awaitPhoneInternet(timeoutMs: Long): Boolean = platform.awaitPhoneInternet(timeoutMs)

    internal fun close() {
        sdkRef.removeListener(sdkListener)
        runCatching { appContext.unregisterReceiver(wifiStateReceiver) }
        service.close()
        network.close()
        dispatcher.close()
    }
}

/** The glasses Wi-Fi service's view of this phone and the connected glasses. */
internal class AndroidGlassesWifiPlatform(
    private val context: Context,
    private val sdk: MentraBluetoothSdk,
    private val network: GlassesWifiNetwork,
) : GlassesWifiPlatform {
    companion object {
        /** Nearby devices exists from API 33; before it, Wi-Fi scans and Wi-Fi Direct need fine location. */
        fun permission(): String =
            if (Build.VERSION.SDK_INT >= 33) Manifest.permission.NEARBY_WIFI_DEVICES else Manifest.permission.ACCESS_FINE_LOCATION
    }

    private val connectivity = context.getSystemService(ConnectivityManager::class.java)

    override suspend fun wifiPermissionGranted(): Boolean =
        ContextCompat.checkSelfPermission(context, permission()) == PackageManager.PERMISSION_GRANTED

    override suspend fun phoneWifiEnabled(): Boolean = network.isWifiEnabled()

    // Right after connecting, it waits for the glasses to say what they support.
    private var updateOnly = false
    override suspend fun chooseLink() = withContext(Dispatchers.IO) {
        network.chooseLink().also { updateOnly = it.updateOnly }
    }

    override suspend fun phoneHasInternet(): Boolean = hasInternet(connectivity.getNetworkCapabilities(connectivity.activeNetwork))

    private fun hasInternet(capabilities: NetworkCapabilities?): Boolean =
        capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)

    override suspend fun hotspotLeavesNoInternet(): Boolean {
        val active = connectivity.activeNetwork ?: return false
        val capabilities = connectivity.getNetworkCapabilities(active) ?: return false
        // No internet now, or not over Wi-Fi: the join takes nothing the phone has.
        if (!hasInternet(capabilities) || !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return false
        // A second Wi-Fi radio joins the hotspot beside the phone's own network.
        val wifi = context.getSystemService(WifiManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && wifi?.isStaConcurrencyForLocalOnlyConnectionsSupported == true) return false
        @Suppress("DEPRECATION")
        val other =
            connectivity.allNetworks.any { network ->
                connectivity.getNetworkCapabilities(network)?.let {
                    hasInternet(it) &&
                        (it.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) || it.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
                } == true
            }
        if (other) return false
        // A phone with a SIM and mobile data on brings mobile data up once its Wi-Fi goes.
        val telephony = context.getSystemService(TelephonyManager::class.java) ?: return true
        if (telephony.simState != TelephonyManager.SIM_STATE_READY) return true
        // Reading it can need a permission the app lacks: then mobile data is taken to be on.
        return !(runCatching { telephony.isDataEnabled }.getOrDefault(true))
    }

    override suspend fun awaitPhoneInternet(timeoutMs: Long): Boolean =
        suspendCancellableCoroutine { continuation ->
            val settled = AtomicBoolean(false)
            val timer = Executors.newSingleThreadScheduledExecutor()
            val callback =
                object : ConnectivityManager.NetworkCallback() {
                    override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                        if (hasInternet(capabilities)) settle(true)
                    }

                    fun settle(internet: Boolean) {
                        if (!settled.compareAndSet(false, true)) return
                        runCatching { connectivity.unregisterNetworkCallback(this) }
                        timer.shutdownNow()
                        if (continuation.isActive) continuation.resume(internet)
                    }
                }
            // Scheduled first: the callback may settle at once and shut the timer down.
            timer.schedule({ callback.settle(false) }, timeoutMs.coerceAtLeast(0), java.util.concurrent.TimeUnit.MILLISECONDS)
            // Delivers the current default network's capabilities at once, so a phone that never lost
            // its internet (another Wi-Fi radio, Wi-Fi Direct) resolves without waiting.
            try {
                connectivity.registerDefaultNetworkCallback(callback)
            } catch (error: RuntimeException) {
                callback.settle(false)
                return@suspendCancellableCoroutine
            }
            // A holder joining near the deadline may only have a millisecond left. If the
            // timeout fired before registration, its earlier unregister could not remove us.
            if (settled.get()) runCatching { connectivity.unregisterNetworkCallback(callback) }
            continuation.invokeOnCancellation { callback.settle(false) }
        }

    override suspend fun setHotspot(enabled: Boolean): GlassesWifiPlatform.Hotspot {
        val event =
            try {
                sdk.setHotspotState(enabled, updateBootstrap = updateOnly)
            } catch (error: BluetoothSdkException) {
                throw CodedError(error.code, error.message ?: error.code)
            }
        return when (val status = event.status) {
            is HotspotStatus.Enabled -> GlassesWifiPlatform.Hotspot(status.state, status.ssid, status.password, status.localIp)
            else -> GlassesWifiPlatform.Hotspot(status.state)
        }
    }

    override suspend fun joinHotspot(
        ssid: String,
        password: String,
        gateway: String?,
        frequency: Int?,
        purpose: GlassesWifiPurpose,
        onPermissionRequired: (String) -> Unit,
    ): String? = network.joinHotspot(ssid, password, purpose == GlassesWifiPurpose.INCOMING_SERVER)

    override suspend fun joinWifiDirect(purpose: GlassesWifiPurpose): GlassesWifiPlatform.DirectJoin = network.joinWifiDirect()

    override suspend fun tryLan(purpose: GlassesWifiPurpose): GlassesWifiBinding? =
        if (purpose == GlassesWifiPurpose.OUTGOING_CLIENT) network.tryLan(connectivity) else null

    override suspend fun leave() = network.leave()

    override fun glassesLink(): GlassesWifiPlatform.GlassesLink {
        val glasses = sdk.getGlasses()
        return GlassesWifiPlatform.GlassesLink(glasses.connected, glasses.ready)
    }
}

/** Android normally reports ENABLED → DISABLING → DISABLED. Only stable changes are evidence. */
internal class PhoneWifiRadio(initial: Int?) {
    private var previous = initial

    fun changed(state: Int): Boolean? {
        when (state) {
            WifiManager.WIFI_STATE_ENABLING, WifiManager.WIFI_STATE_DISABLING -> return null
            WifiManager.WIFI_STATE_ENABLED, WifiManager.WIFI_STATE_DISABLED -> Unit
            else -> {
                previous = null
                return null
            }
        }
        val old = previous
        previous = state
        return when {
            old == WifiManager.WIFI_STATE_ENABLED && state == WifiManager.WIFI_STATE_DISABLED -> false
            old == WifiManager.WIFI_STATE_DISABLED && state == WifiManager.WIFI_STATE_ENABLED -> true
            else -> null
        }
    }
}
