package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.BluetoothSdkException
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.GlassesStatus
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.Envelope
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import org.json.JSONObject
import com.mentra.glasses.messages.Nodes
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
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

    @Test fun `Live 1 camera requests use Bluetooth then Wi-Fi and a refusal never resends the shot`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        val transport = GlassesTransport.shared
        val asg = MessageNode(Nodes.ASG, transport.clock)
        val received = mutableListOf<String>()
        val rejected = mutableListOf<String>()
        var bluetoothUp = true
        fun route(name: String) = object : MessageLink {
            override val name = name
            override fun isUp() = name != GlassesTransport.BLUETOOTH || bluetoothUp
            override fun send(frame: String): Boolean {
                val envelope = Envelope.parse(frame)
                if (envelope.to == Nodes.ASG && envelope.type != null) received += "$name:${envelope.type}"
                return (if (envelope.to == Nodes.ASG) asg else transport.messages).receive(frame, this)
            }
        }
        try {
            val links = listOf(route(GlassesTransport.BLUETOOTH), route(GlassesTransport.WIFI))
            transport.setLinks(Nodes.ASG, links)
            asg.setRoutes(Nodes.PHONE, links)
            val photo = JSONObject().put("type", MessageType.TAKE_PHOTO).put("requestId", "shot")
            // Service apps from before the endpoint still receive their bare K900 commands.
            assertEquals(null, live.sendAsMessage(photo.toString(), live.bleSessionGeneration.get(), false))
            live.cameraCommandsVersion = 1
            asg.handle(MessageType.TAKE_PHOTO) {
                assertEquals("shot", it.body.getString("requestId"))
                assertFalse(it.body.has("type"))
                if (bluetoothUp) it.ok() else it.fail("busy", "Camera busy")
            }
            fun shoot() = live.sendCommand({ rejected += (it as BluetoothSdkException).code }) {
                live.sendJson(photo, true)
            }
            shoot()
            bluetoothUp = false
            live.updateConnectionState(ConnTypes.DISCONNECTED)
            transport.linkChanged()
            shoot()
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(listOf("bluetooth:take_photo", "wifi:take_photo"), received)
            assertEquals(listOf("busy"), rejected)
        } finally {
            live.destroy()
            transport.setLinks(Nodes.ASG, emptyList())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }

    @Test fun `adapter off retires Bluetooth but the last working route still carries commands`() = withManager { manager, live, wifi ->
        manager.onBluetoothOff()
        assertSame(live, manager.sgc)
        assertFalse(live.isConnected)
        val snapshot = GlassesStatus.fromMap(DeviceStore.store.getCategory("glasses")).toMap()
        assertEquals(mapOf("state" to "connected", "fullyBooted" to false), snapshot["connection"])
        assertEquals(ConnTypes.DISCONNECTED, live.connectionState)
        assertEquals(true, DeviceStore.get("glasses", "connected"))
        assertTrue(manager.shouldReconnectAfterBluetoothOn())
        live.stopVideoRecording("stop-1", null, null)
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(wifi.sent.any { it.contains("stop_video_recording") })

        wifi.up = false
        GlassesTransport.shared.linkChanged()
        assertEquals(false, DeviceStore.get("glasses", "connected"))
        wifi.up = true
        GlassesTransport.shared.linkChanged()
        assertEquals(true, DeviceStore.get("glasses", "connected"))
    }

    @Test fun `adapter off with a closed Wi-Fi socket still disconnects`() = withManager { manager, _, wifi ->
        wifi.up = false
        manager.onBluetoothOff()
        assertEquals(null, manager.sgc)
        assertEquals(false, DeviceStore.get("glasses", "connected"))
    }

    @Test fun `a person disconnecting ends the remaining route and prevents automatic reconnect`() = withManager { manager, _, _ ->
        manager.onBluetoothOff()
        manager.disconnectByUser()
        GlassesTransport.shared.linkChanged()
        assertEquals(null, manager.sgc)
        assertEquals(false, DeviceStore.get("glasses", "connected"))
        assertFalse(manager.shouldReconnectAfterBluetoothOn())
    }

    private fun withManager(check: (DeviceManager, MentraLive2, FakeLink) -> Unit) {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val manager = DeviceManager(initializeHardware = false)
        val live = MentraLive2()
        val wifi = FakeLink()
        val transport = GlassesTransport.shared
        try {
            DeviceStore.set("bluetooth", "default_wearable", "Mentra Live 2")
            DeviceStore.set("bluetooth", "device_name", "MentraLive2_ABCD")
            DeviceStore.set("bluetooth", "glasses_user_disconnected", false)
            manager.sgc = live
            transport.setLinks(Nodes.ASG, listOf(wifi))
            live.isConnected = true
            live.updateConnectionState(ConnTypes.CONNECTED)
            check(manager, live, wifi)
        } finally {
            manager.disconnect()
            manager.cleanup()
            transport.setLinks(Nodes.ASG, emptyList())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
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
        val live = MentraLive2()
        val wifi = FakeLink().apply { up = wifiUp }
        val transport = GlassesTransport.shared
        try {
            // Mentra Live 2, with Bluetooth down and only Wi-Fi to reach them.
            transport.setLinks(Nodes.ASG, listOf(wifi))
            live.stopVideoRecording("stop-1", null, null, sendToPhone = true)
            shadowOf(Looper.getMainLooper()).idle()
            if (wifiUp) {
                val frame = wifi.sent.single()
                assertTrue(frame.contains("\"sendToPhone\":true"))
                assertTrue(!frame.contains("webhookUrl") && !frame.contains("authToken"))
            }
            return wifi.sent.map { Regex("\"type\":\"([a-z_]+)\"").findAll(it).last().groupValues[1] }
        } finally {
            live.destroy()
            transport.setLinks(Nodes.ASG, emptyList())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }
}
