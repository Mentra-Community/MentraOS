package com.mentra.bluetoothsdk.hotspot

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test

class WifiDirectPhoneHotspotTest {
    @Test
    fun `a Wi-Fi hotspot by any vendor's name keeps the phone off Wi-Fi Direct`() {
        for (name in listOf("swlan0", "wlan1", "ap0", "softap0", "ap_br_wlan1")) {
            assertThat(WifiDirectJoin.sharesOverWifi(listOf(name))).describedAs(name).isTrue()
        }
        assertThat(WifiDirectJoin.sharesOverWifi(listOf("rndis0", "swlan0"))).isTrue()
    }

    @Test
    fun `sharing over USB, Bluetooth or Ethernet, or not at all, leaves Wi-Fi Direct free`() {
        assertThat(WifiDirectJoin.sharesOverWifi(listOf("rndis0", "ncm0", "usb0", "bt-pan", "eth0", "p2p-wlan0-0"))).isFalse()
        assertThat(WifiDirectJoin.sharesOverWifi(emptyList())).isFalse()
    }
}
