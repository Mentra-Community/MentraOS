package com.mentra.bluetoothsdk.sgcs

import org.json.JSONObject

/**
 * Whether a message to Mentra Live wakes its MTK (the BES pulses its power key, and the service app
 * holds it awake 15 s, AsgConstants.PHONE_WAKE_COMMAND_WINDOW_MS). The glasses can drop a frame sent
 * without it, so a message the service app must act on or answer wakes them. Periodic traffic never
 * does, since the next one covers a lost one and waking for each would keep the MTK from sleeping,
 * and neither does a command the BES handles alone. The transport applies this to every message.
 */
internal object GlassesWakeRule {
    /** Sent on a timer, or in answer to the glasses: the next one covers a lost one. */
    private val PERIODIC = setOf("ping", "service_heartbeat", "msg_ack")

    /** Handled by the BES without the MTK: its pairing handshake. K900 "C" commands are the BES's too. */
    private val BES_ONLY = setOf("phone_hello", "pair_select")

    fun wakes(json: JSONObject): Boolean {
        val type = json.optString("type", "")
        if (type.isEmpty()) return !json.has("C")
        return type !in PERIODIC && type !in BES_ONLY
    }
}
