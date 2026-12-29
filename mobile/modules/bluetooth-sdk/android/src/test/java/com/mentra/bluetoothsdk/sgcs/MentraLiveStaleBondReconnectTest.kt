package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.Intent
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import java.time.Duration
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import org.robolectric.util.ReflectionHelpers

/**
 * Glasses that forgot this phone ask for security once per connection. When Android answers with
 * its old keys and drops its bond on that link, the phone connects to them again once Android has
 * dropped the link, so the new link's security request meets a phone with no bond.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], shadows = [G1PairingTest.ShadowLc3Cpp::class], instrumentedPackages = ["com.mentra.lc3Lib"])
@LooperMode(LooperMode.Mode.PAUSED)
class MentraLiveStaleBondReconnectTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val adapter = BluetoothAdapter.getDefaultAdapter()
    private val target = adapter.getRemoteDevice("AA:BB:CC:DD:EE:FF")

    @Before fun setup() {
        Bridge.initialize(context)
        shadowOf(adapter).setState(BluetoothAdapter.STATE_ON)
        shadowOf(target).setName("MENTRA_LIVE_TEST")
        shadowOf(target).setBondState(BluetoothDevice.BOND_BONDED)
        DeviceStore.set("bluetooth", "device_name", "MENTRA_LIVE_TEST")
        DeviceStore.set("bluetooth", "device_address", target.address)
        DeviceStore.set("bluetooth", "pending_device_name", "MENTRA_LIVE_TEST")
        DeviceStore.set("bluetooth", "pending_device_address", target.address)
    }

    @After fun cleanup() {
        DeviceStore.set("bluetooth", "pending_device_name", "")
        DeviceStore.set("bluetooth", "pending_device_address", "")
        DeviceStore.set("bluetooth", "pending_device_secure_pairing_capable", "")
    }

    @Test fun `a bond Android drops on the link of a secure pair connects again`() {
        assertEquals(1, connectsAfterBondDrop(securePairingTarget = true))
    }

    @Test fun `legacy glasses keep the link when the bond goes`() {
        assertEquals(0, connectsAfterBondDrop(securePairingTarget = false))
    }

    /** How many more GATT connects the manager starts after Android drops the bond. */
    private fun connectsAfterBondDrop(securePairingTarget: Boolean): Long {
        DeviceStore.set("bluetooth", "pending_device_secure_pairing_capable", securePairingTarget)
        val live = MentraLive()
        try {
            live.connectById("MENTRA_LIVE_TEST")
            idle()
            shadowOf(adapter.bluetoothLeScanner).activeScans.single().scanCallback()!!
                    .onScanResult(ScanSettings.CALLBACK_TYPE_ALL_MATCHES, ScanResult(target, legacyMentraLiveScanRecord(), -50, 0))
            idle()
            shadowOf(target).simulateGattConnectionChange(BluetoothGatt.GATT_SUCCESS, BluetoothProfile.STATE_CONNECTED)
            idle()
            val before = gattEpoch(live)

            shadowOf(target).setBondState(BluetoothDevice.BOND_NONE)
            context.sendBroadcast(
                    Intent(BluetoothDevice.ACTION_BOND_STATE_CHANGED)
                            .putExtra(BluetoothDevice.EXTRA_DEVICE, target)
                            .putExtra(BluetoothDevice.EXTRA_BOND_STATE, BluetoothDevice.BOND_NONE)
                            .putExtra(BluetoothDevice.EXTRA_PREVIOUS_BOND_STATE, BluetoothDevice.BOND_BONDED)
            )
            // The phone closes its GATT client; Android then drops the link, and only then does the
            // phone connect again, so the glasses see a new link and ask for security.
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
            context.sendBroadcast(Intent(BluetoothDevice.ACTION_ACL_DISCONNECTED).putExtra(BluetoothDevice.EXTRA_DEVICE, target))
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))

            return gattEpoch(live) - before
        } finally {
            live.destroy()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        }
    }

    private fun gattEpoch(live: MentraLive): Long = ReflectionHelpers.getField(live, "gattEpoch")

    private fun idle() = shadowOf(Looper.getMainLooper()).idle()
}
