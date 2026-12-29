package com.mentra.bluetoothsdk.hotspot

import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import org.json.JSONObject

/**
 * The Bluetooth half of the glasses' Wi-Fi Direct link: what the connected glasses advertise, the
 * `wifi_direct_start` / `wifi_direct_stop` pair, and the `wifi_direct_status` answers. Only the
 * glasses Wi-Fi service's join in [ScopedSoftApNetwork] uses it; nothing else talks to the radio.
 */
object GlassesWifiDirect {
    private val lock = Object()
    private var known: Int? = 0

    // Live 1 retains its event protocol. Older Live 2 builds can only bootstrap an update.
    enum class Protocol { LIVE_1, REQUESTS, UPDATE_ONLY }
    @Volatile internal var protocol = Protocol.LIVE_1
    @Volatile internal var lan = false

    internal fun discovering() = synchronized(lock) {
        lan = false
        version = null
    }

    internal fun live1(direct: Int, lanVersion: Int) = synchronized(lock) {
        protocol = Protocol.LIVE_1
        lan = lanVersion == 1
        version = direct
    }

    internal fun live2(lanVersion: Int) = synchronized(lock) {
        lan = lanVersion == 1
        protocol = if (lan) Protocol.REQUESTS else Protocol.UPDATE_ONLY
        version = 1 // Direct is built into every Live 2, including pre-LAN releases.
    }

    /** Direct support for this session. Null until discovery completes, zero when unavailable. */
    var version: Int?
        get() = synchronized(lock) { known }
        set(value) = synchronized(lock) {
            known = value
            lock.notifyAll()
        }

    /** [version] once the glasses have answered, waiting up to [timeoutMs]; null if they haven't by then. */
    fun awaitVersion(timeoutMs: Long): Int? = synchronized(lock) {
        val deadline = System.nanoTime() / 1_000_000 + timeoutMs
        while (known == null) {
            val left = deadline - System.nanoTime() / 1_000_000
            if (left <= 0) break
            lock.wait(left)
        }
        known
    }

    /** Sends a command to the connected glasses; false when none are connected. */
    @Volatile internal var sender: ((JSONObject) -> Boolean)? = null

    @Volatile private var listener: ((JSONObject) -> Unit)? = null

    fun start(frequencyMhz: Int): Boolean =
        sender?.invoke(
            JSONObject().put("type", "wifi_direct_start").apply { if (frequencyMhz > 0) put("frequency", frequencyMhz) },
        ) == true

    fun stop() {
        if (protocol == Protocol.REQUESTS) {
            GlassesTransport.shared.messages.request(Nodes.ASG, MessageType.WIFI_DIRECT_STOP, JSONObject()) {}
        } else sender?.invoke(JSONObject().put("type", "wifi_direct_stop"))
    }

    internal fun onStatus(listener: ((JSONObject) -> Unit)?) {
        this.listener = listener
    }

    /** A `wifi_direct_status` from the glasses. */
    fun onGlassesStatus(json: JSONObject) {
        listener?.invoke(json)
    }

    /**
     * The glasses left Bluetooth: what they advertise is unknown until they are back. A group that
     * is up stays: only its own state ends it (the phone leaves it, or the glasses stop answering
     * on it). A join waiting for the glasses' answer is ended by the glasses Wi-Fi service.
     */
    fun onGlassesDisconnected() {
        lan = false
        version = 0
    }
}
