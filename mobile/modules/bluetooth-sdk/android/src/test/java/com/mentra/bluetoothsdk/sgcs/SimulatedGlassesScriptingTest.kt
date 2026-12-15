package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothAdapter
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.BluetoothSdkAnalyticsConfig
import com.mentra.bluetoothsdk.BluetoothSdkException
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.DeviceModel
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.MentraBluetoothSdk
import com.mentra.bluetoothsdk.MentraBluetoothSdkConfig
import com.mentra.bluetoothsdk.MentraBluetoothSdkListener
import com.mentra.bluetoothsdk.SimulatedDisplayEventKind
import com.mentra.bluetoothsdk.TouchGesture
import com.mentra.bluetoothsdk.simulated.SimulatedAudio
import com.mentra.bluetoothsdk.simulated.SimulatedAudioStreamMode
import com.mentra.bluetoothsdk.simulated.SimulatedConnection
import com.mentra.bluetoothsdk.simulated.SimulatedConnectionTiming
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfile
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfiles
import com.mentra.bluetoothsdk.simulated.SimulatedDisplay
import com.mentra.bluetoothsdk.simulated.SimulatedScanOutcome
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.bluetoothsdk.utils.MicTypes
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class SimulatedGlassesScriptingTest {
    private fun withSimulated(
        profile: SimulatedDeviceProfile = SimulatedDeviceProfiles.default(),
        block: (Simulated) -> Unit,
    ) {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        // Same-config Robolectric sandboxes share static state with other test
        // classes: start every test from clean scan state so leftover
        // discovered-device rows cannot break result-count assertions.
        DeviceStore.set("bluetooth", "searchResults", emptyList<Any>())
        val saved = listOf("bluetooth", "glasses").associateWith { DeviceStore.store.getCategory(it) }
        val simulated = Simulated(profile)
        try {
            block(simulated)
        } finally {
            simulated.cleanup()
            saved.forEach { (category, values) ->
                (DeviceStore.store.getCategory(category).keys - values.keys).forEach {
                    DeviceStore.store.remove(category, it)
                }
                values.forEach { (key, value) -> DeviceStore.set(category, key, value) }
            }
        }
    }

    private fun withSdk(block: (MentraBluetoothSdk, DeviceManager) -> Unit) {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        Bridge.initialize(context)
        // Same as withSimulated: clear scan rows that earlier test classes in a
        // shared sandbox may have left behind.
        DeviceStore.set("bluetooth", "searchResults", emptyList<Any>())
        val saved = listOf("bluetooth", "glasses").associateWith { DeviceStore.store.getCategory(it) }
        val singleton = DeviceManager::class.java.getDeclaredField("_instance").apply { isAccessible = true }
        val previous = singleton.get(null)
        val manager = DeviceManager(initializeHardware = false)
        singleton.set(null, manager)
        val adapter = BluetoothAdapter.getDefaultAdapter()
        val previousBluetoothState = adapter.state
        shadowOf(adapter).setState(BluetoothAdapter.STATE_OFF)
        var sdk: MentraBluetoothSdk? = null
        try {
            sdk = MentraBluetoothSdk.create(
                context,
                MentraBluetoothSdkConfig(analytics = BluetoothSdkAnalyticsConfig(enabled = false)),
                object : MentraBluetoothSdkListener {},
            )
            block(sdk, manager)
        } finally {
            sdk?.close()
            manager.disconnect()
            manager.cleanup()
            singleton.set(null, previous)
            shadowOf(adapter).setState(previousBluetoothState)
            saved.forEach { (category, values) ->
                (DeviceStore.store.getCategory(category).keys - values.keys).forEach {
                    DeviceStore.store.remove(category, it)
                }
                values.forEach { (key, value) -> DeviceStore.set(category, key, value) }
            }
        }
    }

    @Test
    fun `nimo flavored profile exposes its scripted capabilities`() {
        withSimulated(SimulatedDeviceProfiles.nimo()) { simulated ->
            assertTrue(simulated.hasMic)
            assertEquals("NIMO Simulator", simulated.getConnectedBluetoothName())
            assertEquals(100, DeviceStore.get("glasses", "batteryLevel"))

            simulated.findCompatibleDevices()
            val results = DeviceStore.get("bluetooth", "searchResults") as List<*>
            assertEquals(DeviceTypes.SIMULATED, (results.single() as Map<*, *>)["model"])
        }
    }

    @Test
    fun `nimo flavored simulation leaves real NIMO paths alone`() {
        withSdk { sdk, manager ->
            sdk.connectSimulated(DeviceModel.NIMO)
            assertEquals(ConnTypes.CONNECTED, DeviceStore.get("glasses", "connectionState"))

            assertFalse(manager.isSimulatedTarget(DeviceTypes.NIMO))
            assertTrue(manager.isSimulatedTarget(DeviceTypes.SIMULATED, "NIMO Simulator"))
            assertTrue(manager.allowsUpdateCheck(DeviceTypes.NIMO))

            // A real NIMO keeps its Bluetooth requirements even while the
            // NIMO-flavored simulator is connected.
            assertThrows(BluetoothSdkException::class.java) {
                sdk.startScan(DeviceModel.NIMO)
            }
        }
    }

    @Test
    fun `display transcript records commands in call order`() {
        withSimulated { simulated ->
            simulated.clearDisplay()
            simulated.sendText("hello")
            simulated.sendTextWall("wall")
            simulated.sendDoubleTextWall("top", "bottom")
            simulated.displayBitmap("cGl4ZWxz", null, null, null, null)

            val events = simulated.snapshot().displayTranscript()
            assertEquals(
                listOf(
                    SimulatedDisplayEventKind.CLEAR,
                    SimulatedDisplayEventKind.TEXT,
                    SimulatedDisplayEventKind.TEXT_WALL,
                    SimulatedDisplayEventKind.DOUBLE_TEXT_WALL,
                    SimulatedDisplayEventKind.BITMAP,
                ),
                events.map { it.kind },
            )
            assertEquals("hello", events[1].text)
            assertEquals("wall", events[2].text)
            assertEquals("top", events[3].top)
            assertEquals("bottom", events[3].bottom)
            assertEquals("cGl4ZWxz", events[4].base64ImageData)
        }
    }

    @Test
    fun `injectMicPcm tags the explicit source`() {
        withSimulated { simulated ->
            val events = mutableListOf<Pair<String, Map<String, Any>>>()
            val sinkId = Bridge.addEventSink { name, data -> events.add(name to data) }
            try {
                simulated.snapshot().injectMicPcm(MicTypes.PHONE_INTERNAL, ByteArray(320))

                assertEquals(1, events.size)
                val (name, data) = events.single()
                assertEquals("mic_pcm", name)
                assertEquals(MicTypes.PHONE_INTERNAL, data["source"])
                assertTrue(data["pcm"] is ByteArray)
            } finally {
                Bridge.removeEventSink(sinkId)
            }
        }
    }

    @Test
    fun `scripted touch head up and error use public event shapes`() {
        withSimulated { simulated ->
            val events = mutableListOf<Pair<String, Map<String, Any>>>()
            val sinkId = Bridge.addEventSink { name, data -> events.add(name to data) }
            try {
                val handle = simulated.snapshot()
                handle.injectTouch(TouchGesture.SINGLE_TAP)
                handle.injectHeadUp(false)
                handle.injectError("boom", "simulated_failure")

                val emitted = events.filterNot { it.first == "log" }
                assertEquals(
                    listOf("touch_event", "head_up", "simulated_error"),
                    emitted.map { it.first },
                )
                assertEquals("single_tap", emitted[0].second["gestureName"])
                assertEquals(false, emitted[1].second["up"])
                assertEquals("boom", emitted[2].second["error"])
                assertEquals("simulated_failure", emitted[2].second["code"])
            } finally {
                Bridge.removeEventSink(sinkId)
            }
        }
    }

    @Test
    fun `scan outcome found publishes a simulated device`() {
        withSimulated { simulated ->
            val handle = simulated.snapshot()
            handle.setScanOutcome(SimulatedScanOutcome.FOUND)
            simulated.findCompatibleDevices()

            val results = DeviceStore.get("bluetooth", "searchResults") as List<*>
            assertEquals(1, results.size)
            val row = results.single() as Map<*, *>
            assertEquals(DeviceTypes.SIMULATED, row["model"])
            assertEquals("Simulated Glasses", row["name"])
        }
    }

    @Test
    fun `scripting controls connection and audio runtime state`() {
        withSimulated { simulated ->
            val handle = simulated.snapshot()

            handle.setConnectionTiming(SimulatedConnectionTiming.INSTANT)
            handle.setAudioStreamMode(SimulatedAudioStreamMode.STEADY)
            handle.simulateDisconnect("scripted")
            assertEquals(false, DeviceStore.get("glasses", "connected"))
            assertEquals(ConnTypes.DISCONNECTED, DeviceStore.get("glasses", "connectionState"))

            handle.simulateReconnect()
            assertEquals(true, DeviceStore.get("glasses", "connected"))
            assertEquals(ConnTypes.CONNECTED, DeviceStore.get("glasses", "connectionState"))
            assertTrue(handle.displayTranscript().isEmpty())
        }
    }

    @Test
    fun `stalled connection timing keeps reconnect pending`() {
        withSimulated { simulated ->
            val handle = simulated.snapshot()

            handle.setConnectionTiming(SimulatedConnectionTiming.STALLED)
            handle.simulateDisconnect("scripted")
            handle.simulateReconnect()

            assertEquals(false, DeviceStore.get("glasses", "connected"))
            assertEquals(ConnTypes.DISCONNECTED, DeviceStore.get("glasses", "connectionState"))
        }
    }

    @Test
    fun `display profiles reject an empty grid and wrap and clip rendered text`() {
        assertThrows(IllegalArgumentException::class.java) {
            SimulatedDisplay(width = 30, height = 20, lineHeight = 10, charWidth = 31)
        }
        val profile = SimulatedDeviceProfile(
            display = SimulatedDisplay(width = 30, height = 20, lineHeight = 10, charWidth = 10),
        )
        withSimulated(profile) { simulated ->
            simulated.sendText("abcdef\nxy")

            assertEquals("abc\ndef", simulated.snapshot().displayTranscript().single().text)
        }
    }

    @Test
    fun `injected audio uses the profile metadata`() {
        val profile = SimulatedDeviceProfile(
            audio = SimulatedAudio(hasMic = true, sampleRate = 48_000, frameDurationMs = 20),
        )
        withSimulated(profile) { simulated ->
            DeviceStore.set("bluetooth", "lc3_frame_size", 40)
            val events = mutableListOf<Pair<String, Map<String, Any>>>()
            val sinkId = Bridge.addEventSink { name, data -> events.add(name to data) }
            try {
                val handle = simulated.snapshot()
                handle.injectMicPcm(byteArrayOf(1, 2, 3, 4))
                handle.injectMicLc3(byteArrayOf(5, 6, 7, 8))

                val pcm = events.single { it.first == "mic_pcm" }.second
                val lc3 = events.single { it.first == "mic_lc3" }.second
                assertEquals(48_000, pcm["sampleRate"])
                assertEquals(48_000, lc3["sampleRate"])
                assertEquals(20, lc3["frameDurationMs"])
                assertEquals(16_000, lc3["bitrate"])
            } finally {
                Bridge.removeEventSink(sinkId)
            }
        }
    }

    @Test
    fun `silent audio emits zeroed frames while stalled audio emits nothing`() {
        withSimulated { simulated ->
            val events = mutableListOf<Pair<String, Map<String, Any>>>()
            val sinkId = Bridge.addEventSink { name, data -> events.add(name to data) }
            try {
                val handle = simulated.snapshot()
                val payload = byteArrayOf(1, 2, 3, 4)
                handle.setAudioStreamMode(SimulatedAudioStreamMode.STEADY)
                handle.injectMicPcm(payload)
                handle.setAudioStreamMode(SimulatedAudioStreamMode.SILENCE)
                handle.injectMicPcm(payload)
                handle.setAudioStreamMode(SimulatedAudioStreamMode.STALL)
                handle.injectMicPcm(payload)

                val frames = events.filter { it.first == "mic_pcm" }.map { it.second["pcm"] as ByteArray }
                assertEquals(2, frames.size)
                assertArrayEquals(payload, frames[0])
                assertArrayEquals(ByteArray(payload.size), frames[1])
            } finally {
                Bridge.removeEventSink(sinkId)
            }
        }
    }

    @Test
    fun `slow reconnect publishes connecting before the delayed ready transition`() {
        withSimulated { simulated ->
            val handle = simulated.snapshot()
            handle.setConnectionTiming(SimulatedConnectionTiming.SLOW)
            handle.simulateDisconnect()
            handle.simulateReconnect()

            assertEquals(false, DeviceStore.get("glasses", "connected"))
            assertEquals(false, DeviceStore.get("glasses", "fullyBooted"))
            assertEquals(ConnTypes.CONNECTING, DeviceStore.get("glasses", "connectionState"))
            shadowOf(Looper.getMainLooper()).idleFor(Simulated.SLOW_CONNECTION_DELAY_MS - 1, TimeUnit.MILLISECONDS)
            assertEquals(false, DeviceStore.get("glasses", "connected"))
            shadowOf(Looper.getMainLooper()).idleFor(1, TimeUnit.MILLISECONDS)
            assertEquals(true, DeviceStore.get("glasses", "connected"))
            assertEquals(true, DeviceStore.get("glasses", "fullyBooted"))
            assertEquals(ConnTypes.CONNECTED, DeviceStore.get("glasses", "connectionState"))
        }
    }

    @Test
    fun `an obsolete slow callback cannot complete a newer reconnect`() {
        withSimulated { simulated ->
            val handle = simulated.snapshot()
            val pendingField =
                Simulated::class.java.getDeclaredField("pendingConnection").apply { isAccessible = true }
            handle.setConnectionTiming(SimulatedConnectionTiming.SLOW)
            handle.simulateDisconnect()
            handle.simulateReconnect()
            val obsolete = pendingField.get(simulated) as Runnable

            shadowOf(Looper.getMainLooper()).idleFor(100, TimeUnit.MILLISECONDS)
            handle.simulateReconnect()
            shadowOf(Looper.getMainLooper()).idleFor(150, TimeUnit.MILLISECONDS)
            obsolete.run()

            assertEquals(false, DeviceStore.get("glasses", "connected"))
            assertEquals(false, DeviceStore.get("glasses", "fullyBooted"))
            assertEquals(ConnTypes.CONNECTING, DeviceStore.get("glasses", "connectionState"))
            shadowOf(Looper.getMainLooper()).idleFor(100, TimeUnit.MILLISECONDS)
            assertEquals(true, DeviceStore.get("glasses", "connected"))
            assertEquals(true, DeviceStore.get("glasses", "fullyBooted"))
            assertEquals(ConnTypes.CONNECTED, DeviceStore.get("glasses", "connectionState"))
        }
    }

    @Test
    fun `disconnect events expose profile and explicit reasons`() {
        val profile = SimulatedDeviceProfile(
            connection = SimulatedConnection(disconnectReason = "profile_link_loss"),
        )
        withSimulated(profile) { simulated ->
            val events = mutableListOf<Pair<String, Map<String, Any>>>()
            val sinkId = Bridge.addEventSink { name, data -> events.add(name to data) }
            try {
                val handle = simulated.snapshot()
                handle.simulateDisconnect()
                assertEquals(false, DeviceStore.get("glasses", "fullyBooted"))
                assertEquals(
                    "profile_link_loss",
                    events.single { it.first == "simulated_disconnect" }.second["reason"],
                )

                handle.simulateReconnect()
                handle.simulateDisconnect("scripted_link_loss")
                assertEquals(
                    "scripted_link_loss",
                    events.filter { it.first == "simulated_disconnect" }.last().second["reason"],
                )
            } finally {
                Bridge.removeEventSink(sinkId)
            }
        }
    }

    @Test
    fun `replacing the simulator invalidates its previous scripting handle`() {
        withSimulated { first ->
            val stale = first.snapshot()
            val replacement = Simulated()
            try {
                assertThrows(IllegalStateException::class.java) { stale.injectHeadUp(true) }
                assertThrows(IllegalStateException::class.java) { stale.simulateReconnect() }
                replacement.snapshot().injectHeadUp(false)
            } finally {
                replacement.cleanup()
            }
        }
    }

    @Test
    fun `simulated nimo scan pairing and default reconnect work without bluetooth`() {
        withSdk { sdk, manager ->
            val stale = sdk.connectSimulated(DeviceModel.NIMO)
            // The NIMO-flavored profile surfaces under the simulated type, so
            // scanning for it never touches Bluetooth.
            sdk.startScan(DeviceModel.SIMULATED)
            val device = sdk.getScanState().devices.single()
            assertEquals(DeviceTypes.SIMULATED, device.model.deviceType)
            assertEquals("NIMO Simulator", device.name)

            sdk.connect(device)
            assertTrue(manager.sgc is Simulated)
            assertThrows(IllegalStateException::class.java) { stale.injectError("stale") }

            sdk.disconnect()
            assertEquals(false, DeviceStore.get("glasses", "fullyBooted"))
            sdk.connectDefault()
            assertTrue(manager.sgc is Simulated)
            assertEquals(true, DeviceStore.get("glasses", "connected"))
        }
    }

    @Test
    fun `custom profiles clear stale identity survive reconnect and are forgotten`() {
        withSdk { _, manager ->
            val profile = SimulatedDeviceProfile(name = "Custom Sim", deviceType = "custom_sim")
            DeviceStore.set("bluetooth", "pending_device_name", "stale")
            manager.connectSimulated(profile)

            assertEquals("Custom Sim", DeviceStore.get("bluetooth", "device_name"))
            assertEquals("", DeviceStore.get("bluetooth", "pending_device_name"))
            manager.disconnect()
            manager.connectDefault()
            assertTrue(manager.sgc is Simulated)
            assertEquals("custom_sim", manager.sgc?.type)
            assertEquals("Custom Sim", (manager.sgc as Simulated).getConnectedBluetoothName())

            manager.forget()
            assertFalse(manager.isSimulatedTarget("custom_sim"))
            assertEquals("", DeviceStore.get("bluetooth", "default_wearable"))
        }
    }

    @Test
    fun `switching to a nonmatching target clears the simulated profile`() {
        withSdk { _, manager ->
            manager.connectSimulated(SimulatedDeviceProfile(name = "Custom Sim", deviceType = "custom_sim"))
            DeviceStore.set("bluetooth", "pending_device_name", "Physical")

            manager.initSGC("physical_test")

            assertFalse(manager.isSimulatedTarget("custom_sim"))
            assertFalse(manager.sgc is Simulated)
        }
    }
}
