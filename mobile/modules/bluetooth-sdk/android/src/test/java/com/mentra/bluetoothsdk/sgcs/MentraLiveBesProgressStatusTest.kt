package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.utils.DeviceTypes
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
 * The BES reports its own burn over `sr_adota`. On Mentra Live 1 the glasses run the update, and
 * that report is its status. On Mentra Live 2 the phone burns the BES over GATT and ends that leg
 * on the burn's own result, so the report must not become a second update status.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLiveBesProgressStatusTest {
    private val finished = JSONObject().put("C", "sr_adota").put("B", JSONObject().put("type", "success").put("progress", 100))

    @Test fun `Live 1 turns the BES's report into the update status`() {
        val statuses = otaStatuses(live2 = false, finished)
        assertEquals(1, statuses.size)
        assertEquals("bes", statuses[0]["step_type"])
        assertEquals("step_complete", statuses[0]["status"])
    }

    @Test fun `Live 2 sends no update status from the BES's report`() {
        assertTrue(otaStatuses(live2 = true, finished).isEmpty())
    }

    private fun otaStatuses(live2: Boolean, message: JSONObject): List<Map<String, Any?>> {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        // Mentra Live 2 is the one whose advertisement said so.
        DeviceStore.apply("glasses", "deviceModel", if (live2) DeviceTypes.LIVE_2 else DeviceTypes.LIVE)
        val statuses = mutableListOf<Map<String, Any?>>()
        val sink = Bridge.addEventSink { type, body -> if (type == "ota_status") statuses.add(body.toMap()) }
        try {
            MentraLive::class.java.getDeclaredMethod("processJsonMessage", JSONObject::class.java)
                .apply { isAccessible = true }
                .invoke(live, message)
            shadowOf(Looper.getMainLooper()).idle()
        } finally {
            Bridge.removeEventSink(sink)
            live.destroy()
            DeviceStore.remove("glasses", "deviceModel")
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
        return statuses
    }
}
