package com.mentra.bluetoothsdk.besbleota

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.Base64

class BesBleOtaProtocolTest {
    @Test fun encodesProtocolQuery() {
        assertArrayEquals(
            byteArrayOf(0x99.toByte(), 4, 0, 0, 0, 0, 0, 0, 1),
            BesBleOtaProtocol.frame(0x99, byteArrayOf(0, 0, 0, 1)),
        )
    }

    @Test fun acceptsAWellFormedImageAndRejectsCorruptOnes() {
        // Python lzma FORMAT_ALONE for the text "Vela format fixture".
        val block = Base64.getDecoder().decode("XQAAgAD//////////wArGUmGISU2rCSCm11Y8ogYFa0bMoa3LD/+8ywA")
        BesBleOtaImage.validate(container(block))

        val ota = container(block)
        val badCrc = ota.copyOf().apply { this[21] = (this[21].toInt() xor 1).toByte() }
        val badLength = container(block, block.size + 1)
        val badLzmaProperties = container(block.copyOf().apply { this[0] = -1 })
        val badLzmaSize = container(block.copyOf().apply { this[5] = 0; this[6] = 0; this[7] = 0x10; this[8] = 0 })
        val notOta = ByteArray(64)
        for (invalid in listOf(byteArrayOf(), notOta, badCrc, badLength, badLzmaProperties, badLzmaSize)) {
            assertThrows(IllegalStateException::class.java) { BesBleOtaImage.validate(invalid) }
        }
    }

    private fun container(block: ByteArray, blockSize: Int = block.size): ByteArray {
        val prefix = ByteBuffer.allocate(8).putInt(-1).putInt(blockSize).array() + block +
            "CRC32_OF_IMAGE=0x".encodeToByteArray()
        return prefix + "%08X\n".format(BesBleOtaProtocol.crc(prefix)).encodeToByteArray()
    }

    @Test fun sendsTwoSegmentsWithoutCheckingVersionAndKeepsApplySeparate() {
        val link = TestLink()
        val session = BesBleOtaSession(link)
        val image = ByteArray(BesBleOtaProtocol.SEGMENT_SIZE + 13) { (it % 251).toByte() }
        val confirmed = mutableListOf<Int>()
        session.transfer(image) { sent, _ -> confirmed += sent }
        assertEquals(listOf(BesBleOtaProtocol.SEGMENT_SIZE, image.size), confirmed)
        assertArrayEquals(image, link.sent.toByteArray())
        assertFalse(link.commands.contains(0x92))
        session.apply()
        assertEquals(listOf(0x99, 0x97, 0x8e, 0x90, 0x8c, 0x80, 0x86, 0x82, 0x82, 0x88, 0x92), link.commands)
    }

    @Test fun stopsWhenTheBesRejectsASegmentCrc() {
        val link = TestLink().apply { rejectSegment = true }
        val session = BesBleOtaSession(link)
        assertThrows(IllegalStateException::class.java) {
            session.transfer(ByteArray(200)) { _, _ -> error("Rejected bytes must never count as verified") }
        }
        assertEquals(0x82, link.commands.last())
    }

    private class TestLink : BesBleOtaLink {
        override val maxWriteSize = 244
        val sent = ByteArrayOutputStream()
        val commands = mutableListOf<Int>()
        private var segmentStart = 0
        var rejectSegment = false

        override fun writeData(payload: ByteArray) {
            require(payload.size + BesBleOtaProtocol.HEADER_SIZE <= maxWriteSize)
            sent.write(payload)
        }

        override fun exchange(command: Int, expected: Int, payload: ByteArray, step: String): ByteArray {
            commands += command
            return when (command) {
                0x99 -> byteArrayOf(0, 0, 0, 1)
                // Deliberately no version number: only command completion matters.
                0x8e -> byteArrayOf()
                0x8c -> ByteArray(36).let { it + BesBleOtaProtocol.ints(BesBleOtaProtocol.crc(it)) }
                0x80 -> BesBleOtaProtocol.magic() + byteArrayOf(1, 0, 1, 0, -9, 0)
                0x86 -> {
                    assertEquals(92, payload.size)
                    assertEquals(88, BesBleOtaProtocol.leInt(payload))
                    assertArrayEquals(ByteArray(84), payload.copyOfRange(4, 88))
                    assertEquals(BesBleOtaProtocol.crc(payload, 0, 88), BesBleOtaProtocol.leInt(payload, 88))
                    byteArrayOf(1)
                }
                0x82 -> {
                    val data = sent.toByteArray()
                    assertEquals(
                        BesBleOtaProtocol.crc(data, segmentStart, data.size - segmentStart),
                        BesBleOtaProtocol.leInt(payload, 4),
                    )
                    segmentStart = data.size
                    byteArrayOf(if (rejectSegment) 0 else 1)
                }
                else -> byteArrayOf(1)
            }
        }
    }
}
