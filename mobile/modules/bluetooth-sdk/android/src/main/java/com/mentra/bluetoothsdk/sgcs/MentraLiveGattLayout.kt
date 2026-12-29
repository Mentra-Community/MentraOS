package com.mentra.bluetoothsdk.sgcs

import java.util.UUID

/** Mentra Live's GATT services and characteristics, and which path each notification takes. */
internal object MentraLiveGattLayout {
    // BLE UUIDs - updated to match K900 BES2800 MCU UUIDs for compatibility with both glass
    // types
    // CRITICAL FIX: Swapped TX and RX UUIDs to match actual usage from central device
    // perspective
    // In BLE, characteristic names are from the perspective of the device that owns them:
    // - From peripheral's perspective: TX is for sending, RX is for receiving
    // - From central's perspective: RX is peripheral's TX, TX is peripheral's RX
    val SERVICE_UUID: UUID = UUID.fromString("00004860-0000-1000-8000-00805f9b34fb")
    // 000070FF-0000-1000-8000-00805f9b34fb
    val RX_CHAR_UUID: UUID =
            UUID.fromString(
                    "000070FF-0000-1000-8000-00805f9b34fb"
            ) // Central receives on peripheral's TX
    val TX_CHAR_UUID: UUID =
            UUID.fromString(
                    "000071FF-0000-1000-8000-00805f9b34fb"
            ) // Central transmits on peripheral's RX
    val CLIENT_CHARACTERISTIC_CONFIG_UUID: UUID =
            UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    // BES => PHONE
    val FILE_READ_UUID: UUID = UUID.fromString("000072FF-0000-1000-8000-00805f9b34fb")
    val FILE_WRITE_UUID: UUID = UUID.fromString("000073FF-0000-1000-8000-00805f9b34fb")

    val LC3_READ_UUID: UUID = UUID.fromString("6E400002-B5A3-F393-E0A9-E50E24DCCA9E")
    val LC3_WRITE_UUID: UUID = UUID.fromString("6E400003-B5A3-F393-E0A9-E50E24DCCA9E")

    // The BES's own update service: the BES update channel, which ends at the BES.
    val BES_UPDATE_SERVICE_UUID: UUID = UUID.fromString("66666666-6666-6666-6666-666666666666")
    val BES_UPDATE_CHAR_UUID: UUID = UUID.fromString("77777777-7777-7777-7777-777777777777")

    enum class NotificationRoute {
        /** The BES update channel. */
        BES_UPDATE,
        /** FILE_READ: file packets, reassembled across notifications. */
        FILE,
        /** LC3_READ: microphone audio. */
        LC3_AUDIO,
        /** Messages on RX. */
        MESSAGE_RX,
        /** Messages on TX. */
        MESSAGE_TX,
        /** Messages on LC3_WRITE. */
        MESSAGE_LC3_WRITE,
        /** Any other characteristic: still read as messages. */
        MESSAGE_UNKNOWN,
    }

    /** Where a notification from [characteristic] goes. */
    fun notificationRoute(characteristic: UUID): NotificationRoute =
            when (characteristic) {
                BES_UPDATE_CHAR_UUID -> NotificationRoute.BES_UPDATE
                FILE_READ_UUID -> NotificationRoute.FILE
                RX_CHAR_UUID -> NotificationRoute.MESSAGE_RX
                TX_CHAR_UUID -> NotificationRoute.MESSAGE_TX
                LC3_READ_UUID -> NotificationRoute.LC3_AUDIO
                LC3_WRITE_UUID -> NotificationRoute.MESSAGE_LC3_WRITE
                else -> NotificationRoute.MESSAGE_UNKNOWN
            }
}
