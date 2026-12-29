package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import java.time.Duration
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/** The BES's pairing-window messages reach the pairing reader, which tells the app. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLivePairingEventsTest {
    @Test fun `the BES's pairing_mode_ended reaches the app`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive2()
        val told = mutableListOf<String>()
        val sink = Bridge.addEventSink { type, _ -> told.add(type) }
        try {
            val event = MessageNode.Event(
                Nodes.BES,
                MessageType.PAIRING_MODE_ENDED,
                JSONObject().put("reason", "timeout").put("window_id", 3),
                "ble",
            )
            MentraLive2::class.java.getDeclaredMethod("processLiveTwoEvent", MessageNode.Event::class.java)
                .apply { isAccessible = true }
                .invoke(live, event)
            shadowOf(Looper.getMainLooper()).idle()
        } finally {
            Bridge.removeEventSink(sink)
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
        assertTrue(told.contains("pairing_mode_ended"))
    }
}
