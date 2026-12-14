package com.mentra.bluetoothsdk.hotspot

import kotlin.concurrent.thread
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class GlassesWifiDirectTest {
    @After fun reset() {
        GlassesWifiDirect.onStatus(null)
        GlassesWifiDirect.version = 0
    }

    @Test
    fun anAppAskingRightAfterConnectingGetsTheGlassesAnswer() {
        GlassesWifiDirect.version = null // asked for version_info, no answer yet
        thread { Thread.sleep(100); GlassesWifiDirect.version = 1 }
        assertEquals(1, GlassesWifiDirect.awaitVersion(5_000))
    }

    @Test
    fun glassesThatNeverAnswerLeaveItUnknown() {
        GlassesWifiDirect.version = null
        assertEquals(null, GlassesWifiDirect.awaitVersion(50))
    }

    @Test fun aBluetoothDropLeavesAHeldGroupAloneAndForgetsWhatTheGlassesAdvertise() {
        val heard = mutableListOf<String>()
        GlassesWifiDirect.version = 1
        GlassesWifiDirect.onStatus { heard += it.optString("state") }
        GlassesWifiDirect.onGlassesDisconnected()
        assertEquals(emptyList<String>(), heard)
        assertEquals(0, GlassesWifiDirect.version)
    }

    @Test fun theGlassesReportingTheirGroupStoppedStillReachesTheLink() {
        val heard = mutableListOf<String>()
        GlassesWifiDirect.onStatus { heard += it.optString("state") }
        GlassesWifiDirect.onGlassesStatus(JSONObject().put("type", "wifi_direct_status").put("state", "stopped"))
        assertEquals(listOf("stopped"), heard)
    }
}
