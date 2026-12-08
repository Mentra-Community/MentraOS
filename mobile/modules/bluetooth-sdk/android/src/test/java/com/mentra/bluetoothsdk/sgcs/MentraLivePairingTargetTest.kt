package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLivePairingTargetTest {
    @Before fun setup() {
        Bridge.initialize(ApplicationProvider.getApplicationContext())
        shadowOf(BluetoothAdapter.getDefaultAdapter()).setState(BluetoothAdapter.STATE_ON)
        DeviceStore.set("bluetooth", "pending_device_name", "MENTRA_LIVE_NEW")
    }

    @Test fun `name-only selection scans by name and never connects the previous Live`() {
        assertTarget("MENTRA_LIVE_OLD", "00:00:00:00:00:01", "", filteredAddress = null)
    }

    @Test fun `normal pairing listens for and connects the pending Live address`() {
        assertTarget("MENTRA_LIVE_OLD", "00:00:00:00:00:01", "00:00:00:00:00:02", filteredAddress = "00:00:00:00:00:02")
    }

    @Test fun `normal saved Live reconnect listens for the matching address`() {
        assertTarget("MENTRA_LIVE_NEW", "00:00:00:00:00:02", "", filteredAddress = "00:00:00:00:00:02")
    }

    private fun assertTarget(savedName: String, savedAddress: String, pendingAddress: String, filteredAddress: String?) {
        DeviceStore.set("bluetooth", "device_name", savedName)
        DeviceStore.set("bluetooth", "device_address", savedAddress)
        DeviceStore.set("bluetooth", "pending_device_address", pendingAddress)
        val adapter = BluetoothAdapter.getDefaultAdapter()
        val old = adapter.getRemoteDevice("00:00:00:00:00:01")
        val selected = adapter.getRemoteDevice("00:00:00:00:00:02")
        shadowOf(old).setName("MENTRA_LIVE_OLD")
        shadowOf(selected).setName("MENTRA_LIVE_NEW")
        val live = MentraLive()
        try {
            live.connectById("MENTRA_LIVE_NEW")
            shadowOf(Looper.getMainLooper()).idle()
            // Connect listens for the target; nothing connects before it advertises.
            val scans = shadowOf(adapter.bluetoothLeScanner).activeScans
            assertEquals(1, scans.size)
            assertEquals(filteredAddress, scans.single().scanFilters().singleOrNull()?.deviceAddress)
            assertTrue(shadowOf(selected).bluetoothGatts.isEmpty())

            // Only the selected glasses' advertisement connects.
            val callback = scans.single().scanCallback()!!
            advertise(callback, old)
            assertTrue(shadowOf(old).bluetoothGatts.isEmpty())
            advertise(callback, selected)
            assertEquals(1, shadowOf(selected).bluetoothGatts.size)
            assertEquals(savedName, DeviceStore.get("bluetooth", "device_name"))
        } finally {
            live.destroy()
            // Robolectric does not deliver the disconnect callback automatically.
            // Complete the production teardown timeout before another test connects.
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }

    private fun advertise(callback: android.bluetooth.le.ScanCallback, device: BluetoothDevice) {
        callback.onScanResult(ScanSettings.CALLBACK_TYPE_ALL_MATCHES, ScanResult(device, legacyMentraLiveScanRecord(), -50, 0))
        shadowOf(Looper.getMainLooper()).idle()
    }
}
