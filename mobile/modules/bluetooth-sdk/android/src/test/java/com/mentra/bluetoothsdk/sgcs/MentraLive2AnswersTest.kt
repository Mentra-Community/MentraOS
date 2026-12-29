package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.hotspot.GlassesWifiDirect
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.BluetoothSdkException
import com.mentra.bluetoothsdk.PhotoSize
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.Nodes
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.VersionInfoResponseAccumulator
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import java.lang.reflect.Modifier
import java.time.Duration
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/**
 * Mentra Live 2 answers the phone's requests; each answer reaches what the SDK waits for: the
 * settings ack, the LED response and the crash-report ack for the phone's own request, failures
 * included, and the version answer for its request_id.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLive2AnswersTest {
    private val failed = MessageNode.Answer(null, "camera_busy", "Camera is busy")

    @Test fun volumeUsesTheBesReplyWithoutALegacyTimer() {
        val transport = GlassesTransport.shared
        val bes = MessageNode(Nodes.BES, transport.clock)
        val wire = object : MessageLink {
            override val name = GlassesTransport.BLUETOOTH
            override fun isUp() = true
            override fun send(frame: String): Boolean {
                val to = com.mentra.glasses.messages.Envelope.parse(frame).to
                return (if (to == Nodes.BES) bes else transport.messages).receive(frame, this)
            }
        }
        val failures = mutableListOf<String>()
        val levels = mutableListOf<Any?>()
        told { live ->
            transport.setLinks(Nodes.ASG, listOf(wire))
            transport.setLinks(Nodes.BES, listOf(wire))
            bes.setRoutes(Nodes.PHONE, listOf(wire))
            lateinit var read: MessageNode.Request
            bes.handle(MessageType.VOLUME) { read = it }
            live.getGlassesMediaVolume({ levels += it["level"] }, { failures += it })
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(2100))
            assertTrue(failures.isEmpty())
            read.ok(JSONObject().put("volume", 9))
            shadowOf(Looper.getMainLooper()).idle()
            bes.handle(MessageType.SET_VOLUME) { it.fail("invalid", "volume") }
            live.setGlassesMediaVolume(11, { error("expected rejection") }, { failures += it })
        }
        assertEquals(listOf(9), levels)
        assertEquals(listOf("invalid"), failures)
    }

    @Test fun singleImuReadingComesFromItsAnswerOnly() {
        val sample = JSONObject("""{"accel":[1,2,3],"gyro":[4,5,6],"mag":[7,8,9],"quat":[1,0,0,0],"euler":[0,0,0]}""")
        val events = told { live ->
            live.handleImuAnswer(MessageType.IMU_STREAM_START, MessageNode.Answer(JSONObject(), null, null))
            live.handleImuAnswer(MessageType.IMU_SINGLE, failed)
            live.handleImuAnswer(MessageType.IMU_SINGLE, MessageNode.Answer(sample, null, null))
        }.filter { it.first == "imu_data_event" }
        assertEquals(listOf(1.0, 2.0, 3.0), events.single().second["accel"])
    }

    @Test fun mediaCommandsUseRequestsAndRejectTheirOwnOperation() {
        val transport = GlassesTransport.shared
        val asg = MessageNode(Nodes.ASG, transport.clock)
        val wire = object : MessageLink {
            override val name = GlassesTransport.BLUETOOTH
            override fun isUp() = true
            override fun send(frame: String): Boolean {
                val to = com.mentra.glasses.messages.Envelope.parse(frame).to
                return (if (to == Nodes.ASG) asg else transport.messages).receive(frame, this)
            }
        }
        val rejected = mutableListOf<String>()
        val types = listOf(MessageType.TAKE_PHOTO, MessageType.START_VIDEO_RECORDING, MessageType.START_STREAM)
        told { live ->
            transport.setLinks(Nodes.ASG, listOf(wire))
            asg.setRoutes(Nodes.PHONE, listOf(wire))
            for (type in types) {
                asg.handle(type) {
                    assertEquals(false, it.body.has("type"))
                    assertEquals("one", it.body.getString("requestId"))
                    it.fail("busy_$type", "Busy")
                }
                live.sendCommand({ rejected += (it as BluetoothSdkException).code }) {
                    live.sendJson(JSONObject().put("type", type).put("requestId", "one"), true)
                }
            }
            // A value the glasses can't do reaches them as given, for them to refuse.
            asg.handle(MessageType.CAMERA_WARM_UP) { it.fail("invalid_parameters", "durationMs ${it.body.get("durationMs")}") }
            live.sendCommand({ rejected += (it as BluetoothSdkException).message.orEmpty() }) {
                live.warmUpCamera("one", PhotoSize.AUTO, exposureTimeNs = null, durationMs = 0)
            }
        }
        assertEquals(types.map { "busy_$it" } + "durationMs 0", rejected)
    }

    @Test fun `a failed setting is a settings_ack error for its request`() {
        val told = told { live ->
            call(live, "emitSettingsAnswer", "camera_fov", JSONObject().put("request_id", "settings-1"), failed)
            // A BES touch gesture setting it refused is a failure too.
            call(live, "emitSettingsAnswer", MessageType.TOUCH_GESTURE_DEFAULT,
                JSONObject().put("request_id", "settings-2"), MessageNode.Answer(null, "invalid", "invalid"))
            // An ok for a setting sent with no request_id: no one waits.
            call(live, "emitSettingsAnswer", "button_photo", JSONObject(), MessageNode.Answer(JSONObject(), null, null))
        }
        val acks = told.filter { it.first == "settings_ack" }.map { it.second }
        assertEquals(2, acks.size)
        assertEquals("settings-1", acks[0]["requestId"])
        assertEquals("error", acks[0]["status"])
        assertEquals("camera_busy", acks[0]["errorCode"])
        assertEquals("camera_fov", acks[0]["setting"])
        assertEquals("error", acks[1]["status"])
    }

    @Test fun `the LED and crash-report answers reach their waiters`() {
        val told = told { live ->
            call(live, "emitRgbLedAnswer", JSONObject().put("requestId", "led-1"), failed)
            call(live, "emitBesCrashReportedAck",
                JSONObject().put("incidentKey", "k1").put("reportId", "rep_1"),
                MessageNode.Answer(null, "unknown_incident", "unknown"))
        }.toMap()
        assertEquals("led-1", told.getValue("rgb_led_control_response")["requestId"])
        assertEquals("error", told.getValue("rgb_led_control_response")["state"])
        assertEquals("Camera is busy", told.getValue("rgb_led_control_response")["errorMessage"])
        val ack = told.getValue("bes_crash_reported_ack")
        assertEquals("k1", ack["incidentKey"])
        assertEquals(false, ack["ok"])
        assertEquals("unknown_incident", ack["error"])
    }

    @Test fun `the version answer completes its request and names the Wi-Fi protocol`() {
        var wifiDirect: Int? = null
        var hotspotOta: Any? = null
        val told = told { live ->
            live.processMentraLive2Version(JSONObject().put("asg", "52").put("bes", "3.5.0.12").put("system", "1"))
            // Read before the glasses disconnect, which clears them.
            wifiDirect = GlassesWifiDirect.version
            hotspotOta = DeviceStore.get("glasses", "hotspotOtaVersion")
        }.toMap()
        val info = told.getValue("version_info")
        assertEquals(null, info[VersionInfoResponseAccumulator.RESPONSE_REQUEST_ID_KEY])
        assertEquals(null, info["wifiForgetResultVersion"])
        // The system version goes where the update check reads it.
        assertEquals("1", info["mtkFirmwareVersion"])
        assertEquals("1", DeviceStore.get("glasses", "mtkFirmwareVersion"))
        // What every Live 2 client supports, for the update transfer's Wi-Fi link.
        assertEquals(1, wifiDirect)
        assertEquals(1, hotspotOta)
        assertEquals(null, info["savedWifiNetworksVersion"])
        assertTrue((info["versionInfoType"] as String) == "version_info")
    }

    @Test fun `LAN support alone identifies current Live 2 radio requests and Direct stays built in`() {
        told { live ->
            live.processMentraLive2Version(JSONObject().put("wifi_lan_version", 1))
            assertEquals(1, GlassesWifiDirect.version)
            assertTrue(GlassesWifiDirect.lan)
            assertEquals(GlassesWifiDirect.Protocol.REQUESTS, GlassesWifiDirect.protocol)
        }
    }

    @Test fun `the version answer gives the glasses' identity`() {
        told { live ->
            live.processMentraLive2Version(JSONObject().put("asg", "52").put("bes", "3.6.0.441")
                .put("system", "306003860").put("serial", "PMT65KM14X0003")
                .put("bluetooth_mac", "F0:74:E4:92:A3:34").put("wifi_mac", "F0:74:E4:92:A2:6C"))
            assertEquals("PMT65KM14X0003", DeviceStore.get("glasses", "serialNumber"))
            assertEquals("F0:74:E4:92:A3:34", DeviceStore.get("glasses", "bluetoothMacAddress"))
            assertEquals("F0:74:E4:92:A2:6C", DeviceStore.get("glasses", "wifiMacAddress"))
            // A field the glasses don't know yet leaves the one they gave.
            live.processMentraLive2Version(JSONObject().put("asg", "52").put("bes", "")
                .put("system", "306003860").put("bluetooth_mac", ""))
            assertEquals("F0:74:E4:92:A3:34", DeviceStore.get("glasses", "bluetoothMacAddress"))
        }
    }

    @Test fun `the BES hello sets the BES version and an empty version answer after it keeps it`() {
        told { live ->
            DeviceStore.apply("glasses", "besFirmwareVersion", "")
            hello(live, "3.6.0.441")
            assertEquals("3.6.0.441", DeviceStore.get("glasses", "besFirmwareVersion"))
            // ASG 439, in the PVT flashing package, answers with no BES version.
            live.processMentraLive2Version(JSONObject().put("asg", "306000439").put("bes", "").put("system", "1"))
            live.processMentraLive2Version(JSONObject().put("asg", "306000439").put("system", "1"))
            // Read before the glasses disconnect, which clears it.
            assertEquals("3.6.0.441", DeviceStore.get("glasses", "besFirmwareVersion"))
        }
    }

    @Test fun `a version answer sets no BES version, and reports the hello's`() {
        val told = told { live ->
            DeviceStore.apply("glasses", "besFirmwareVersion", "")
            live.processMentraLive2Version(JSONObject().put("asg", "52").put("bes", "3.5.0.12").put("system", "1"))
            assertEquals("", DeviceStore.get("glasses", "besFirmwareVersion"))
            hello(live, "3.6.0.441")
            live.processMentraLive2Version(JSONObject().put("asg", "52").put("bes", "3.5.0.12").put("system", "1"))
        }
        assertEquals("3.6.0.441", told.last { it.first == "version_info" }.second["besFirmwareVersion"])
    }

    @Test fun `the BES version lasts the link - a hello before the session is ready stays and a disconnect clears it`() {
        told { live ->
            hello(live, "3.6.0.441")
            call(live, "updateConnectionState", ConnTypes.CONNECTED)
            assertEquals("3.6.0.441", DeviceStore.get("glasses", "besFirmwareVersion"))
            call(live, "updateConnectionState", ConnTypes.DISCONNECTED)
            assertEquals("", DeviceStore.get("glasses", "besFirmwareVersion"))
        }
    }

    private fun hello(live: MentraLiveBase, firmware: String) =
        live.processBesCommand(MessageType.HELLO, JSONObject().put("protocol_version", 1).put("firmware_version", firmware))

    /** [name], private or internal (whose JVM name is mangled), in Mentra Live 2's manager or its base. */
    private fun call(live: MentraLiveBase, name: String, vararg args: Any) {
        generateSequence<Class<*>>(live.javaClass) { it.superclass }
            .flatMap { it.declaredMethods.asSequence() }
            .filterNot { Modifier.isStatic(it.modifiers) } // a lambda's body has its function's name too
            .first { (it.name == name || it.name.startsWith("$name$")) && it.parameterCount == args.size }
            .apply { isAccessible = true }
            .invoke(live, *args)
    }

    private fun told(work: (MentraLive2) -> Unit): List<Pair<String, Map<String, Any?>>> {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive2()
        val told = mutableListOf<Pair<String, Map<String, Any?>>>()
        val sink = Bridge.addEventSink { type, body -> told.add(type to body.toMap()) }
        try {
            work(live)
            shadowOf(Looper.getMainLooper()).idle()
        } finally {
            Bridge.removeEventSink(sink)
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
        return told
    }
}
