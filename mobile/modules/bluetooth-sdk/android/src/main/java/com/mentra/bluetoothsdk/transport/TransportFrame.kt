package com.mentra.bluetoothsdk.transport

import org.json.JSONException
import org.json.JSONObject

/**
 * The glasses transport's wire format, the same on every link and on both ends: one JSON object per
 * frame, which a link carries whole. A message is `{type:"transport", v, endpoint, session, seq,
 * message}`; its acknowledgement `{type:"transport_ack", v, endpoint, session, seq}`.
 *
 * Version 1. It changes only with a new version both sides announce in `version_info`.
 */
internal data class TransportFrame(
    val ack: Boolean,
    val endpoint: String,
    val session: String,
    val seq: Long,
    /** The message itself; null for an acknowledgement. */
    val message: JSONObject?,
) {
    fun encode(): String =
        JSONObject()
            .put("type", if (ack) ACK_TYPE else MESSAGE_TYPE)
            .put("v", VERSION)
            .put("endpoint", endpoint)
            .put("session", session)
            .put("seq", seq)
            .apply { if (!ack) put("message", message) }
            .toString()

    fun ackFrame(): TransportFrame = TransportFrame(true, endpoint, session, seq, null)

    companion object {
        const val VERSION = 1
        const val MESSAGE_TYPE = "transport"
        const val ACK_TYPE = "transport_ack"

        fun message(endpoint: String, session: String, seq: Long, message: JSONObject) =
            TransportFrame(false, endpoint, session, seq, message)

        /** Whether [type] is one of the transport's own frames. */
        fun isFrameType(type: String?): Boolean = type == MESSAGE_TYPE || type == ACK_TYPE

        /** The frame in [text], or null when it isn't one this version reads. */
        fun decode(text: String): TransportFrame? =
            try {
                decode(JSONObject(text))
            } catch (_: JSONException) {
                null
            }

        fun decode(json: JSONObject): TransportFrame? {
            // A later version only adds fields, which this one ignores: it reads any v from 1 up.
            if (json.optInt("v", -1) < VERSION) return null
            val session = json.opt("session") as? String ?: return null
            val endpoint = json.opt("endpoint") as? String ?: return null
            if (endpoint !in GlassesTransport.ENDPOINTS) return null
            val seq = (json.opt("seq") as? Number)?.toLong() ?: return null
            if (seq < 1) return null
            return when (json.optString("type")) {
                ACK_TYPE -> TransportFrame(true, endpoint, session, seq, null)
                MESSAGE_TYPE -> {
                    val message = json.optJSONObject("message") ?: return null
                    if (message.opt("type") !is String) return null
                    TransportFrame(false, endpoint, session, seq, message)
                }
                else -> null
            }
        }
    }
}

/**
 * Repeats of a peer's messages: one retried on the other link after its first try landed arrives
 * twice. Remembers the last [window] sequence numbers of the peer's current session.
 */
internal class RepeatFilter(private val window: Int = 512) {
    private var session: String? = null
    private val seen = HashSet<Long>()
    private val order = ArrayDeque<Long>()

    /** True the first time [seq] of [session] arrives. A new session forgets the last one. */
    fun firstTime(session: String, seq: Long): Boolean {
        if (session != this.session) {
            this.session = session
            seen.clear()
            order.clear()
        }
        if (!seen.add(seq)) return false
        order.addLast(seq)
        if (order.size > window) seen.remove(order.removeFirst())
        return true
    }
}
