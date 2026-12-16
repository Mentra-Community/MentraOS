package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.utils.K900ProtocolUtils
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.util.concurrent.ConcurrentHashMap

/** Tracks one incoming file transfer. */
internal class FileTransferSession(var fileName: String, var fileSize: Int, flags: Int = 0) {
    private val dynamicPayload = (flags and 0x0002) != 0
    // NOTE: fileSize may be "fake" (inflated) due to BES firmware workaround
    var actualPackSize =
            0 // Actual pack size from first received packet (for BES lie detection)
    var totalPackets: Int
    var expectedNextPacket = 0
    var receivedPackets = ConcurrentHashMap<Int, ByteArray>()
    var startTime: Long = System.currentTimeMillis()
    var isComplete = false
    var isAnnounced = false

    companion object {
        // BES2700 firmware hardcodes FILE_PACK_SIZE=400 when calculating totalPack.
        // We "lie" about fileSize to make BES expect correct packet count.
        // This constant must match the one in asg_client's FileTransferSession.
        private const val BES_HARDCODED_PACK_SIZE = 400
    }

    init {
        // Initialize with max expected packets - will be recalculated on first packet
        totalPackets =
                (fileSize + K900ProtocolUtils.FILE_PACK_SIZE - 1) /
                        K900ProtocolUtils.FILE_PACK_SIZE
    }

    /**
     * Recalculate total packets based on actual pack size from received packet. Called when
     * first packet is received to handle variable pack sizes.
     *
     * Dynamic-payload headers carry the true byte count. Only legacy small packs use
     * the inflated-size workaround (multiples of BES_HARDCODED_PACK_SIZE).
     */
    fun recalculateTotalPackets(actualPackSize: Int) {
        if (actualPackSize <= 0 || actualPackSize > K900ProtocolUtils.FILE_PACK_SIZE) {
            return
        }

        this.actualPackSize = actualPackSize

        // Detect BES lie: if fileSize is exact multiple of 400, glasses used the lie strategy
        val isBesLie =
                !dynamicPayload && (fileSize % BES_HARDCODED_PACK_SIZE == 0) &&
                        (actualPackSize < BES_HARDCODED_PACK_SIZE)

        val newTotalPackets: Int
        if (isBesLie) {
            // BES lie detected: totalPackets = fileSize / 400
            newTotalPackets = fileSize / BES_HARDCODED_PACK_SIZE
            Log.i(
                    "FileTransferSession",
                    "📦 BES Lie detected! fakeFileSize=" +
                            fileSize +
                            ", totalPackets=" +
                            newTotalPackets +
                            ", actualPackSize=" +
                            actualPackSize
            )
        } else {
            // Normal case: calculate based on actual pack size
            newTotalPackets = (fileSize + actualPackSize - 1) / actualPackSize
        }

        if (newTotalPackets != totalPackets) {
            Log.i(
                    "FileTransferSession",
                    "📦 Recalculating totalPackets: " +
                            totalPackets +
                            " -> " +
                            newTotalPackets +
                            " (packSize=" +
                            actualPackSize +
                            ", fileSize=" +
                            fileSize +
                            ")"
            )
            totalPackets = newTotalPackets
        }
    }

    fun addPacket(index: Int, data: ByteArray): Boolean {
        // The first packet seen can be the file's short last one (the ones before it lost on a
        // link still settling after a reconnect): a larger packet gives the real pack size.
        if (actualPackSize in 1 until data.size) recalculateTotalPackets(data.size)
        if (dynamicPayload && (index < 0 || index >= totalPackets || actualPackSize <= 0 ||
                        data.size != minOf(actualPackSize, fileSize - index * actualPackSize))) {
            return false
        }
        if (index >= 0 && index < totalPackets && !receivedPackets.containsKey(index)) {
            receivedPackets[index] = data

            // Update expected next packet if this was the one we were waiting for
            while (receivedPackets.containsKey(expectedNextPacket)) {
                expectedNextPacket++
            }

            // Check if complete
            isComplete = (receivedPackets.size == totalPackets)
            return true
        }
        return false
    }

    // Check if this is the final packet (highest index we expect)
    fun isFinalPacket(index: Int): Boolean {
        return index == (totalPackets - 1)
    }

    // Check if we should trigger completion check (either complete or final packet received)
    fun shouldCheckCompletion(receivedIndex: Int): Boolean {
        return isComplete || isFinalPacket(receivedIndex)
    }

    // Get list of missing packet indices
    fun getMissingPackets(): MutableList<Int> {
        val missing = ArrayList<Int>()
        for (i in 0 until totalPackets) {
            if (!receivedPackets.containsKey(i)) {
                missing.add(i)
            }
        }
        return missing
    }

    /**
     * Assemble file from received packets. NOTE: We calculate actual file size from received
     * data, NOT from header fileSize, because fileSize may be "fake" (inflated) due to BES
     * firmware workaround.
     */
    fun assembleFile(): ByteArray? {
        if (!isComplete) {
            return null
        }

        // Calculate actual file size by summing all received packet sizes
        var actualFileSize = 0
        for (i in 0 until totalPackets) {
            val packet = receivedPackets[i]
            if (packet != null) {
                actualFileSize += packet.size
            }
        }

        Log.i(
                "FileTransferSession",
                "📦 Assembling file: headerFileSize=" +
                        fileSize +
                        ", actualFileSize=" +
                        actualFileSize +
                        ", totalPackets=" +
                        totalPackets
        )

        val fileData = ByteArray(actualFileSize)
        var offset = 0

        for (i in 0 until totalPackets) {
            val packet = receivedPackets[i]
            if (packet != null) {
                System.arraycopy(packet, 0, fileData, offset, packet.size)
                offset += packet.size
            }
        }

        return fileData
    }
}
