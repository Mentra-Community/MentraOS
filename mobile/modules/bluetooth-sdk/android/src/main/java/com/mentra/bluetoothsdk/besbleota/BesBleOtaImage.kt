package com.mentra.bluetoothsdk.besbleota

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Checks a Mentra Live 2 (Vela, BES2700) `update_ota.bin` before any byte goes to the glasses.
 *
 * The container is `0xFFFFFFFF`, then chunks of `[big-endian length][LZMA-alone stream]`, each
 * expanding to 128 KiB (the last one to less), then `CRC32_OF_IMAGE=0x%08X\n` over everything
 * before the hex. The phone checks the framing, every chunk's LZMA header and the trailing CRC.
 * It does not decompress (the SDK carries no LZMA decoder); the BES checks every 16 KiB segment's
 * CRC and the whole image before it applies anything.
 */
internal object BesBleOtaImage {
    // 8 MiB Vela flash: the app starts at 0x20000 and the OTA staging area at 0x400000.
    const val MAX_IMAGE_SIZE = 0x400000 - 0x20000
    private const val CHUNK_SIZE = 128 * 1024L
    private const val LZMA_HEADER_SIZE = 13
    private val crcMarker = "CRC32_OF_IMAGE=0x".encodeToByteArray()

    fun read(file: File): ByteArray {
        check(file.isFile) { "BES OTA file not found: ${file.absolutePath}" }
        check(file.length() < MAX_IMAGE_SIZE) { "BES OTA file is larger than the firmware partition" }
        return file.readBytes().also(::validate)
    }

    fun validate(data: ByteArray) {
        val hexOffset = data.size - 9
        val markerOffset = hexOffset - crcMarker.size
        check(
            markerOffset > 4 &&
                ByteBuffer.wrap(data).int == -1 &&
                data.copyOfRange(markerOffset, hexOffset).contentEquals(crcMarker) &&
                data.last() == '\n'.code.toByte(),
        ) { "Not a Vela BES OTA image (expected update_ota.bin)" }
        val stored = data.decodeToString(hexOffset, hexOffset + 8)
            .takeIf { it.matches(Regex("[0-9A-Fa-f]{8}")) }?.toUIntOrNull(16)
        check(stored != null && stored == BesBleOtaProtocol.crc(data, 0, hexOffset).toUInt()) {
            "BES OTA image CRC32 does not match"
        }

        val image = ByteBuffer.wrap(data)
        image.position(4)
        var chunks = 0
        while (image.position() < markerOffset) {
            check(markerOffset - image.position() >= Int.SIZE_BYTES) { "BES OTA chunk length is truncated" }
            val length = image.int
            val start = image.position()
            check(length in (LZMA_HEADER_SIZE + 1)..(markerOffset - start)) { "BES OTA chunk length is invalid" }
            val header = ByteBuffer.wrap(data, start, LZMA_HEADER_SIZE).order(ByteOrder.LITTLE_ENDIAN)
            val properties = header.get().toInt() and 0xFF
            header.int // dictionary size: any value is accepted, a chunk only references itself
            val declaredSize = header.long
            check(properties < 9 * 5 * 5) { "BES OTA chunk has an invalid LZMA header" }
            check(declaredSize == -1L || declaredSize in 1L..CHUNK_SIZE) { "BES OTA chunk has an invalid LZMA size" }
            image.position(start + length)
            chunks++
            check(chunks * CHUNK_SIZE < MAX_IMAGE_SIZE + CHUNK_SIZE) { "BES OTA image has too many chunks" }
        }
    }
}
