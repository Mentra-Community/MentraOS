package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.utils.K900LengthCodec
import com.mentra.bluetoothsdk.utils.K900ProtocolUtils
import java.nio.charset.StandardCharsets
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class K900CodecTest {
    private val endians = listOf(K900LengthCodec.Endian.BE, K900LengthCodec.Endian.LE)

    /** The frame each call site built inline before [K900Codec.command] existed. */
    private fun inlineFrame(
            c: String,
            body: String,
            v: Int?,
            wake: Boolean,
            endian: K900LengthCodec.Endian,
    ): ByteArray {
        val cmdObject = JSONObject()
        cmdObject.put("C", c)
        if (v != null) cmdObject.put("V", v)
        cmdObject.put("B", body)
        if (wake) cmdObject.put("W", 1)
        return K900ProtocolUtils.packDataToK900(
                cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                K900ProtocolUtils.CMD_TYPE_STRING,
                endian,
        )
    }

    @Test
    fun commandBytesMatchEveryInlineShape() {
        val shapes =
                listOf(
                        Triple("cs_hrt", "", null),
                        Triple("enable_custom_audio_tx", "{\"enable\":true}", null),
                        Triple("cs_file_payload", "{\"max\":800}", null),
                        Triple("cs_batv", "", 1),
                        Triple("cs_getvol", "", 1),
                        Triple("cs_vol", "{\"vol\":7}", 1),
                        Triple("cs_tpdef", "{\"gesture\":\"double_tap\",\"enabled\":true}", 1),
                        Triple("cs_mictun", "{\"gain\":3}", 1),
                        Triple("cs_swit", "{\"type\":8,\"switch\":1}", 1),
                )
        for (endian in endians) {
            for ((c, body, v) in shapes) {
                assertArrayEquals(
                        "$c $endian",
                        inlineFrame(c, body, v, false, endian),
                        K900Codec.command(c, body, v = v, endian = endian),
                )
            }
            assertArrayEquals(
                    inlineFrame("cs_swit", "{\"type\":11,\"switch\":0}", 1, true, endian),
                    K900Codec.command("cs_swit", "{\"type\":11,\"switch\":0}", v = 1, wake = true, endian = endian),
            )
        }
    }

    @Test
    fun commandIsAStringFrameAroundTheJson() {
        val json = K900Codec.commandJson("cs_hrt", "")
        val payload = json.toByteArray(StandardCharsets.UTF_8)
        val be = K900Codec.command("cs_hrt", "", endian = K900LengthCodec.Endian.BE)!!
        val le = K900Codec.command("cs_hrt", "", endian = K900LengthCodec.Endian.LE)!!
        for (frame in listOf(be, le)) {
            assertEquals(payload.size + 7, frame.size)
            assertEquals('#'.code.toByte(), frame[0])
            assertEquals('#'.code.toByte(), frame[1])
            assertEquals(K900ProtocolUtils.CMD_TYPE_STRING, frame[2])
            assertArrayEquals(payload, frame.copyOfRange(5, 5 + payload.size))
            assertEquals('$'.code.toByte(), frame[frame.size - 2])
            assertEquals('$'.code.toByte(), frame[frame.size - 1])
        }
        assertEquals(payload.size, K900LengthCodec.readLength(be, 3, K900LengthCodec.Endian.BE))
        assertEquals(payload.size, K900LengthCodec.readLength(le, 3, K900LengthCodec.Endian.LE))
    }

    @Test
    fun commandJsonCarriesOnlyTheFieldsAskedFor() {
        val plain = JSONObject(K900Codec.commandJson("cs_hrt", ""))
        assertEquals("cs_hrt", plain.getString("C"))
        assertEquals("", plain.getString("B"))
        assertFalse(plain.has("V"))
        assertFalse(plain.has("W"))

        val full = JSONObject(K900Codec.commandJson("cs_swit", "{\"switch\":1}", v = 1, wake = true))
        assertEquals(1, full.getInt("V"))
        assertEquals(1, full.getInt("W"))
        assertEquals("{\"switch\":1}", full.getString("B"))
    }

    @Test
    fun lengthEndianFollowsTheNegotiatedFlag() {
        assertEquals(K900LengthCodec.Endian.LE, K900Codec.lengthEndian(true))
        assertEquals(K900LengthCodec.Endian.BE, K900Codec.lengthEndian(false))
    }

    @Test
    fun bytesToHexSpacesEachByte() {
        assertEquals("00 7F FF ", K900Codec.bytesToHex(byteArrayOf(0, 0x7F, -1)))
        assertEquals("", K900Codec.bytesToHex(byteArrayOf()))
    }

    @Test
    fun gestureCodesMapToTouchEventNames() {
        val names =
                listOf(
                        "single_tap",
                        "double_tap",
                        "triple_tap",
                        "long_press",
                        "forward_swipe",
                        "backward_swipe",
                        "up_swipe",
                        "down_swipe",
                )
        names.forEachIndexed { code, name -> assertEquals(name, K900Codec.mapK900GestureType(code)) }
        assertNull(K900Codec.mapK900GestureType(8))
        assertNull(K900Codec.mapK900GestureType(-1))
    }

    @Test
    fun ledColorsMapToIndexesAndUnknownIsRed() {
        assertEquals(0, K900Codec.ledIndexForColor("red"))
        assertEquals(1, K900Codec.ledIndexForColor("Green"))
        assertEquals(2, K900Codec.ledIndexForColor("BLUE"))
        assertEquals(3, K900Codec.ledIndexForColor("orange"))
        assertEquals(4, K900Codec.ledIndexForColor("white"))
        assertEquals(0, K900Codec.ledIndexForColor("purple"))
        assertEquals(0, K900Codec.ledIndexForColor(null))
    }

    @Test
    fun jsonFlagsReadBooleansNumbersAndStrings() {
        val json =
                JSONObject()
                        .put("bool", true)
                        .put("boolOff", false)
                        .put("one", 1)
                        .put("zero", 0)
                        .put("text", "true")
                        .put("textOne", "1")
                        .put("textOther", "yes")
                        .put("nil", JSONObject.NULL)
        assertTrue(K900Codec.jsonFlagOn(json, "bool"))
        assertFalse(K900Codec.jsonFlagOn(json, "boolOff"))
        assertTrue(K900Codec.jsonFlagOn(json, "one"))
        assertFalse(K900Codec.jsonFlagOn(json, "zero"))
        assertTrue(K900Codec.jsonFlagOn(json, "text"))
        assertTrue(K900Codec.jsonFlagOn(json, "textOne"))
        assertFalse(K900Codec.jsonFlagOn(json, "textOther"))
        assertFalse(K900Codec.jsonFlagOn(json, "nil"))
        assertFalse(K900Codec.jsonFlagOn(json, "missing"))
    }
}
