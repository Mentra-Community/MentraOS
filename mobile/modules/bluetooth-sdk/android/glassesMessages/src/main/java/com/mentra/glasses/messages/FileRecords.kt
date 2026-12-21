package com.mentra.glasses.messages

import org.json.JSONException
import org.json.JSONObject

/**
 * A file on a link, the same on every link and in both directions: a header record, then data
 * records until `size` bytes went. The header is the JSON `{id, name, size, sha256 (hex)}`. A
 * record is `[type u8][payload length u32 LE][payload]`, so a file that stopped midway never
 * swallows the next one's header.
 *
 * A link that can lose a packet whole (Mentra Live 2's file channel) carries one record per packet,
 * so what follows still reads: the file then misses bytes and fails its size or sha256.
 */
object FileRecords {
    const val HEADER: Byte = 1
    const val DATA: Byte = 2
    /** The bytes a record adds to its payload. */
    const val OVERHEAD = 5
    const val MAX_PAYLOAD = 64 * 1024

    fun header(id: String, name: String, size: Long, sha256: String): ByteArray {
        val json = JSONObject().put("id", id).put("name", name).put("size", size).put("sha256", sha256)
        val payload = json.toString().toByteArray(Charsets.UTF_8)
        return record(HEADER, payload, payload.size)
    }

    fun data(bytes: ByteArray, length: Int): ByteArray = record(DATA, bytes, length)

    private fun record(type: Byte, payload: ByteArray, length: Int): ByteArray {
        val record = ByteArray(OVERHEAD + length)
        record[0] = type
        for (i in 0 until 4) record[1 + i] = (length ushr (8 * i)).toByte()
        payload.copyInto(record, OVERHEAD, 0, length)
        return record
    }

    /** Reads one link's records, wherever the link split them. Not thread safe. */
    class Reader(
        private val onHeader: (JSONObject) -> Unit,
        private val onData: (bytes: ByteArray, offset: Int, length: Int) -> Unit,
        /** Bytes that aren't a record: the rest of that delivery is dropped. */
        private val onUnreadable: (String) -> Unit,
    ) {
        private var held = ByteArray(0)

        fun add(bytes: ByteArray) {
            val all = if (held.isEmpty()) bytes else held + bytes
            held = ByteArray(0)
            var at = 0
            while (all.size - at >= OVERHEAD) {
                val type = all[at]
                var length = 0
                for (i in 0 until 4) length = length or ((all[at + 1 + i].toInt() and 0xff) shl (8 * i))
                if ((type != HEADER && type != DATA) || length !in 0..MAX_PAYLOAD) {
                    return onUnreadable("a record of type $type and $length bytes")
                }
                val payload = at + OVERHEAD
                if (all.size - payload < length) break
                if (type == DATA) {
                    onData(all, payload, length)
                } else {
                    val header =
                        try {
                            JSONObject(String(all, payload, length, Charsets.UTF_8))
                        } catch (e: JSONException) {
                            return onUnreadable("a header that isn't JSON")
                        }
                    onHeader(header)
                }
                at = payload + length
            }
            if (at < all.size) held = all.copyOfRange(at, all.size)
        }
    }
}
