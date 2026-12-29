package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.utils.K900LengthCodec
import com.mentra.bluetoothsdk.utils.K900ProtocolUtils
import java.nio.charset.StandardCharsets
import org.json.JSONObject

/** Mentra Live's K900 wire: frames, codes and fields, with no state of the link. */
internal object K900Codec {
    /** Convert bytes to hex string for debugging */
    fun bytesToHex(bytes: ByteArray): String {
        val sb = StringBuilder()
        for (b in bytes) {
            sb.append(String.format("%02X ", b))
        }
        return sb.toString()
    }

    /**
     * Map K900 sr_tpevt gesture type codes to gesture names. These match the gesture_name values
     * sent by ASG Client in touch_event messages.
     */
    fun mapK900GestureType(type: Int): String? {
        when (type) {
            0 -> return "single_tap"
            1 -> return "double_tap"
            2 -> return "triple_tap"
            3 -> return "long_press"
            4 -> return "forward_swipe"
            5 -> return "backward_swipe"
            6 -> return "up_swipe"
            7 -> return "down_swipe"
            else -> return null
        }
    }

    /** Convert color string to LED index Matches iOS implementation */
    fun ledIndexForColor(color: String?): Int {
        if (color == null) return 0

        when (color.lowercase()) {
            "red" -> return 0
            "green" -> return 1
            "blue" -> return 2
            "orange" -> return 3
            "white" -> return 4
            else -> return 0
        }
    }

    /**
     * JSON wire_caps flags arrive as bools (`true`) or ints (`1`).
     * [JSONObject.optInt] returns 0 for a boolean, which used to hide
     * advertised capabilities.
     */
    fun jsonFlagOn(obj: JSONObject, key: String): Boolean {
        if (!obj.has(key) || obj.isNull(key)) return false
        return when (val value = obj.opt(key)) {
            is Boolean -> value
            is Number -> value.toInt() != 0
            is String -> value == "1" || value.equals("true", ignoreCase = true)
            else -> false
        }
    }

    /** Negotiated K900 STRING length endianness for outbound frames to the glasses. */
    fun lengthEndian(peerK900Le: Boolean): K900LengthCodec.Endian =
            if (peerK900Le) K900LengthCodec.Endian.LE else K900LengthCodec.Endian.BE

    /**
     * A K900 command's JSON, in the order the BES has always received it: `C`, then `V` when
     * given, then the body `B`, then `W` when the command wakes the MTK.
     */
    fun commandJson(c: String, body: String, v: Int? = null, wake: Boolean = false): String {
        val json = JSONObject()
        json.put("C", c)
        if (v != null) json.put("V", v)
        json.put("B", body)
        if (wake) json.put("W", 1)
        return json.toString()
    }

    /** [json] packed as a K900 STRING frame whose length is written with [endian]. */
    fun pack(json: String, endian: K900LengthCodec.Endian): ByteArray? =
            K900ProtocolUtils.packDataToK900(
                    json.toByteArray(StandardCharsets.UTF_8),
                    K900ProtocolUtils.CMD_TYPE_STRING,
                    endian,
            )

    /** A K900 command frame: [commandJson] packed with [pack]. */
    fun command(
            c: String,
            body: String,
            v: Int? = null,
            wake: Boolean = false,
            endian: K900LengthCodec.Endian,
    ): ByteArray? = pack(commandJson(c, body, v, wake), endian)
}
