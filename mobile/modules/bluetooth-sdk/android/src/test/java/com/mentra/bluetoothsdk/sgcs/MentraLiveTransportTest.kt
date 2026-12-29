package com.mentra.bluetoothsdk.sgcs

import android.os.Handler
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.bluetoothsdk.utils.K900ProtocolUtils
import com.mentra.glasses.messages.FileRecords
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.Nodes
import java.security.MessageDigest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

/** Mentra Live's glasses transport: its route lists, and its Bluetooth files into the one receiver. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLiveTransportTest {
    private fun withLive(body: (MentraLive) -> Unit) {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        val live = MentraLive()
        try { body(live) } finally { live.destroy() }
    }

    private fun linkNames(field: String): List<String> {
        val map = GlassesTransport::class.java.getDeclaredField(field).apply { isAccessible = true }
            .get(GlassesTransport.shared) as Map<*, *>
        return (map[Nodes.ASG] as List<*>).map {
            when (it) {
                is MessageLink -> it.name
                is GlassesTransport.FileLink -> it.name
                else -> error("not a link: $it")
            }
        }
    }

    @Test fun `messages go over Bluetooth then Wi-Fi, files to the glasses over Wi-Fi only`() = withLive {
        assertEquals(listOf(GlassesTransport.BLUETOOTH, GlassesTransport.WIFI), linkNames("links"))
        assertEquals(listOf(GlassesTransport.WIFI), linkNames("fileLinks"))
    }

    @Test fun `a file's K900 packets arrive through the transport's receiver, after one cut off`() = withLive { live ->
        val data = ByteArray(2000) { it.toByte() }
        val sha256 = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
        var received: Pair<String, ByteArray>? = null
        GlassesTransport.shared.incomingFiles.onFile = { name, file, _ ->
            received = name to file.readBytes()
            true
        }

        // The file's records are its K900 file's content; each file has a K900 name of its own.
        fun packets(id: String): List<ByteArray> {
            val stream = FileRecords.header(id, "photo/r1", data.size.toLong(), sha256) + FileRecords.data(data, data.size)
            return stream.toList().chunked(800).mapIndexed { index, chunk ->
                K900ProtocolUtils.packFilePacket(chunk.toByteArray(), index, chunk.size, stream.size, id, 0, 0x31)
            }
        }
        val whole = packets("f2")
        // The second packet comes twice: the repeat is dropped.
        (packets("f1").take(2) + whole.take(2) + whole.drop(1)).forEach { live.processFilePacketData(it) }
        val handler = MentraLiveBase::class.java.getDeclaredField("fileProcessingHandler")
            .apply { isAccessible = true }.get(live) as Handler
        shadowOf(handler.looper).idle()

        assertEquals("photo/r1", received?.first)
        assertArrayEquals(data, received?.second)
    }
}
