package com.mentra.glasses.messages

import org.json.JSONException
import org.json.JSONObject

/**
 * One message between the phone, the BES and the ASG client
 * (design_docs/platform/connectivity/glasses-messages): the same JSON object on every link and
 * hop, at most [MAX_BYTES] encoded. Anything bigger is a file.
 */
data class Envelope(
    /** The destination node: [Nodes.PHONE], [Nodes.ASG] or [Nodes.BES]. */
    val to: String,
    val from: String,
    /** The sender's session: random, new each time its process starts. */
    val ses: Long,
    /** One of [Kind]; a kind this version doesn't know still decodes, and is dropped. */
    val kind: String,
    /** The sender's message number in [ses], from 1; null on an acknowledgement. */
    val seq: Long? = null,
    /** What a request or an event is. */
    val type: String? = null,
    /** The requester's request id, copied into every answer. */
    val id: Long? = null,
    /** The session of the message answered or acknowledged. */
    val rses: Long? = null,
    /** The sequence number acknowledged. */
    val ack: Long? = null,
    /** 0 control, 1 interactive, 2 bulk: the order queues serve in. */
    val pri: Int = 1,
    /** A queued message with the same destination and key is replaced by a newer one. */
    val key: String? = null,
    /** Milliseconds after queuing past which a still-queued message is dropped. */
    val ttl: Long? = null,
    val body: JSONObject? = null,
) {
    object Kind {
        const val REQUEST = "req"
        const val PROGRESS = "prog"
        const val OK = "ok"
        const val ERROR = "err"
        const val EVENT = "evt"
        const val ACK = "ack"
        val KNOWN = setOf(REQUEST, PROGRESS, OK, ERROR, EVENT, ACK)
    }

    /** The acknowledgement of this message, from its destination in session [nodeSes]. */
    fun ackFrom(nodeSes: Long): Envelope = Envelope(to = from, from = to, ses = nodeSes, kind = Kind.ACK, rses = ses, ack = seq, pri = 0)

    fun encode(): String {
        val json = JSONObject().put("to", to).put("from", from).put("ses", ses).put("kind", kind)
        seq?.let { json.put("seq", it) }
        id?.let { json.put("id", it) }
        rses?.let { json.put("rses", it) }
        ack?.let { json.put("ack", it) }
        json.put("pri", pri)
        key?.let { json.put("key", it) }
        ttl?.let { json.put("ttl", it) }
        type?.let { json.put("type", it) }
        body?.let { json.put("body", it) }
        return json.toString()
    }

    /** Why a text isn't an envelope: the names the shared vectors use. */
    class Invalid(reason: String) : Exception(reason)

    companion object {
        /** The message channel's largest message. */
        const val MAX_BYTES = 2032

        /** The envelope in [text], or null when it isn't one. */
        fun decode(text: String): Envelope? =
            try {
                parse(text)
            } catch (_: Invalid) {
                null
            }

        /** The envelope in [text]; throws [Invalid] naming why it isn't one. */
        fun parse(text: String): Envelope {
            val json =
                try {
                    JSONObject(text)
                } catch (_: JSONException) {
                    throw Invalid("not an object")
                }
            return parse(json)
        }

        fun parse(json: JSONObject): Envelope {
            val to = node(json, "to")
            val from = node(json, "from")
            val ses = number(json, "ses") ?: throw Invalid("missing ses")
            val kind = json.opt("kind") as? String ?: throw Invalid("missing kind")
            val seq = number(json, "seq")
            val id = number(json, "id")
            val rses = number(json, "rses")
            val ack = number(json, "ack")
            val type = json.opt("type") as? String
            when (kind) {
                Kind.ACK -> {
                    if (rses == null) throw Invalid("missing rses")
                    if (ack == null || ack < 1) throw Invalid("missing ack")
                }
                Kind.REQUEST, Kind.EVENT, Kind.PROGRESS, Kind.OK, Kind.ERROR -> {
                    if (seq == null || seq < 1) throw Invalid("missing seq")
                    if (kind != Kind.EVENT && id == null) throw Invalid("missing id")
                    if ((kind == Kind.REQUEST || kind == Kind.EVENT) && type == null) throw Invalid("missing type")
                    if (kind != Kind.REQUEST && kind != Kind.EVENT && rses == null) throw Invalid("missing rses")
                }
            }
            // Always on the wire: a message without it is refused, as every node does.
            val pri = (json.opt("pri") as? Number)?.toInt()?.takeIf { it in 0..2 } ?: throw Invalid("bad pri")
            return Envelope(
                to = to,
                from = from,
                ses = ses,
                kind = kind,
                seq = seq,
                type = type,
                id = id,
                rses = rses,
                ack = ack,
                pri = pri,
                key = json.opt("key") as? String,
                ttl = number(json, "ttl"),
                body = json.optJSONObject("body"),
            )
        }

        private fun node(json: JSONObject, field: String): String {
            if (!json.has(field)) throw Invalid("missing $field")
            val name = json.opt(field) as? String
            if (name !in Nodes.ALL) throw Invalid("bad $field")
            return name!!
        }

        private fun number(json: JSONObject, field: String): Long? = (json.opt(field) as? Number)?.toLong()
    }
}

/** The nodes of the glasses messages. */
object Nodes {
    const val PHONE = "phone"
    const val ASG = "asg"
    const val BES = "bes"
    val ALL = setOf(PHONE, ASG, BES)
}

/** Each type's default priority, by the node that sends it (generated from the vectors' `priorities`). */
object Priorities {
    val TABLE: Map<String, Map<String, Int>> = MessagePriorities.BY_NODE

    /** [type]'s priority when [node] sends it: 1 (interactive) for a type the table doesn't list. */
    fun of(node: String, type: String?): Int = TABLE[node]?.get(type) ?: 1
}
