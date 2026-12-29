package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.WearState
import com.mentra.bluetoothsdk.WearStore
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.glasses.messages.MessageType
import java.time.Duration
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/**
 * The glasses' wear report becomes the public wear state and settings, and their raw report goes
 * out as internal wear diagnostics only.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLiveWearStateTest {
    @Test fun `a settled report is the wear state, and its confirmed field says Mentra Live 2 takes the timeout`() {
        val told = told { live ->
            live.processBesCommand(
                MessageType.WORN,
                JSONObject().put("on", 1).put("confirmed", 1).put("sensing", 1).put("timeout_ms", 1_200_000),
            )
            assertEquals(WearState.WORN, WearStore.status().state)
            val settings = WearStore.settings()
            assertEquals(1_200_000, settings.unwornPowerOffTimeoutMs)
            assertTrue(settings.supported.unwornPowerOffTimeout)
            live.processBesCommand(MessageType.WORN, JSONObject().put("on", 0).put("confirmed", 1).put("sensing", 1))
            assertEquals(WearState.NOT_WORN, WearStore.status().state)
        }
        val diagnostics = told.filter { it.first == "wear_diagnostics" }.map { it.second }
        assertEquals(2, diagnostics.size)
        assertEquals(true, diagnostics[0]["worn"])
        assertEquals(true, diagnostics[0]["confirmed"])
        assertFalse(told.any { it.first == "wear_state" })
    }

    @Test fun `older firmware is taken at its word and can't take the timeout`() {
        told { live ->
            live.processBesCommand(MessageType.WORN, JSONObject().put("on", 1))
            assertEquals(WearState.WORN, WearStore.status().state)
            assertFalse(WearStore.settings().supported.unwornPowerOffTimeout)
        }
    }

    @Test fun `a sensor that isn't sensing or hasn't settled says unknown`() {
        told { live ->
            live.processBesCommand(MessageType.WORN, JSONObject().put("on", 1).put("confirmed", 1).put("sensing", 0))
            assertEquals(WearState.UNKNOWN, WearStore.status().state)
            live.processBesCommand(MessageType.WORN, JSONObject().put("on", 1).put("confirmed", 0).put("sensing", 1))
            assertEquals(WearState.UNKNOWN, WearStore.status().state)
        }
    }

    @Test fun `the timeout reply reaches its waiter and sets the reported timeout`() {
        val told = told { live ->
            live.processBesCommand(MessageType.UNWORN_POWER_OFF_TIMEOUT, JSONObject().put("ms", 600_000).put("ok", false))
            assertEquals(600_000, WearStore.settings().unwornPowerOffTimeoutMs)
        }
        val reply = told.single { it.first == "unworn_power_off_timeout_result" }.second
        assertEquals(600_000, reply["ms"])
        assertEquals(false, reply["ok"])
    }

    @Test fun `a disconnect forgets the wear state and what the glasses support`() {
        told { live ->
            live.processBesCommand(MessageType.WORN, JSONObject().put("on", 1).put("confirmed", 1).put("sensing", 1).put("timeout_ms", 60_000))
            live.updateConnectionState(ConnTypes.CONNECTED)
            live.updateConnectionState(ConnTypes.DISCONNECTED)
            assertEquals(WearState.UNKNOWN, WearStore.status().state)
            assertTrue((WearStore.status().changedAt ?: 0) > 0)
            assertNull(WearStore.settings().unwornPowerOffTimeoutMs)
            assertFalse(WearStore.settings().supported.unwornPowerOffTimeout)
            assertFalse(WearStore.settings().supported.wearSensor)
        }
    }

    @Test fun `a Mentra Live refusal comes as S 5 with ok false`() {
        val told = told({ MentraLive() }) { live ->
            live.processBesCommand(
                "sr_upto",
                JSONObject().put("C", "sr_upto").put("S", 5).put("B", JSONObject().put("ms", 1_200_000).put("ok", false)),
            )
            assertEquals(1_200_000, WearStore.settings().unwornPowerOffTimeoutMs)
        }
        val reply = told.single { it.first == "unworn_power_off_timeout_result" }.second
        assertEquals(false, reply["ok"])
        assertTrue(WearStore.answersTimeoutSet(reply, 300_000))
    }

    @Test fun `a Mentra Live report with numeric confirmed and sensing is the wear state`() {
        told({ MentraLive() }) { live ->
            live.processBesCommand(
                "sr_wrst",
                JSONObject().put("C", "sr_wrst").put("B", JSONObject().put("on", 1).put("confirmed", 1).put("sensing", 1)),
            )
            assertEquals(WearState.WORN, WearStore.status().state)
            live.processBesCommand(
                "sr_wrst",
                JSONObject().put("C", "sr_wrst").put("B", JSONObject().put("on", 1).put("confirmed", 0).put("sensing", 1)),
            )
            assertEquals(WearState.UNKNOWN, WearStore.status().state)
        }
    }

    @Test fun `only an answer to the set settles it, not a read of the held value`() {
        assertTrue(WearStore.answersTimeoutSet(mapOf("ms" to 300_000, "ok" to true), 300_000))
        assertFalse(WearStore.answersTimeoutSet(mapOf("ms" to 1_200_000, "ok" to true), 300_000))
        assertTrue(WearStore.answersTimeoutSet(mapOf("ms" to 1_200_000, "ok" to false), 300_000))
        assertTrue(WearStore.answersTimeoutSet(mapOf("ok" to false, "code" to "unknown_type"), 300_000))
    }

    private fun told(work: (MentraLiveBase) -> Unit) = told({ MentraLive2() }, work)

    private fun told(make: () -> MentraLiveBase, work: (MentraLiveBase) -> Unit): List<Pair<String, Map<String, Any?>>> {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        WearStore.clear()
        val live = make()
        live.isConnected = true
        val told = mutableListOf<Pair<String, Map<String, Any?>>>()
        val sink = Bridge.addEventSink { type, body -> told.add(type to body.toMap()) }
        try {
            work(live)
            shadowOf(Looper.getMainLooper()).idle()
        } finally {
            Bridge.removeEventSink(sink)
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
            WearStore.clear()
        }
        return told
    }
}
