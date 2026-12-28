package com.mentra.bluetoothsdk.hotspot

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.NetworkInfo
import android.net.wifi.WifiManager
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pGroup
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject

/**
 * The phone's join of the glasses' Wi-Fi Direct group, the second link of the glasses Wi-Fi service.
 *
 * Bluetooth asks the glasses for a group (`wifi_direct_start`); they create it as group owner and
 * answer with its name and passphrase. The phone joins with [WifiP2pConfig.Builder], which goes
 * straight to the WPA2 join: no discovery, no WPS and no dialog on either side. Android keeps the
 * group on its local network, so the phone's own Wi-Fi or cellular stays its internet, and there
 * is no [android.net.Network] for it: sockets reach the group's subnet without one.
 *
 * Blocking; runs on the joining thread. [release] ends a join in progress.
 */
internal class WifiDirectJoin(context: Context) {
    data class Joined(
        val ssid: String,
        val interfaceName: String,
        val localIpv4: String,
        val prefixLength: Int,
        val gateway: String,
    )

    private val context = context.applicationContext
    private val lock = Any()
    private var manager: WifiP2pManager? = null
    private var channel: WifiP2pManager.Channel? = null
    private var receiver: BroadcastReceiver? = null
    private var wake: CountDownLatch? = null
    private var joined: Joined? = null
    private var onLost: (() -> Unit)? = null
    private var releases = 0

    /** Which link the connected glasses get, and why. */
    data class Choice(val wifiDirect: Boolean, val reason: String)

    /**
     * The link kind for the connected glasses, decided once they have said what they support in
     * their `version_info`: Wi-Fi Direct on Live 2 or when Live 1 advertises it, unless this phone's own hotspot is on
     * (asked for a group then, Samsung offers to turn the person's hotspot off, and the glasses'
     * hotspot works beside it). Throws when the glasses never say.
     */
    @Throws(ScopedNetworkError::class)
    fun choose(): Choice {
        val version = GlassesWifiDirect.awaitVersion(CAPABILITY_WAIT_MS)
            ?: throw ScopedNetworkError.RequestFailed("glasses_capability_unknown")
        val choice = when {
            version < 1 -> Choice(false, "the glasses don't advertise Wi-Fi Direct")
            phoneHotspotOn() -> Choice(false, "this phone's own hotspot is on")
            else -> Choice(true, "the glasses support Wi-Fi Direct")
        }
        SoftApTrace.stage("link_kind", "wifiDirect" to choice.wifiDirect, "reason" to choice.reason)
        return choice
    }

    @Throws(ScopedNetworkError::class)
    fun join(onLost: () -> Unit): Joined {
        choose().takeUnless { it.wifiDirect }?.let { throw ScopedNetworkError.RequestFailed("wifi_direct_unavailable: ${it.reason}") }
        val releasesAtStart = synchronized(lock) { releases }
        val cancelled = { synchronized(lock) { releases != releasesAtStart } }

        // 1. Ask the glasses for a group, on the phone's own Wi-Fi channel when it has one.
        val status = arrayOfNulls<JSONObject>(1)
        val answered = latch()
        val frequency = currentWifiFrequency()
        val native = GlassesWifiDirect.protocol == GlassesWifiDirect.Protocol.REQUESTS
        if (native) {
            val body = JSONObject().apply { if (frequency > 0) put("frequency", frequency) }
            GlassesTransport.shared.messages.request(Nodes.ASG, MessageType.WIFI_DIRECT_START, body,
                timeoutMs = GLASSES_ANSWER_TIMEOUT_MS) { answer ->
                status[0] = if (answer.ok) answer.body else JSONObject().put("error", answer.code)
                answered.countDown()
            }
        } else {
            val answer = StartAnswer()
            GlassesWifiDirect.onStatus { json ->
                if (answer.answers(json.optString("state"), json.has("error"))) {
                    status[0] = json
                    answered.countDown()
                }
            }
            if (!GlassesWifiDirect.start(frequency)) {
                throw ScopedNetworkError.RequestFailed("wifi_direct_glasses_not_connected")
            }
        }
        // The request timeout starts on acknowledgement. Only Live 1 events need a separate deadline.
        await(answered, if (native) null else GLASSES_ANSWER_TIMEOUT_MS, cancelled, "wifi_direct_glasses_no_answer")
        val group = status[0] ?: throw ScopedNetworkError.RequestFailed("wifi_direct_glasses_no_answer")
        if (group.optString("state") != "ready") {
            throw ScopedNetworkError.RequestFailed("wifi_direct_glasses_" + group.optString("error", group.optString("state")))
        }
        val ssid = group.optString("ssid")
        val passphrase = group.optString("passphrase")
        val gateway = group.optString("address")
        if (ssid.isEmpty() || passphrase.isEmpty() || gateway.isEmpty()) {
            throw ScopedNetworkError.RequestFailed("wifi_direct_glasses_sent_no_credentials")
        }

        // 2. Join it. The OS can end an attempt before the group forms, with no answer to the
        // connect: right after the phone leaves the glasses' hotspot, its station reconnects to its
        // own Wi-Fi on the same channel, and the first association can find no group
        // (P2P-GROUP-FORMATION-FAILURE). The OS reports that attempt disconnected; connect again
        // while the join's time lasts.
        val current = AtomicReference<Attempt?>(null)
        val groupGone = AtomicReference<CountDownLatch?>(null)
        val (m, c) = ensureChannel(
            onInfo = { info ->
                if (!info.groupFormed) groupGone.get()?.countDown()
                if (info.groupFormed && !info.isGroupOwner && info.groupOwnerAddress?.hostAddress == gateway) {
                    current.get()?.done?.countDown()
                }
            },
            onState = { state -> current.get()?.let { if (it.progress.ended(state)) it.end() } },
        )
        val config =
            WifiP2pConfig.Builder()
                .setNetworkName(ssid)
                .setPassphrase(passphrase)
                .enablePersistentMode(false)
                .apply { group.optInt("frequency", 0).takeIf { it > 0 }?.let(::setGroupOperatingFrequency) }
                .build()
        // A group the phone is still in refuses every connect ("Dropping connect request"): Android
        // keeps it when the app process that joined it ends without leaving, as on an update or a
        // crash. The glasses then answer the start with that same group, which the phone joins as it
        // is; any other group is left first.
        val existing = groupNow(m, c)
        val action = existingGroup(existing?.networkName, existing?.isGroupOwner == true, ssid)
        when (action) {
            ExistingGroup.ADOPT -> SoftApTrace.stage("wifi_direct_group_adopted", "ssid" to ssid)
            ExistingGroup.REMOVE -> {
                SoftApTrace.stage("wifi_direct_other_group_removed", "ssid" to existing?.networkName.orEmpty())
                removeGroupNow(m, c, groupGone)
            }
            ExistingGroup.NONE -> Unit
        }
        var tries = 0
        if (action != ExistingGroup.ADOPT) joinWithin(JOIN_TIMEOUT_MS, SystemClock::elapsedRealtime) { remainingMs ->
            tries++
            val attempt = Attempt(latch())
            current.set(attempt)
            SoftApTrace.stage("wifi_direct_join_requested", "ssid" to ssid, "attempt" to tries)
            try {
                m.connect(
                    c,
                    config,
                    object : WifiP2pManager.ActionListener {
                        override fun onSuccess() = Unit

                        override fun onFailure(reason: Int) {
                            attempt.refused = reason
                            attempt.done.countDown()
                        }
                    },
                )
            } catch (error: SecurityException) {
                throw ScopedNetworkError.PermissionDenied(nearbyPermission())
            }
            await(attempt.done, remainingMs, cancelled, "wifi_direct_join_timeout")
            attempt.refused?.let { throw ScopedNetworkError.RequestFailed("wifi_direct_connect_refused_$it") }
            if (attempt.ended) SoftApTrace.stage("wifi_direct_join_attempt_ended", "ssid" to ssid, "attempt" to tries)
            !attempt.ended
        }
        current.set(null)

        // 3. The phone's address on the group's interface.
        val deadline = SystemClock.elapsedRealtime() + ADDRESS_WAIT_MS
        var local: Pair<NetworkInterface, java.net.InterfaceAddress>? = null
        while (local == null && SystemClock.elapsedRealtime() < deadline && !cancelled()) {
            local = p2pAddress(gateway)
            if (local == null) Thread.sleep(150)
        }
        if (cancelled()) throw ScopedNetworkError.Cancelled(ssid)
        val (iface, address) = local ?: throw ScopedNetworkError.NoLocalAddress(ssid)
        val result =
            Joined(ssid, iface.name, address.address.hostAddress!!, address.networkPrefixLength.toInt(), gateway)
        synchronized(lock) {
            joined = result
            this.onLost = onLost
        }
        // From now on, the group going away on either side is a loss.
        GlassesWifiDirect.onStatus { json -> if (json.optString("state") in setOf("stopped", "error")) lost() }
        SoftApTrace.stage("wifi_direct_joined", "ssid" to ssid, "localIpv4" to result.localIpv4, "interface" to iface.name)
        return result
    }

    /** Leave the group and tell the glasses to remove it. Ends a join in progress. */
    fun release() {
        val hadLink: Boolean
        synchronized(lock) {
            releases++
            wake?.countDown()
            hadLink = joined != null || wake != null
            joined = null
            onLost = null
        }
        GlassesWifiDirect.onStatus(null)
        leaveGroup()
        if (hadLink) GlassesWifiDirect.stop()
    }

    private fun lost() {
        val notify = synchronized(lock) {
            if (joined == null) return
            joined = null
            onLost.also { onLost = null }
        }
        SoftApTrace.failure("wifi_direct_lost")
        notify?.invoke()
    }

    private fun latch(): CountDownLatch = CountDownLatch(1).also { synchronized(lock) { wake = it } }

    private fun await(latch: CountDownLatch, timeoutMs: Long?, cancelled: () -> Boolean, timeoutReason: String) {
        val done = if (timeoutMs == null) { latch.await(); true } else latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        synchronized(lock) { if (wake === latch) wake = null }
        if (cancelled()) throw ScopedNetworkError.Cancelled("the Wi-Fi Direct group")
        if (!done) throw ScopedNetworkError.RequestFailed(timeoutReason)
    }

    /**
     * Whether the phone shares its connection over its own Wi-Fi hotspot now. Android keeps its last
     * tethering state as a sticky broadcast any app can read, listing the interfaces sharing. The
     * network stack sends it, not the system, so a not-exported registration would not see it; with
     * no receiver, nothing is delivered either way.
     */
    private fun phoneHotspotOn(): Boolean {
        val filter = IntentFilter(ACTION_TETHER_STATE_CHANGED)
        val state =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(null, filter, Context.RECEIVER_EXPORTED)
            } else {
                context.registerReceiver(null, filter)
            } ?: return false
        return sharesOverWifi(state.getStringArrayListExtra(EXTRA_ACTIVE_TETHER).orEmpty())
    }

    private fun nearbyPermission(): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.NEARBY_WIFI_DEVICES
        } else {
            Manifest.permission.ACCESS_FINE_LOCATION
        }

    @Suppress("DEPRECATION")
    private fun currentWifiFrequency(): Int =
        usableGroupFrequency(
            runCatching { context.getSystemService(WifiManager::class.java)?.connectionInfo?.frequency ?: 0 }
                .getOrDefault(0),
        )

    /** The interface address on the group's subnet, beside the group owner's [gateway]. */
    private fun p2pAddress(gateway: String): Pair<NetworkInterface, java.net.InterfaceAddress>? {
        for (iface in NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()) {
            if (!iface.name.startsWith("p2p") || !iface.isUp) continue
            for (address in iface.interfaceAddresses) {
                val mine = (address.address as? Inet4Address)?.hostAddress ?: continue
                if (Ipv4Prefix(mine, address.networkPrefixLength.toInt()).contains(gateway)) return iface to address
            }
        }
        return null
    }

    @Suppress("DEPRECATION")
    private fun ensureChannel(
        onInfo: (WifiP2pInfo) -> Unit,
        onState: (String) -> Unit,
    ): Pair<WifiP2pManager, WifiP2pManager.Channel> {
        val m = manager ?: (context.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager)
            ?: throw ScopedNetworkError.RequestFailed("wifi_direct_unsupported")
        val c = channel ?: m.initialize(context, Looper.getMainLooper()) {
            channel = null
            lost()
        } ?: throw ScopedNetworkError.RequestFailed("wifi_direct_unsupported")
        manager = m
        channel = c
        receiver?.let { runCatching { context.unregisterReceiver(it) } }
        val r =
            object : BroadcastReceiver() {
                override fun onReceive(ctx: Context, intent: Intent) {
                    // The state this broadcast announces. Asked for later, the connection may already
                    // have moved on: a FAILED attempt reads as idle, and the join never retries.
                    // Only a broadcast without it is followed by a question to the OS.
                    runCatching {
                        val announced = connectionState(intent)
                        if (announced != null) {
                            onState(announced)
                        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            m.requestNetworkInfo(c) { info -> info?.detailedState?.let { onState(it.name) } }
                        }
                    }
                    // The group this broadcast announces, likewise: asked for later, a group the OS is
                    // removing can still be listed.
                    val handle = { info: WifiP2pInfo ->
                        onInfo(info)
                        if (!info.groupFormed) lost()
                    }
                    runCatching {
                        val announced = p2pInfo(intent)
                        if (announced != null) {
                            handle(announced)
                        } else {
                            m.requestConnectionInfo(c) { info -> info?.let(handle) }
                        }
                    }
                }
            }
        val filter = IntentFilter(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            context.registerReceiver(r, filter)
        }
        receiver = r
        return m to c
    }

    /** The P2P group this phone is in now, or null. */
    private fun groupNow(m: WifiP2pManager, c: WifiP2pManager.Channel): WifiP2pGroup? {
        val answer = arrayOfNulls<WifiP2pGroup>(1)
        val answered = CountDownLatch(1)
        try {
            m.requestGroupInfo(c) { group ->
                answer[0] = group
                answered.countDown()
            }
        } catch (error: SecurityException) {
            throw ScopedNetworkError.PermissionDenied(nearbyPermission())
        }
        answered.await(OS_ANSWER_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        return answer[0]
    }

    /**
     * Leave the phone's P2P group, and return once the OS reports it gone: `removeGroup` succeeding
     * only means the OS took the request, and the group goes a moment later.
     */
    private fun removeGroupNow(m: WifiP2pManager, c: WifiP2pManager.Channel, groupGone: AtomicReference<CountDownLatch?>) {
        val gone = CountDownLatch(1).also(groupGone::set)
        try {
            removeThenConfirm(
                remove = {
                    m.removeGroup(
                        c,
                        object : WifiP2pManager.ActionListener {
                            override fun onSuccess() = Unit

                            override fun onFailure(reason: Int) =
                                SoftApTrace.stage("wifi_direct_other_group_removal_refused", "reason" to reason)
                        },
                    )
                },
                awaitGone = { gone.await(OS_ANSWER_TIMEOUT_MS, TimeUnit.MILLISECONDS) },
                groupLeft = { groupNow(m, c) != null },
            )
        } finally {
            groupGone.set(null)
        }
    }

    private fun leaveGroup() {
        val m = manager ?: return
        val c = channel ?: return
        runCatching {
            m.cancelConnect(c, null)
            m.removeGroup(c, null)
        }
    }

    /**
     * Which `wifi_direct_status` answers the `wifi_direct_start` just sent. The glasses report every
     * change, so the `stopped` of the group a release just asked them to remove can reach the phone
     * after the next start went out: the glasses then go on to report this start `starting` and
     * `ready`. A `stopped` answers the start only once the glasses reported it `starting`, or when it
     * carries an error, like the one sent when the glasses disconnect.
     */
    internal class StartAnswer {
        private var started = false

        @Synchronized
        fun answers(state: String, hasError: Boolean): Boolean =
            when (state) {
                "starting" -> {
                    started = true
                    false
                }
                "ready", "error" -> true
                "stopped" -> started || hasError
                else -> false
            }
    }

    /** One `connect` of the join: it ends with the group formed, a refusal, or the OS ending it. */
    private class Attempt(val done: CountDownLatch) {
        val progress = ConnectProgress()
        @Volatile var refused: Int? = null
        @Volatile var ended = false

        fun end() {
            ended = true
            done.countDown()
        }
    }

    /**
     * Whether the OS ended a `connect` without a group, from the P2P connection's states
     * (`NetworkInfo.DetailedState` names). An attempt is over once it was `CONNECTING` and is back
     * to `DISCONNECTED` or `FAILED`. A `DISCONNECTED` before that is the state from before this
     * connect, such as the group a release just removed.
     */
    internal class ConnectProgress {
        private var connecting = false

        @Synchronized
        fun ended(state: String): Boolean =
            when (state) {
                "DISCONNECTED", "FAILED" -> connecting
                "IDLE" -> false
                else -> {
                    connecting = true
                    false
                }
            }
    }

    /** What to do with the group the phone is in when a join starts. */
    internal enum class ExistingGroup { NONE, ADOPT, REMOVE }

    internal companion object {
        /** The P2P connection state a connection-changed broadcast carries, or null if it has none. */
        fun connectionState(intent: Intent): String? {
            val info =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(WifiP2pManager.EXTRA_NETWORK_INFO, NetworkInfo::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra<NetworkInfo>(WifiP2pManager.EXTRA_NETWORK_INFO)
                }
            return info?.detailedState?.name
        }

        /** The P2P connection info a connection-changed broadcast carries, or null if it has none. */
        fun p2pInfo(intent: Intent): WifiP2pInfo? =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(WifiP2pManager.EXTRA_WIFI_P2P_INFO, WifiP2pInfo::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(WifiP2pManager.EXTRA_WIFI_P2P_INFO)
            }

        /**
         * Removes the phone's group: [remove] asks the OS to, [awaitGone] waits for the OS's
         * connection-changed broadcast to announce no group and says whether it did, and [groupLeft]
         * asks the OS whether one is still there. The join goes on once none is; otherwise its connect
         * would be refused.
         *
         * The removal's own answer is no verdict: the group can end on its own meanwhile, its owner
         * leaving, and the OS then refuses to remove a group it no longer has. Once the broadcast has
         * announced the group gone, a later question can still find it listed while the OS tears it
         * down, so it is asked only when no broadcast came in time.
         */
        fun removeThenConfirm(remove: () -> Unit, awaitGone: () -> Boolean, groupLeft: () -> Boolean) {
            remove()
            if (awaitGone()) return
            if (groupLeft()) throw ScopedNetworkError.RequestFailed("wifi_direct_other_group_not_removed")
        }

        /**
         * Returns [frequencyMhz] only when it is a non-DFS 2.4 GHz (`2412..2484`) or non-DFS 5 GHz
         * UNII-1 (`5180..5240`) / UNII-3 (`5745..5825`) channel that a P2P group owner can beacon on
         * without DFS master capability; returns `0` for DFS 5 GHz channels (ch 52–144, e.g.
         * 5260–5720 MHz), 6 GHz channels (≥5925 MHz), or invalid/non-positive values so the glasses
         * let Android pick a valid channel.
         */
        fun usableGroupFrequency(frequencyMhz: Int): Int =
            when (frequencyMhz) {
                in 2412..2484, in 5180..5240, in 5745..5825 -> frequencyMhz
                else -> 0
            }

        /**
         * Whether any of the [tethered] interfaces is a Wi-Fi hotspot: those that are not USB,
         * Bluetooth, Ethernet or a Wi-Fi Direct group. Vendors name hotspots freely (`wlan1`, `ap0`,
         * Samsung's `swlan0`), while the others keep their kernel names.
         */
        fun sharesOverWifi(tethered: List<String>): Boolean = tethered.any { !NOT_WIFI_TETHER.containsMatchIn(it) }

        private val NOT_WIFI_TETHER = Regex("^(rndis|usb|ncm|bt-pan|eth|p2p)")
        // TetheringManager's ACTION_TETHER_STATE_CHANGED and EXTRA_ACTIVE_TETHER, which are system API.
        const val ACTION_TETHER_STATE_CHANGED = "android.net.conn.TETHER_STATE_CHANGED"
        const val EXTRA_ACTIVE_TETHER = "tetherArray"

        /**
         * The group named [ssid] joined as a client is the glasses' group being joined: keep it. Any
         * other group, or one this phone owns, has to go before the phone can connect.
         */
        fun existingGroup(name: String?, isOwner: Boolean, ssid: String): ExistingGroup =
            when {
                name == null -> ExistingGroup.NONE
                !isOwner && name == ssid -> ExistingGroup.ADOPT
                else -> ExistingGroup.REMOVE
            }

        /**
         * Runs [attempt] with the time left of [budgetMs] until it returns true, the group formed. An
         * attempt that returns false, ended by the OS, is tried again while time is left; then the
         * join times out.
         */
        fun joinWithin(budgetMs: Long, now: () -> Long, attempt: (remainingMs: Long) -> Boolean) {
            val end = now() + budgetMs
            while (true) {
                val remaining = end - now()
                if (remaining <= 0) throw ScopedNetworkError.RequestFailed("wifi_direct_join_timeout")
                if (attempt(remaining)) return
            }
        }

        const val GLASSES_ANSWER_TIMEOUT_MS = 20_000L
        /** The whole join, every attempt included. The OS gives up on an attempt after about 10 s. */
        const val JOIN_TIMEOUT_MS = 20_000L
        const val ADDRESS_WAIT_MS = 5_000L
        /** How long the OS gets to answer a group query or removal; it answers within milliseconds. */
        const val OS_ANSWER_TIMEOUT_MS = 5_000L
        /** The glasses answer `request_version` within a few seconds of connecting. */
        /** The glasses answer `version_info` within seconds of connecting; Live 2 can take longer. */
        const val CAPABILITY_WAIT_MS = 30_000L
    }
}
