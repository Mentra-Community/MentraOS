package com.mentra.bluetoothsdk.sgcs

import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.SimulatedDisplayEventKind
import com.mentra.bluetoothsdk.TouchGesture
import com.mentra.bluetoothsdk.simulated.SimulatedAudioStreamMode
import com.mentra.bluetoothsdk.simulated.SimulatedConnectionTiming
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfiles
import com.mentra.bluetoothsdk.simulated.SimulatedScanOutcome
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.bluetoothsdk.utils.MicTypes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class SimulatedGlassesScriptingTest {
    private fun withSimulated(block: (Simulated) -> Unit) {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val saved = listOf("bluetooth", "glasses").associateWith { DeviceStore.store.getCategory(it) }
        try {
            block(Simulated())
        } finally {
            saved.forEach { (category, values) ->
                (DeviceStore.store.getCategory(category).keys - values.keys).forEach {
                    DeviceStore.store.remove(category, it)
                }
                values.forEach { (key, value) -> DeviceStore.set(category, key, value) }
            }
        }
    }

    @Test
    fun `nimo profile exposes its scripted capabilities`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val saved = listOf("bluetooth", "glasses").associateWith { DeviceStore.store.getCategory(it) }
        try {
            val simulated = Simulated(SimulatedDeviceProfiles.nimo())

            assertTrue(simulated.hasMic)
            assertEquals("NIMO Simulator", simulated.getConnectedBluetoothName())
            assertEquals(100, DeviceStore.get("glasses", "batteryLevel"))

            simulated.findCompatibleDevices()
            val results = DeviceStore.get("bluetooth", "searchResults") as List<*>
            assertEquals(DeviceTypes.NIMO, (results.single() as Map<*, *>)["model"])
        } finally {
            saved.forEach { (category, values) ->
                (DeviceStore.store.getCategory(category).keys - values.keys).forEach {
                    DeviceStore.store.remove(category, it)
                }
                values.forEach { (key, value) -> DeviceStore.set(category, key, value) }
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
}
