package com.mentra.bluetoothsdk.besbleota

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.CRC32

/**
 * Codec for the BES OTA TLV protocol (mentra_live_2/bes services/ota/bes_ota), as spoken over
 * the BES OTA GATT characteristic. Frames are `[command][little-endian length][payload]`.
 */
internal object BesBleOtaProtocol {
    const val HEADER_SIZE = 5
    const val SEGMENT_SIZE = 16 * 1024
    const val MAX_FRAME_SIZE = 509
    private const val MAGIC = 0x4B393030

    fun crc(data: ByteArray, offset: Int = 0, size: Int = data.size): Int =
        CRC32().apply { update(data, offset, size) }.value.toInt()

    fun ints(vararg values: Int): ByteArray = ByteBuffer.allocate(values.size * 4)
        .order(ByteOrder.LITTLE_ENDIAN).apply { values.forEach { putInt(it) } }.array()

    fun leInt(bytes: ByteArray, offset: Int = 0): Int =
        ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).getInt(offset)

    fun frame(command: Int, payload: ByteArray): ByteArray {
        require(payload.size <= MAX_FRAME_SIZE - HEADER_SIZE)
        return byteArrayOf(command.toByte()) + ints(payload.size) + payload
    }

    fun magic() = ints(MAGIC)
    fun segment(image: ByteArray, offset: Int, size: Int) = ints(MAGIC, crc(image, offset, size))
    fun start(image: ByteArray) = ints(MAGIC, image.size, crc(image))

    /** A zero resume token asks for a fresh transfer of this image. */
    fun freshTransfer(): ByteArray {
        val tokenAndSize = ByteArray(32) + ints(SEGMENT_SIZE)
        return magic() + tokenAndSize + ints(crc(tokenAndSize))
    }

    fun confirmFresh(response: ByteArray) {
        check(response.size == 40 && leInt(response, 36) == crc(response, 0, 36)) { "Resume reply CRC does not match" }
        check(leInt(response) == 0) { "BES did not agree to start from zero; transfer stopped" }
    }

    /** No user-data erase, no name or address change, no custom flash destination. */
    fun config(): ByteArray {
        val payload = ByteArray(88)
        ByteBuffer.wrap(payload).order(ByteOrder.LITTLE_ENDIAN).putInt(88)
        return payload + ints(crc(payload))
    }
}

internal interface BesBleOtaLink {
    val maxWriteSize: Int
    fun exchange(command: Int, expected: Int, payload: ByteArray, step: String): ByteArray
    fun writeData(payload: ByteArray)
}

/** Sends an already validated image. Apply is separate and follows the BES's whole-image check. */
internal class BesBleOtaSession(private val link: BesBleOtaLink) {
    fun transfer(image: ByteArray, progress: (sent: Int, total: Int) -> Unit) {
        val protocol = link.exchange(0x99, 0x9a, byteArrayOf(0, 0, 0, 1), "protocol query")
        check(protocol.contentEquals(byteArrayOf(0, 0, 0, 1))) { "BES OTA protocol version does not match" }
        confirm(0x97, 0x98, byteArrayOf(1), "select firmware upgrade")
        // Older firmware lifts NOR flash protection while it handles 0x8e. Its reply carries a
        // version that is deliberately not inspected.
        link.exchange(0x8e, 0x8f, BesBleOtaProtocol.magic(), "prepare flash")
        confirm(0x90, 0x91, byteArrayOf(), "select this side")
        BesBleOtaProtocol.confirmFresh(link.exchange(0x8c, 0x8d, BesBleOtaProtocol.freshTransfer(), "resume point"))
        val start = link.exchange(0x80, 0x81, BesBleOtaProtocol.start(image), "start")
        check(start.size == 10 && start.copyOfRange(0, 4).contentEquals(BesBleOtaProtocol.magic())) {
            "Start reply has an unexpected format"
        }
        val besPacketSize = (start[8].toInt() and 255) or ((start[9].toInt() and 255) shl 8)
        val payloadSize = minOf(240, link.maxWriteSize - BesBleOtaProtocol.HEADER_SIZE, besPacketSize)
        check(payloadSize >= 16) { "BES OTA packet limit is invalid: $besPacketSize" }
        confirm(0x86, 0x87, BesBleOtaProtocol.config(), "configuration")
        var sent = 0
        while (sent < image.size) {
            val segmentStart = sent
            val end = minOf(sent + BesBleOtaProtocol.SEGMENT_SIZE, image.size)
            while (sent < end) {
                val next = minOf(sent + payloadSize, end)
                link.writeData(image.copyOfRange(sent, next))
                sent = next
            }
            confirm(0x82, 0x83, BesBleOtaProtocol.segment(image, segmentStart, sent - segmentStart), "segment CRC at $sent")
            progress(sent, image.size)
        }
        confirm(0x88, 0x84, byteArrayOf(), "whole-image check")
    }

    fun apply() = confirm(0x92, 0x93, BesBleOtaProtocol.magic(), "apply")

    private fun confirm(command: Int, expected: Int, data: ByteArray, step: String) {
        val response = link.exchange(command, expected, data, step)
        check(response.contentEquals(byteArrayOf(1))) {
            "BES rejected $step (${response.firstOrNull()?.toUByte() ?: "empty reply"})"
        }
    }
}
