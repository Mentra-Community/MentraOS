package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.Envelope
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import java.time.Duration
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/** The Voice Activity Detection strictness and the mic pickup mode, against a BES that answers. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLive2MicSettingsTest {
    private val tunings = mutableListOf<String>()

    @Test fun strictnessScalesTheFirmwaresOwnLevels() = withBes { live, _ ->
        setStrictness("high")
        live.sendVoiceActivityDetectionStrictness()
        settle()
        assertEquals(listOf("""{"reset":1}""", """{"open":540,"close":378}"""), tunings)

        tunings.clear()
        setStrictness("low")
        live.sendVoiceActivityDetectionStrictness()
        settle()
        assertEquals(listOf("""{"reset":1}""", """{"open":135,"close":95}"""), tunings)

        // Back to the firmware's own levels: only the reset.
        tunings.clear()
        setStrictness("medium")
        live.sendVoiceActivityDetectionStrictness()
        settle()
        assertEquals(listOf("""{"reset":1}"""), tunings)
    }

    @Test fun anExplicitMicTuningKeepsItsLevels() = withBes { live, _ ->
        setStrictness("high")
        DeviceStore.set("bluetooth", "mic_tuning", mapOf("open" to 900, "close" to 700))
        live.sendVoiceActivityDetectionStrictness()
        settle()
        assertEquals(1, tunings.size)
        assertFalse(tunings.single().contains("reset"))
    }

    @Test fun firmwareWithoutTheModesIsUnsupported() = withBes { live, _ ->
        val results = mutableListOf<Pair<String?, String?>>()
        for (mode in listOf("voice_isolation", "everywhere")) {
            live.sendMicPickupMode(mode) { confirmed, code -> results += confirmed to code }
        }
        settle()
        assertEquals(listOf<Pair<String?, String?>>(null to "unsupported", null to "unsupported"), results)
    }

    @Test fun thePickupModeIsWhatTheFirmwareConfirms() = withBes { live, bes ->
        val results = mutableListOf<Pair<String?, String?>>()
        val asked = mutableListOf<String?>()
        var answer = JSONObject().put("mode", "everywhere")
        bes.handle(MessageType.SET_MIC_PICKUP_MODE) {
            asked += it.body?.optString("mode")
            it.ok(answer)
        }
        live.sendMicPickupMode("everywhere") { confirmed, code -> results += confirmed to code }
        settle()
        // An ok that doesn't name the mode confirms nothing.
        answer = JSONObject()
        live.sendMicPickupMode("everywhere") { confirmed, code -> results += confirmed to code }
        settle()
        assertEquals(listOf<Pair<String?, String?>>("everywhere" to null, null to "failed"), results)
        assertEquals(listOf<String?>("everywhere", "everywhere"), asked)
    }

    @Test fun onlyAConfirmedPickupModeIsSentOnConnect() = withBes { live, bes ->
        val asked = mutableListOf<String?>()
        bes.handle(MessageType.SET_MIC_PICKUP_MODE) {
            asked += it.body?.optString("mode")
            it.ok(JSONObject().put("mode", "everywhere"))
        }
        live.restoreMicPickupMode()
        settle()
        assertTrue(asked.isEmpty())
        DeviceStore.set("bluetooth", "mic_pickup_mode", "everywhere")
        live.restoreMicPickupMode()
        settle()
        assertEquals(listOf<String?>("everywhere"), asked)
    }

    @Test fun mentraLive1HasNeither() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        try {
            assertFalse(live.voiceActivityDetectionStrictnessSupported)
            var result: Pair<String?, String?>? = null
            live.sendMicPickupMode("everywhere") { confirmed, code -> result = confirmed to code }
            assertEquals(null to "unsupported", result)
        } finally {
            live.destroy()
        }
    }

    private fun setStrictness(value: String) =
        DeviceStore.set("bluetooth", "voice_activity_detection_strictness", value)

    private fun settle() = shadowOf(Looper.getMainLooper()).idle()

    /** Mentra Live 2 connected to a BES that takes mic tunings as the firmware does. */
    private fun withBes(work: (MentraLive2, MessageNode) -> Unit) {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val transport = GlassesTransport.shared
        val bes = MessageNode(Nodes.BES, transport.clock)
        val wire = object : MessageLink {
            override val name = GlassesTransport.BLUETOOTH
            override fun isUp() = true
            override fun send(frame: String): Boolean =
                (if (Envelope.parse(frame).to == Nodes.BES) bes else transport.messages).receive(frame, this)
        }
        bes.handle(MessageType.SET_MIC_TUNING) { request ->
            val body = request.body ?: JSONObject()
            tunings += body.toString()
            request.ok(
                JSONObject().put("overridden", if (body.has("reset")) 0 else 1)
                    .put("defaults", JSONObject().put("open", 270).put("close", 189)),
            )
        }
        val live = MentraLive2()
        live.isConnected = true
        try {
            transport.setLinks(Nodes.BES, listOf(wire))
            bes.setRoutes(Nodes.PHONE, listOf(wire))
            work(live, bes)
        } finally {
            transport.setLinks(Nodes.BES, emptyList())
            for (key in listOf("mic_tuning", "mic_pickup_mode")) DeviceStore.store.remove("bluetooth", key)
            setStrictness("medium")
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }
}
