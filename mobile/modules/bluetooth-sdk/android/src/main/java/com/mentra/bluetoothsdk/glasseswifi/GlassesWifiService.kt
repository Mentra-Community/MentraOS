package com.mentra.bluetoothsdk.glasseswifi

import com.mentra.bluetoothsdk.glasseswifi.GlassesWifiException.Stage
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.util.concurrent.CopyOnWriteArraySet
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.CompletableDeferred

/**
 * The glasses Wi-Fi service: the one owner of the phone-to-glasses Wi-Fi link.
 *
 * Photo fetches, gallery sync, hotspot OTA, Mentra Call, the managed relay, miniapps and the
 * glasses transport hold the link here and use the binding it gives them; none of them sends a
 * hotspot command or joins a network itself. The link is shared: the first holder brings it up
 * (Wi-Fi Direct when eligible, then the existing LAN for outgoing traffic, then the glasses'
 * hotspot), compatible holders get the same binding, and the last
 * release takes it down. A link that is up stays up for [RELEASE_LINGER_MS] after its last
 * release, and a hold meanwhile takes it as it is: a miniapp that restarts, or a fetch that
 * follows a photo, doesn't take the link down and wait for it to come back.
 *
 * The link's own state decides when it is lost: the phone leaves the network, the interface goes
 * down, the glasses stop answering on it, or they turn their AP off. Bluetooth dropping alone is no
 * loss: the BES restarting after its update drops Bluetooth while the link and its traffic go on.
 * When the link goes down, holders hear [GlassesWifiEvent.Lost]; the service asks for the link
 * again when the OS or the glasses report what it waited for (the glasses back and ready, the
 * phone's Wi-Fi on), with a retry every [RESTORE_RETRY_MS] as the fallback, and holders hear
 * [GlassesWifiEvent.Restored] with the new binding. Glasses that do not come back within [RESTORE_DEADLINE_MS] end it: holders hear
 * [GlassesWifiEvent.Ended] and still release.
 *
 * Its state lives on one dispatcher, [dispatcher]; every entry point moves there. The same logic
 * is in Swift (`GlassesWifiService.swift`), and both run `test-cases/glasses-wifi.json`.
 */
class GlassesWifiService(
    private val platform: GlassesWifiPlatform,
    private val dispatcher: CoroutineDispatcher,
    private val now: () -> Long = System::currentTimeMillis,
) {
    companion object {
        private const val TAG = "GlassesWifi"

        /** The code a bring-up fails with when only the hotspot is left and it would take the phone's internet. */
        const val HOTSPOT_LEAVES_NO_INTERNET = "HOTSPOT_LEAVES_NO_INTERNET"
        const val HOTSPOT_LEAVES_NO_INTERNET_MESSAGE =
            "Joining the glasses' hotspot would take this phone's only internet connection"

        /** How often an enable is re-sent while a join waits: the glasses stop an AP unused for 120 s. */
        const val JOIN_KEEPALIVE_MS = 30_000L

        /**
         * How many times a waiting join follows the glasses to a hotspot they restarted under another
         * name: Mentra Live 2 restarts an AP nobody joined with a new random name, despite the keep-alive.
         */
        const val HOTSPOT_RENAME_REJOINS = 5

        /** How long holders wait for glasses that restarted or left before the link ends. */
        const val RESTORE_DEADLINE_MS = 3 * 60_000L

        /** How long after the last release an enabled report is taken as a late enable to undo (OS-2133). */
        const val LATE_ENABLE_WINDOW_MS = 60_000L

        /**
         * How long a bring-up that took the phone's internet waits for the OS to bring it back. Joining
         * the glasses' hotspot takes a phone with one Wi-Fi radio off its own Wi-Fi network, and Android
         * takes a few seconds to bring mobile data up and validate it.
         */
        const val PHONE_INTERNET_SETTLE_MS = 30_000L

        /** How long a link that is up stays up after its last release, for a hold that follows at once. */
        const val RELEASE_LINGER_MS = 5_000L

        /** How long a restore that failed waits before asking again. */
        const val RESTORE_RETRY_MS = 5_000L

        private val SESSION_REFRESH_CODES = setOf("wifi_session_restarted", "wifi_session_changed")
        private val NO_ANSWER = Regex("timed out waiting for glasses response|glasses did not answer", RegexOption.IGNORE_CASE)
    }

    private class Holder(val options: GlassesWifiHoldOptions) {
        val listeners = CopyOnWriteArraySet<(GlassesWifiEvent) -> Unit>()

        /** Completed when the hold is given back before the link came up for it. */
        val cancelled = CompletableDeferred<Unit>()
    }

    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val holders = LinkedHashSet<Holder>()

    @Volatile private var binding: GlassesWifiBinding? = null
    private var bringingUp: Deferred<GlassesWifiBinding>? = null
    private var takingDown: Job? = null

    /** The teardown waiting out [RELEASE_LINGER_MS] after the last release, while it waits. */
    private var linger: Job? = null

    /** The radio of the link up or coming up. */
    private var linkType: GlassesWifiKind? = null
    private var lostAt: Long? = null

    /** Why the link ended, while it stays down; ready() throws it. */
    private var endedReason: String? = null
    private var releasedAt = Long.MIN_VALUE / 2
    private val commands = Mutex()
    private var watching = false
    private var restoreJob: Job? = null
    private var deadlineJob: Job? = null
    private val upListeners = CopyOnWriteArraySet<(GlassesWifiBinding?) -> Unit>()
    private val failureListeners = CopyOnWriteArraySet<(WifiDirectJoinFailure) -> Unit>()

    /** Only a hotspot release opens the late-enable window. */
    private var reclaiming = false

    /** The link as it is now, whoever holds it, or null when it is down. */
    val link: GlassesWifiBinding?
        get() = binding

    /**
     * Hear the link go up (with its binding) and down (null), whoever holds it: for the glasses
     * transport, which carries traffic while the link is up but never keeps it up. A restored link
     * is heard as down, then up with its new binding. Returns a remover.
     */
    fun addLinkListener(listener: (GlassesWifiBinding?) -> Unit): () -> Unit {
        upListeners += listener
        return { upListeners -= listener }
    }

    /**
     * Hear every Wi-Fi Direct join that fails while the link is held, once per failed join, before
     * the holders' hold fails with the same error. The Mentra engine files one incident report each.
     */
    fun addWifiDirectJoinFailureListener(listener: (WifiDirectJoinFailure) -> Unit): () -> Unit {
        failureListeners += listener
        return { failureListeners -= listener }
    }

    /** Stops the service's timers and work, for an SDK that shuts down. */
    fun close() {
        scope.cancel()
    }

    // Inputs from the platform.

    /** The glasses' Bluetooth connection changed. */
    fun onGlassesLink(link: GlassesWifiPlatform.GlassesLink) {
        scope.launch {
            if (!watching) return@launch
            if (!link.connected) {
                // A join still waiting cannot finish without the glasses: end it. A link that is up
                // stays: only its own state ends it.
                if (bringingUp != null) fireLeave()
            } else if (lostAt != null && link.ready) {
                scheduleRestore()
            }
        }
    }

    /**
     * The OS reported the phone's Wi-Fi on. A link lost while it was off is asked for again now; the
     * restore's retry only covers a report that never comes.
     */
    fun onPhoneWifiEnabled() {
        scope.launch { if (watching && lostAt != null) scheduleRestore() }
    }

    /** The phone left the glasses' network without being asked to, or the glasses stopped answering on it. */
    fun onNetworkLost(reason: String?) {
        scope.launch { if (watching) lose(reason ?: "the phone left the glasses network") }
    }

    /** The glasses reported their hotspot's state. */
    fun onHotspotReport(state: String) {
        scope.launch {
            if (watching && linkType == GlassesWifiKind.HOTSPOT && state != "enabled" && bringingUp == null) {
                lose("the glasses turned their hotspot off")
            }
            // A hotspot command can wait in the BLE queue past its caller and reach the glasses after
            // the release (OS-2133): turn off a hotspot that comes up with no holder soon after it. An
            // AP the glasses start on their own, long after any phone use, is left alone.
            if (reclaiming && state == "enabled" && !held() && now() - releasedAt < LATE_ENABLE_WINDOW_MS) {
                Log.w(TAG, "An enabled hotspot has no holder after a release; turning it off")
                launch {
                    try {
                        setHotspot(false)
                    } catch (error: Exception) {
                        if (error is CancellationException) throw error
                        Log.w(TAG, "Could not turn off the late hotspot", error)
                    }
                }
            }
        }
    }

    // Holding.

    private fun updateRequired() =
        GlassesWifiException(Stage.JOIN, "UPDATE_REQUIRED", "Update the glasses before using Wi-Fi")

    /** Hold the glasses Wi-Fi link, bringing it up if nobody holds it yet. Cancelling the call gives the hold back. */
    suspend fun hold(options: GlassesWifiHoldOptions): GlassesWifiHold =
        withContext(dispatcher) {
            val holder = Holder(options)
            // LAN authenticates requests to the glasses. It cannot carry a server on the phone.
            if (options.purpose == GlassesWifiPurpose.INCOMING_SERVER && binding?.kind == GlassesWifiKind.LAN) {
                if (holders.isNotEmpty()) {
                    throw GlassesWifiException(Stage.JOIN, "LAN_BUSY", "Finish the LAN transfer before starting a phone server")
                }
                startTakeDown()
            }
            // A compatible link waiting out its last release is still up.
            stopLinger()
            takingDown?.join()
            // A hotspot join already under way for another holder passed the internet check without
            // this one: check again for a holder that needs the phone's internet.
            if (options.needsPhoneInternet && binding == null && bringingUp != null && linkType == GlassesWifiKind.HOTSPOT) {
                refuseHotspotIfItCutsInternet()
            }
            holders += holder
            watching = true
            val current =
                try {
                    val link = binding ?: (bringingUp ?: bringUp(holder)).await()
                    if (updateOnly && options.consumer != "hotspot-ota") throw updateRequired()
                    link
                } catch (error: Throwable) {
                    // A cancelled hold settles at once, whatever the link is doing; giving it back
                    // stops the bring-up when nobody else wants the link.
                    // Not awaited: the teardown waits for the bring-up to settle, and the next hold waits
                    // for it. Started here, so the holder is gone before the bring-up looks again.
                    scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        try {
                            release(holder)
                        } catch (cause: Exception) {
                            if (cause is CancellationException) throw cause
                            Log.w(TAG, "Giving back a failed hold failed", cause)
                        }
                    }
                    holder.cancelled.complete(Unit)
                    throw error
                }
            Log.i(TAG, "${options.consumer} holds the link (${holders.size} holder(s))")
            Hold(holder, current)
        }

    /**
     * Hold the link only if it is up now (someone else brought it up): for a use that is just as well
     * served over Bluetooth, like a file fetch, and must not bring the link up itself. Null when it
     * is down, coming up or going down.
     */
    suspend fun holdIfUp(consumer: String): GlassesWifiHold? =
        withContext(dispatcher) {
            if ((holders.isEmpty() && linger == null) || binding == null || lostAt != null || bringingUp != null || takingDown != null) {
                null
            } else {
                hold(GlassesWifiHoldOptions(consumer))
            }
        }

    private inner class Hold(private val holder: Holder, private val first: GlassesWifiBinding) : GlassesWifiHold {
        private var released: Job? = null

        override val binding: GlassesWifiBinding
            get() = this@GlassesWifiService.binding ?: first

        override fun addListener(listener: (GlassesWifiEvent) -> Unit): () -> Unit {
            holder.listeners += listener
            return { holder.listeners -= listener }
        }

        override suspend fun ready(): GlassesWifiBinding =
            withContext(dispatcher) {
                this@GlassesWifiService.binding?.let { return@withContext it }
                endedReason?.let { throw IllegalStateException(it) }
                suspendCancellableCoroutine { continuation ->
                    var remove: () -> Unit = {}
                    remove =
                        addListener { event ->
                            when (event) {
                                is GlassesWifiEvent.Lost -> Unit
                                is GlassesWifiEvent.Restored -> {
                                    remove()
                                    continuation.resume(event.binding)
                                }
                                is GlassesWifiEvent.Ended -> {
                                    remove()
                                    continuation.resumeWithException(IllegalStateException(event.reason))
                                }
                            }
                        }
                    continuation.invokeOnCancellation { remove() }
                }
            }

        override suspend fun release() {
            val job =
                withContext(dispatcher) {
                    released ?: scope.launch(start = CoroutineStart.UNDISPATCHED) { release(holder) }.also { released = it }
                }
            job.join()
        }
    }

    // Bringing the link up.

    private fun purpose(): GlassesWifiPurpose =
        if (holders.any { it.options.purpose == GlassesWifiPurpose.INCOMING_SERVER }) {
            GlassesWifiPurpose.INCOMING_SERVER
        } else {
            GlassesWifiPurpose.OUTGOING_CLIENT
        }

    /** Whether this bring-up must not use the hotspot: every holder (and the first) asked for Wi-Fi Direct only. */
    private fun wifiDirectOnly(first: Holder?): Boolean {
        val all = if (first != null) holders + first else holders
        return all.isNotEmpty() && all.all { it.options.wifiDirectOnly }
    }

    /** Whether a holder there now needs the phone's own internet while it holds the link. */
    private fun needsPhoneInternet(): Boolean = holders.any { it.options.needsPhoneInternet }

    /** Refuses the hotspot when joining it would leave this phone with no internet. */
    private suspend fun refuseHotspotIfItCutsInternet() {
        if (!platform.hotspotLeavesNoInternet()) return
        Log.i(TAG, "the hotspot would leave this phone with no internet; not joining it")
        throw GlassesWifiException(Stage.JOIN, HOTSPOT_LEAVES_NO_INTERNET, HOTSPOT_LEAVES_NO_INTERNET_MESSAGE)
    }

    private var updateOnly = false

    private fun bringUp(first: Holder?): Deferred<GlassesWifiBinding> {
        val attempt =
            scope.async(start = CoroutineStart.UNDISPATCHED) {
                val report = { line: String -> first?.options?.report?.invoke(line) ?: Unit }
                // Checked here, once for every holder: a holder that never asked would get the hotspot for want of it.
                if (!platform.wifiPermissionGranted()) {
                    throw GlassesWifiException(
                        Stage.JOIN,
                        "WIFI_PERMISSION_DENIED",
                        "Nearby devices permission is required to join the glasses' Wi-Fi",
                    )
                }
                // With the phone's Wi-Fi off it can join neither network. Asking the glasses for their
                // hotspot anyway only takes them off their own Wi-Fi, for as long as a restore keeps asking.
                if (!platform.phoneWifiEnabled()) {
                    throw GlassesWifiException(
                        Stage.JOIN,
                        "SOFTAP_WIFI_DISABLED",
                        "Phone Wi-Fi is off; turn it on before joining the glasses' Wi-Fi",
                    )
                }
                val choice = platform.chooseLink()
                updateOnly = choice.updateOnly
                if (updateOnly && holders.none { it.options.consumer == "hotspot-ota" }) throw updateRequired()
                Log.i(TAG, "Link selection: ${choice.reason}")
                if (choice.kind == GlassesWifiKind.HOTSPOT && wifiDirectOnly(first)) {
                    Log.i(TAG, "glasses did not advertise P2P; staying on Bluetooth")
                    throw GlassesWifiException(
                        Stage.JOIN,
                        "WIFI_DIRECT_UNAVAILABLE",
                        "The glasses did not advertise Wi-Fi Direct; the hotspot was not asked for",
                    )
                }
                val hadInternet = platform.phoneHasInternet()
                val joined = connect(choice.kind, first, report)
                if (joined.kind != GlassesWifiKind.LAN) settlePhoneInternet(hadInternet, report)
                assertWanted()
                val wasLost = lostAt != null
                setBinding(joined)
                lostAt = null
                endedReason = null
                if (wasLost) notify(GlassesWifiEvent.Restored(joined))
                joined
            }
        bringingUp = attempt
        attempt.invokeOnCompletion { if (bringingUp === attempt) bringingUp = null }
        return attempt
    }

    private suspend fun connect(preferred: GlassesWifiKind, first: Holder?, report: (String) -> Unit): GlassesWifiBinding {
        if (preferred == GlassesWifiKind.WIFI_DIRECT) {
            linkType = GlassesWifiKind.WIFI_DIRECT
            try {
                return joinWifiDirect(report)
            } catch (error: GlassesWifiException) {
                if (error.code != "WIFI_DIRECT_UNAVAILABLE" || wifiDirectOnly(first)) throw error
                platform.leave()
            }
        }
        assertWanted()
        if (purpose() == GlassesWifiPurpose.OUTGOING_CLIENT) {
            linkType = GlassesWifiKind.LAN
            val lan =
                try {
                    platform.tryLan(GlassesWifiPurpose.OUTGOING_CLIENT)
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    throw GlassesWifiException.of(Stage.JOIN, error)
                }
            if (lan != null) {
                // An incoming holder may have arrived while the probe was in flight.
                if (purpose() == GlassesWifiPurpose.OUTGOING_CLIENT) return lan
                platform.leave()
            }
        }
        assertWanted()
        // Checked here, where every route reaches the hotspot (Wi-Fi Direct that turned out unavailable
        // included), for the holders there now: a call or a cloud stream can't go on without the phone's
        // internet, and on a phone with no mobile data, joining the hotspot takes it all, so refuse
        // rather than cut it.
        if (needsPhoneInternet()) refuseHotspotIfItCutsInternet()
        linkType = GlassesWifiKind.HOTSPOT
        return joinHotspot(first, report)
    }

    /**
     * Waits for the OS to report the phone's internet again when this bring-up took it: a phone with
     * one Wi-Fi radio leaves its own Wi-Fi network to join the glasses' hotspot, and until mobile data
     * is up, a holder's cloud requests fail. When it doesn't come back (no mobile data), the link is
     * still up and the hold completes: holders that need no internet go on.
     */
    private suspend fun settlePhoneInternet(hadInternet: Boolean, report: (String) -> Unit) {
        if (!hadInternet) return
        val startedAt = now()
        if (platform.phoneHasInternet()) return
        report("Waiting for this phone's own internet")
        val online = platform.awaitPhoneInternet(PHONE_INTERNET_SETTLE_MS)
        Log.i(TAG, "Phone internet ${if (online) "back" else "not back"} after ${now() - startedAt} ms")
        report(if (online) "This phone has its own internet" else "This phone has no internet beside the glasses' Wi-Fi")
    }

    private suspend fun joinHotspot(first: Holder?, report: (String) -> Unit): GlassesWifiBinding {
        val status =
            try {
                enableHotspot(report)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                throw GlassesWifiException.of(Stage.ENABLE, error)
            }
        assertWanted()
        beforeJoin(first, status.ssid.orEmpty())
        assertWanted()
        return try {
            joinWithRetry(status, first, report)
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            throw GlassesWifiException.of(Stage.JOIN, error)
        }
    }

    /** The join asks the glasses for their group over Bluetooth and joins it, with no prompt. */
    private suspend fun joinWifiDirect(report: (String) -> Unit): GlassesWifiBinding {
        assertWanted()
        fun fail(cause: Exception): GlassesWifiException {
            val error = GlassesWifiException.of(Stage.JOIN, cause)
            // A join given up because nobody wants the link any more is no failure.
            if (holders.isNotEmpty()) failed(error)
            return error
        }
        val joined =
            try {
                platform.joinWifiDirect(purpose())
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                throw fail(error)
            }
        val gateway = joined.gateway?.takeIf { it.isNotEmpty() } ?: throw fail(Exception("The glasses reported no group address"))
        report("Joined the glasses' Wi-Fi Direct group ${joined.ssid}")
        // A group has no password the consumers need: the phone joined it with the one the glasses sent.
        return GlassesWifiBinding(joined.ssid, "", gateway, joined.localAddress, null, GlassesWifiKind.WIFI_DIRECT)
    }

    /**
     * One hotspot command at a time, re-sent once when a restarting ASG dropped it. ASG answers a
     * same-state command with its current status, so a re-send never cycles the AP.
     */
    private suspend fun setHotspot(enabled: Boolean): GlassesWifiPlatform.Hotspot =
        commands.withLock {
            try {
                platform.setHotspot(enabled)
            } catch (error: CodedError) {
                if (error.code !in SESSION_REFRESH_CODES) throw error
                delay(500)
                platform.setHotspot(enabled)
            }
        }

    private suspend fun enableHotspot(report: (String) -> Unit): GlassesWifiPlatform.Hotspot {
        var status =
            try {
                setHotspot(true)
            } catch (error: Exception) {
                // An unanswered enable may still land: ask again rather than turn it off.
                if (error is CancellationException || !NO_ANSWER.containsMatchIn(error.message.orEmpty())) throw error
                report("Glasses did not answer; asking again")
                setHotspot(true)
            }
        if (!status.enabled) {
            // A start racing the previous stop reports disabled: turn it off and start again once.
            report("Glasses hotspot did not start; turning it off and trying again")
            try {
                setHotspot(false)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
            }
            delay(1_000)
            status = setHotspot(true)
        }
        if (!status.enabled || status.password.isNullOrEmpty()) {
            throw Exception("The glasses hotspot did not start (state=${status.state})")
        }
        report("Glasses report hotspot ${status.ssid} enabled")
        return status
    }

    private suspend fun joinWithRetry(
        status: GlassesWifiPlatform.Hotspot,
        first: Holder?,
        report: (String) -> Unit,
    ): GlassesWifiBinding =
        try {
            join(status, first)
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            // Leaving the phone's previous Wi-Fi can make Android's first join fail as Unavailable.
            // Cycle the AP and join again from an idle radio.
            if ("SOFTAP_UNAVAILABLE" !in "${codeOf(error)} ${error.message}") throw error
            if (holders.isEmpty()) throw error
            report("Phone couldn't join; cycling the glasses hotspot and trying again")
            setHotspot(false)
            val again = enableHotspot(report)
            join(again, first)
        }

    /**
     * The first holder's step before the join, such as gallery's one-time explanation. It belongs to
     * that holder: once it gives the hold back, the bring-up stops waiting for it and goes on for anyone else.
     */
    private suspend fun beforeJoin(first: Holder?, ssid: String) {
        val step = first?.options?.beforeJoin ?: return
        if (first.cancelled.isCompleted) return
        val running = scope.async { step(ssid) }
        try {
            select<Unit> {
                running.onAwait {}
                first.cancelled.onAwait {}
            }
        } catch (error: Exception) {
            if (error is CancellationException && !running.isCancelled) throw error
            if (!first.cancelled.isCompleted) throw error
        }
    }

    /** A bring-up nobody holds any more stops before it starts a join, which has no time limit. */
    private fun assertWanted() {
        if (holders.isEmpty()) throw GlassesWifiCancelled()
    }

    private class Moved {
        var to: GlassesWifiPlatform.Hotspot? = null
        var leaving: Job? = null
    }

    private suspend fun join(status: GlassesWifiPlatform.Hotspot, first: Holder?): GlassesWifiBinding {
        var current = status
        var rejoin = 0
        while (true) {
            assertWanted()
            // The glasses' hotspot under another name: the join waiting for the old one can never land.
            val moved = Moved()
            val joined = current
            // The join has no time limit, so a person can take their time with the phone's prompt. Keep
            // the AP up meanwhile: a repeated enable restarts the glasses' idle clock, and its answer
            // says whether the AP is still the one being joined.
            val keepAlive =
                scope.launch {
                    while (true) {
                        delay(JOIN_KEEPALIVE_MS)
                        scope.launch {
                            try {
                                val now = setHotspot(true)
                                if (!now.enabled) {
                                    fireLeave()
                                } else if (
                                    moved.to == null &&
                                    !now.ssid.isNullOrEmpty() &&
                                    !now.password.isNullOrEmpty() &&
                                    (now.ssid != joined.ssid || now.password != joined.password)
                                ) {
                                    Log.w(TAG, "The glasses hotspot is now ${now.ssid}, not ${joined.ssid}: joining it")
                                    moved.to = now
                                    moved.leaving = fireLeave()
                                }
                            } catch (error: Exception) {
                                if (error is CancellationException) throw error
                                Log.w(TAG, "Keeping the hotspot up during the join failed", error)
                            }
                        }
                    }
                }
            var phoneIpv4: String? = null
            try {
                phoneIpv4 =
                    platform.joinHotspot(
                        current.ssid.orEmpty(),
                        current.password.orEmpty(),
                        current.localIp,
                        current.frequency,
                        purpose(),
                    ) { answer -> first?.options?.onPermissionRequired?.invoke(answer) }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if (moved.to == null || rejoin >= HOTSPOT_RENAME_REJOINS) throw error
            } finally {
                keepAlive.cancel()
            }
            val renamed =
                moved.to
                    ?: return GlassesWifiBinding(
                        current.ssid.orEmpty(),
                        current.password.orEmpty(),
                        current.localIp.orEmpty(),
                        phoneIpv4,
                        current.frequency,
                        GlassesWifiKind.HOTSPOT,
                    )
            // Joined the old name just as it went, or the join was stopped: leave it and join the new one.
            moved.leaving?.join()
            if (rejoin >= HOTSPOT_RENAME_REJOINS) {
                throw Exception("The glasses hotspot kept changing its name (now ${renamed.ssid})")
            }
            current = renamed
            rejoin++
        }
    }

    // Giving the link back.

    private suspend fun release(holder: Holder) {
        if (!holders.remove(holder)) return
        Log.i(TAG, "${holder.options.consumer} released the link (${holders.size} left)")
        if (holders.isNotEmpty()) return
        // A link that is up waits a little before it goes down. One still coming up, lost or ended
        // goes down now: giving it back is what stops a bring-up nobody wants any more.
        if (binding != null && bringingUp == null && lostAt == null && endedReason == null) {
            linger =
                scope.launch {
                    delay(RELEASE_LINGER_MS)
                    linger = null
                    if (holders.isEmpty()) startTakeDown()
                }
            return
        }
        startTakeDown().join()
    }

    private fun startTakeDown(): Job {
        stopLinger()
        takingDown?.let { return it }
        val job = scope.launch(start = CoroutineStart.UNDISPATCHED) { takeDown() }
        if (!job.isCompleted) {
            takingDown = job
            job.invokeOnCompletion { if (takingDown === job) takingDown = null }
        }
        return job
    }

    private fun stopLinger() {
        linger?.cancel()
        linger = null
    }

    private suspend fun takeDown() {
        unwatch()
        bringingUp?.let { attempt ->
            fireLeave()
            attempt.join()
        }
        setBinding(null)
        lostAt = null
        endedReason = null
        try {
            platform.leave()
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            Log.w(TAG, "Leaving the glasses network failed", error)
        }
        // Leaving the Wi-Fi Direct group above also told the glasses to remove it, and a bring-up
        // that stopped before choosing a radio asked the glasses for nothing.
        val down = linkType
        linkType = null
        if (down != GlassesWifiKind.HOTSPOT) return
        reclaiming = true
        releasedAt = now()
        // Glasses away now get their AP turned off on return, by the late-hotspot watch, or by their idle stop.
        if (!platform.glassesLink().connected) return
        repeat(2) {
            val status =
                try {
                    setHotspot(false)
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    null
                }
            if (status?.state == "disabled") return
            // A just-replaced ASG can drop the first command while its command path settles.
            delay(500)
        }
        Log.w(TAG, "The glasses did not confirm their hotspot is off")
    }

    // Losing and restoring the link.

    private fun notify(event: GlassesWifiEvent) {
        for (holder in holders.toList()) {
            for (listener in holder.listeners) {
                try {
                    listener(event)
                } catch (error: Exception) {
                    Log.w(TAG, "${holder.options.consumer} failed handling ${event::class.simpleName}", error)
                }
            }
        }
    }

    private fun lose(reason: String) {
        // Lost while waiting out its last release: nobody is left to restore it for.
        if (linger != null && holders.isEmpty()) {
            Log.i(TAG, "The link went down after its last release: $reason")
            startTakeDown()
            return
        }
        if (binding == null || holders.isEmpty()) return
        Log.w(TAG, "The link went down: $reason")
        setBinding(null)
        val at = now()
        lostAt = at
        fireLeave()
        notify(GlassesWifiEvent.Lost(reason, at + RESTORE_DEADLINE_MS))
        scheduleRestore()
        // Glasses that never come back still end the link at the deadline.
        deadlineJob?.cancel()
        deadlineJob =
            scope.launch {
                delay(RESTORE_DEADLINE_MS + 1)
                deadlineJob = null
                restore()
            }
    }

    /** Ask for the link again once the glasses are ready, until it is back or the deadline passes. */
    private fun scheduleRestore(delayMs: Long = 0) {
        restoreJob?.cancel()
        restoreJob =
            scope.launch {
                delay(delayMs)
                restoreJob = null
                restore()
            }
    }

    private suspend fun restore() {
        val since = lostAt
        if (binding != null || bringingUp != null || holders.isEmpty() || since == null) return
        if (now() - since > RESTORE_DEADLINE_MS) {
            lostAt = null
            val reason = "the glasses did not bring the link back"
            endedReason = reason
            notify(GlassesWifiEvent.Ended(reason))
            return
        }
        if (!platform.glassesLink().ready) return // the connection watch calls again
        try {
            bringUp(null).await()
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            Log.w(TAG, "Bringing the link back failed; trying again", error)
            scheduleRestore(RESTORE_RETRY_MS)
        }
    }

    private fun unwatch() {
        watching = false
        restoreJob?.cancel()
        restoreJob = null
        deadlineJob?.cancel()
        deadlineJob = null
    }

    /** Whether anyone holds the link now. */
    private fun held(): Boolean = holders.isNotEmpty() || takingDown != null || linger != null

    /** The link's binding; whoever listens hears it go up and down. */
    private fun setBinding(next: GlassesWifiBinding?) {
        val changed = (binding == null) != (next == null)
        binding = next
        if (!changed) return
        for (listener in upListeners) {
            try {
                listener(next)
            } catch (error: Exception) {
                Log.w(TAG, "A link listener failed", error)
            }
        }
    }

    private fun failed(error: GlassesWifiException) {
        val failure = WifiDirectJoinFailure(error, holders.map { it.options.consumer })
        for (listener in failureListeners) {
            try {
                listener(failure)
            } catch (cause: Exception) {
                Log.w(TAG, "A join failure listener failed", cause)
            }
        }
    }

    /** Leave the glasses' network now, without waiting for it. */
    private fun fireLeave(): Job =
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                platform.leave()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                Log.w(TAG, "Leaving the glasses network failed", error)
            }
        }

    private fun codeOf(error: Throwable): String? = (error as? CodedError)?.code ?: (error as? GlassesWifiException)?.code
}
