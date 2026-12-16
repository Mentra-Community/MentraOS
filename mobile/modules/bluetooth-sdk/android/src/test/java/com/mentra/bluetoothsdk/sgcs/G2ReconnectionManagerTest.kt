package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import com.mentra.bluetoothsdk.Bridge
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@LooperMode(LooperMode.Mode.PAUSED)
class G2ReconnectionManagerTest {
    private val looper get() = shadowOf(Looper.getMainLooper())

    @Before fun setUp() {
        Bridge.initialize(RuntimeEnvironment.getApplication())
    }

    @Test fun `the first reconnect attempt runs at once, then one per interval`() {
        val manager = G2ReconnectionManager(intervalMs = 30_000L)
        var attempts = 0
        manager.start {
            attempts++
            false
        }

        looper.idle()
        assertEquals("an arm that drops must be retried without waiting an interval", 1, attempts)

        looper.idleFor(Duration.ofMillis(29_999))
        assertEquals(1, attempts)
        looper.idleFor(Duration.ofMillis(1))
        assertEquals(2, attempts)
        manager.stop()
    }

    @Test fun `a successful attempt stops the retries`() {
        val manager = G2ReconnectionManager(intervalMs = 30_000L)
        var attempts = 0
        manager.start {
            attempts++
            true
        }

        looper.idle()
        looper.idleFor(Duration.ofMinutes(2))
        assertEquals(1, attempts)
        assertFalse(manager.isRunning)
    }

    @Test fun `stop before the first attempt cancels it`() {
        val manager = G2ReconnectionManager(intervalMs = 30_000L)
        var attempts = 0
        manager.start {
            attempts++
            false
        }
        manager.stop()

        looper.idleFor(Duration.ofMinutes(2))
        assertEquals(0, attempts)
    }
}
