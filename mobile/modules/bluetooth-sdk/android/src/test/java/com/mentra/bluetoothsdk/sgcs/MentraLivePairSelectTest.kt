package com.mentra.bluetoothsdk.sgcs

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.Nodes
import com.mentra.bluetoothsdk.transport.GlassesTransport
import java.nio.charset.StandardCharsets
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/**
 * Each Mentra Live model selects the glasses for pairing in its own way, and the advertised model
 * picks the manager, whatever glasses were connected last.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLivePairSelectTest {
    private class FakeLink : MessageLink {
        override val name = GlassesTransport.BLUETOOTH
        val sent = mutableListOf<String>()

        override fun isUp() = true

        override fun send(frame: String): Boolean {
            sent += frame
            return true
        }
    }

    @Test fun `Mentra Live selects with its JSON pair_select`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        try {
            MentraLiveBase::class.java.getDeclaredField("isConnected").apply { isAccessible = true }.setBoolean(live, true)

            live.sendPairSelect()

            val queued = live.sendQueue.snapshot().map { String(it.payload.data, StandardCharsets.UTF_8) }
            assertTrue(queued.toString(), queued.any { "pair_select" in it })
        } finally {
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }

    /** The BES takes `pair` only on the message channel: a JSON pair_select on GATT is never read. */
    @Test fun `Mentra Live 2 selects with pair to the BES`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive2()
        val channel = FakeLink()
        val transport = GlassesTransport.shared
        try {
            transport.setLinks(Nodes.BES, listOf(channel))

            live.sendPairSelect()
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(1, channel.sent.size)
            assertTrue(channel.sent.single(), "\"type\":\"pair\"" in channel.sent.single())
            assertTrue(live.sendQueue.snapshot().isEmpty())
        } finally {
            live.destroy()
            transport.setLinks(Nodes.BES, emptyList())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }

    @Test fun `the advertised model picks the manager whatever was connected last`() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val saved = DeviceStore.get("glasses", "deviceModel")
        val manager = DeviceManager(initializeHardware = false)
        try {
            for (model in listOf(DeviceTypes.LIVE, DeviceTypes.LIVE_2, DeviceTypes.LIVE)) {
                manager.initSGC(model)
                assertEquals(model, manager.sgc?.type)
                assertEquals(model == DeviceTypes.LIVE_2, manager.sgc is MentraLive2)
                assertEquals(model, DeviceStore.get("glasses", "deviceModel"))
            }
        } finally {
            manager.sgc?.cleanup()
            manager.sgc = null
            DeviceStore.set("glasses", "deviceModel", saved ?: "")
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }
}
