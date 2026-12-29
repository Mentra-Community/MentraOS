package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveGattLayout.NotificationRoute
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveGattLayoutTest {
    private fun route(uuid: String) = MentraLiveGattLayout.notificationRoute(UUID.fromString(uuid))

    @Test
    fun eachCharacteristicHasItsPath() {
        assertEquals(NotificationRoute.BES_UPDATE, route("77777777-7777-7777-7777-777777777777"))
        assertEquals(NotificationRoute.FILE, route("000072FF-0000-1000-8000-00805f9b34fb"))
        assertEquals(NotificationRoute.MESSAGE_RX, route("000070FF-0000-1000-8000-00805f9b34fb"))
        assertEquals(NotificationRoute.MESSAGE_TX, route("000071FF-0000-1000-8000-00805f9b34fb"))
        assertEquals(NotificationRoute.LC3_AUDIO, route("6E400002-B5A3-F393-E0A9-E50E24DCCA9E"))
        assertEquals(NotificationRoute.MESSAGE_LC3_WRITE, route("6E400003-B5A3-F393-E0A9-E50E24DCCA9E"))
    }

    @Test
    fun anUnknownCharacteristicIsStillReadAsMessages() {
        assertEquals(NotificationRoute.MESSAGE_UNKNOWN, route("000073FF-0000-1000-8000-00805f9b34fb"))
        assertEquals(NotificationRoute.MESSAGE_UNKNOWN, route("00002902-0000-1000-8000-00805f9b34fb"))
    }
}
