package com.mentra.bluetoothsdk.besbleota

import android.os.SystemClock
import com.mentra.bluetoothsdk.sgcs.BesUpdateChannel
import com.mentra.bluetoothsdk.utils.NativeLog as Log

internal const val BES_BLE_OTA_TAG = "BesBleOta"

/**
 * The BES OTA protocol's frames over the Mentra Live link's BES update channel: a command is one
 * write, and a reply is one frame, which can span notifications.
 */
internal class BesBleOtaChannelLink(
    private val channel: BesUpdateChannel,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
) : BesBleOtaLink {
    private var pending = byteArrayOf()

    override val maxWriteSize: Int = minOf(channel.maxWriteSize, BesBleOtaProtocol.MAX_FRAME_SIZE)

    init {
        check(maxWriteSize >= BesBleOtaProtocol.HEADER_SIZE + 92) {
            "The link's ${channel.maxWriteSize}-byte writes are too small for the OTA configuration"
        }
    }

    override fun writeData(payload: ByteArray) = channel.write(BesBleOtaProtocol.frame(0x85, payload))

    override fun exchange(command: Int, expected: Int, payload: ByteArray, step: String): ByteArray {
        val pair = "0x${command.toString(16)}/0x${expected.toString(16)}"
        if (command != 0x82) Log.i(BES_BLE_OTA_TAG, "TX $step $pair")
        val frame = BesBleOtaProtocol.frame(command, payload)
        check(frame.size <= maxWriteSize) { "$step is larger than one BLE write" }
        channel.write(frame)
        val header = BesBleOtaProtocol.HEADER_SIZE
        val deadline = clock() + if (command == 0x88) 30_000L else 12_000L
        while (true) {
            if (pending.size >= header) {
                val size = BesBleOtaProtocol.leInt(pending, 1)
                check(size in 0..(BesBleOtaProtocol.MAX_FRAME_SIZE - header)) { "$step: invalid OTA frame length" }
                if (pending.size >= size + header) {
                    val kind = pending[0].toInt() and 255
                    val data = pending.copyOfRange(header, size + header)
                    pending = pending.copyOfRange(size + header, pending.size)
                    if (kind == 0x8b) continue
                    if (command != 0x82 || kind != expected) {
                        Log.i(BES_BLE_OTA_TAG, "RX $step 0x${kind.toString(16)} ${data.joinToString(" ") { "%02x".format(it) }}")
                    }
                    check(kind == expected) { "$step: got 0x${kind.toString(16)} (status ${data.firstOrNull()?.toUByte() ?: "none"})" }
                    return data
                }
            }
            val remaining = deadline - clock()
            check(remaining > 0) { "$step: timed out waiting for the BES ($pair)" }
            val next = channel.nextNotification(remaining)
            checkNotNull(next) { "$step: timed out waiting for the BES ($pair)" }
            pending += next
        }
    }
}
