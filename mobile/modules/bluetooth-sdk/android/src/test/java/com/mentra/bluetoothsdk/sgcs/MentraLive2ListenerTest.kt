package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.transport.GlassesTransport
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/** A destroyed Mentra Live 2 stops hearing the shared node's events, so the next one's are handled once. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLive2ListenerTest {
    @Test fun `each Mentra Live 2 gives back its event listener when destroyed`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val before = listeners()
        repeat(3) {
            val live = MentraLive2()
            assertEquals(before + 1, listeners())
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
            assertEquals(before, listeners())
        }
    }

    private fun listeners(): Int {
        val node = GlassesTransport.shared.messages
        val field = node.javaClass.getDeclaredField("eventListeners").apply { isAccessible = true }
        return (field.get(node) as Collection<*>).size
    }
}
