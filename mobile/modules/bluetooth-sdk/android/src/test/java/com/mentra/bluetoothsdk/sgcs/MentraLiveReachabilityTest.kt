package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.Nodes
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/**
 * A feature asks the glasses transport whether the glasses are reachable, not the Bluetooth
 * connection: glasses that serve the transport take a stop of their video over Wi-Fi alone.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLiveReachabilityTest {
    private class FakeLink : MessageLink {
        override val name = "wifi"
        var up = true
        val sent = mutableListOf<String>()

        override fun isUp() = up

        override fun send(frame: String): Boolean {
            sent += frame
            return true
        }
    }

    @Test fun `a video stop reaches glasses over Wi-Fi alone`() {
        assertEquals(listOf("stop_video_recording"), stopsSent(wifiUp = true))
    }

    @Test fun `a video stop isn't sent when no link reaches the glasses`() {
        assertTrue(stopsSent(wifiUp = false).isEmpty())
    }

    @Test fun `Bluetooth dropping keeps the photo capabilities of glasses Wi-Fi still reaches`() {
        assertEquals(1, deferredPhotosAfterBluetoothDrops(wifiUp = true))
    }

    @Test fun `the photo capabilities go once no link reaches the glasses`() {
        assertEquals(null, deferredPhotosAfterBluetoothDrops(wifiUp = false))
    }

    private fun deferredPhotosAfterBluetoothDrops(wifiUp: Boolean): Any? {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        val transport = GlassesTransport.shared
        try {
            transport.setLinks(Nodes.ASG, listOf(FakeLink().apply { up = wifiUp }))
            DeviceStore.apply("glasses", "deferredPhotosVersion", 1)
            live.updateConnectionState(ConnTypes.DISCONNECTED)
            return DeviceStore.get("glasses", "deferredPhotosVersion")
        } finally {
            live.destroy()
            DeviceStore.remove("glasses", "deferredPhotosVersion")
            transport.setLinks(Nodes.ASG, emptyList())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }

    private fun stopsSent(wifiUp: Boolean): List<String> {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        val wifi = FakeLink().apply { up = wifiUp }
        val transport = GlassesTransport.shared
        try {
            // Mentra Live 2, with Bluetooth down and only Wi-Fi to reach them.
            DeviceStore.apply("glasses", "deviceModel", DeviceTypes.LIVE_2)
            transport.setLinks(Nodes.ASG, listOf(wifi))
            live.stopVideoRecording("stop-1", null, null)
            shadowOf(Looper.getMainLooper()).idle()
            return wifi.sent.map { Regex("\"type\":\"([a-z_]+)\"").findAll(it).last().groupValues[1] }
        } finally {
            live.destroy()
            DeviceStore.remove("glasses", "deviceModel")
            transport.setLinks(Nodes.ASG, emptyList())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }
}
