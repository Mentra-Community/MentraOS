package com.mentra.bluetoothsdk.glasseswifi

import android.net.wifi.WifiManager.*
import org.junit.Assert.assertEquals
import org.junit.Test

class PhoneWifiRadioTest {
    @Test fun broadcastsOnlyChangeTheRadioOncePerStableTransition() {
        val radio = PhoneWifiRadio(WIFI_STATE_ENABLED)
        val states = listOf(WIFI_STATE_ENABLED, WIFI_STATE_DISABLING, WIFI_STATE_DISABLED,
            WIFI_STATE_DISABLED, WIFI_STATE_ENABLING, WIFI_STATE_ENABLED, WIFI_STATE_ENABLED)
        assertEquals(listOf(false, true), states.mapNotNull(radio::changed))
    }

    @Test fun initialOffOrUnknownDoesNotProveATransition() {
        val radio = PhoneWifiRadio(null)
        val states = listOf(WIFI_STATE_DISABLED, WIFI_STATE_ENABLED, WIFI_STATE_UNKNOWN,
            WIFI_STATE_DISABLED, WIFI_STATE_DISABLED)
        assertEquals(listOf(true), states.mapNotNull(radio::changed))
    }
}
