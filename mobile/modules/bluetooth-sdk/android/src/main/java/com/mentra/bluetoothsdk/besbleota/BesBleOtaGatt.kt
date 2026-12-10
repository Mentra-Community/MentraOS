package com.mentra.bluetoothsdk.besbleota

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.content.Context
import android.os.Build
import android.os.SystemClock
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.io.Closeable
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

internal const val BES_BLE_OTA_TAG = "BesBleOta"

/**
 * One GATT client on the BES OTA service. It is separate from the SDK's own Mentra Live GATT
 * client: Android shares the LE link between clients of one app, and the SDK never touches the
 * OTA characteristic. All calls run on one worker thread, which serializes the GATT operations.
 */
@SuppressLint("MissingPermission")
internal class BesBleOtaGatt(
    private val context: Context,
    private val device: BluetoothDevice,
) : BesBleOtaLink, Closeable {
    companion object {
        val SERVICE: UUID = UUID.fromString("66666666-6666-6666-6666-666666666666")
        private val CHARACTERISTIC: UUID = UUID.fromString("77777777-7777-7777-7777-777777777777")
        private val CCC: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    }

    private enum class Event { CONNECT, DISCOVER, MTU, SUBSCRIBE, WRITE, DISCONNECT }
    private data class Completion(val event: Event, val status: Int, val mtu: Int = 0)

    private val completions = LinkedBlockingQueue<Completion>()
    private val notifications = LinkedBlockingQueue<ByteArray>()
    private val linkLost = CountDownLatch(1)
    private var pending = byteArrayOf()
    private var gatt: BluetoothGatt? = null
    private var subscribed: BluetoothGattDescriptor? = null
    private lateinit var characteristic: BluetoothGattCharacteristic
    val isConnected: Boolean get() = linkLost.count != 0L
    override var maxWriteSize = 20
        private set

    private val callback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                completions.offer(Completion(Event.CONNECT, status))
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                Log.i(BES_BLE_OTA_TAG, "BLE disconnected status=$status")
                completions.offer(Completion(Event.DISCONNECT, status))
                notifications.offer(byteArrayOf())
                linkLost.countDown()
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            completions.offer(Completion(Event.DISCOVER, status))
        }

        override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
            completions.offer(Completion(Event.MTU, status, mtu))
        }

        override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
            if (descriptor.uuid == CCC) completions.offer(Completion(Event.SUBSCRIBE, status))
        }

        override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
            if (characteristic.uuid == CHARACTERISTIC) completions.offer(Completion(Event.WRITE, status))
        }

        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray) {
            if (characteristic.uuid == CHARACTERISTIC && value.isNotEmpty()) notifications.offer(value.copyOf())
        }

        @Deprecated("Used on Android 12 and earlier")
        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
            @Suppress("DEPRECATION")
            characteristic.value?.let { onCharacteristicChanged(gatt, characteristic, it) }
        }
    }

    fun open() {
        val connection = checkNotNull(device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)) {
            "Android could not create a BLE connection"
        }
        gatt = connection
        await(Event.CONNECT, "connect", 10)
        check(connection.discoverServices()) { "Android could not start GATT service discovery" }
        await(Event.DISCOVER, "service discovery")
        characteristic = checkNotNull(connection.getService(SERVICE)?.getCharacteristic(CHARACTERISTIC)) {
            "These glasses do not offer the BES OTA GATT service (6666/7777)"
        }
        val required = BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_NOTIFY
        check(characteristic.properties and required == required) { "BES OTA characteristic cannot write and notify" }
        check(connection.requestMtu(247)) { "Android could not request a BLE MTU" }
        val mtu = await(Event.MTU, "MTU negotiation").mtu
        maxWriteSize = minOf(mtu - 3, BesBleOtaProtocol.MAX_FRAME_SIZE)
        check(maxWriteSize >= BesBleOtaProtocol.HEADER_SIZE + 92) { "BLE MTU $mtu is too small for the OTA configuration" }
        val descriptor = checkNotNull(characteristic.getDescriptor(CCC)) { "BES OTA characteristic has no notification descriptor" }
        check(connection.setCharacteristicNotification(characteristic, true)) { "Android could not enable OTA notifications" }
        check(writeSubscription(connection, descriptor, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)) {
            "Android could not write the OTA notification descriptor"
        }
        val status = await(Event.SUBSCRIBE, "enable notifications", requireSuccess = false).status
        check(status != 0x80) { "The BES OTA channel is held by another connection (GATT 128). Close other glasses apps and retry." }
        check(status == BluetoothGatt.GATT_SUCCESS) { "Enabling OTA notifications failed (GATT $status)" }
        subscribed = descriptor
        connection.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH)
        Log.i(BES_BLE_OTA_TAG, "BES OTA GATT ready, MTU=$mtu max_write=$maxWriteSize")
    }

    @Suppress("DEPRECATION")
    private fun writeSubscription(connection: BluetoothGatt, descriptor: BluetoothGattDescriptor, value: ByteArray): Boolean =
        if (Build.VERSION.SDK_INT >= 33) {
            connection.writeDescriptor(descriptor, value) == BluetoothStatusCodes.SUCCESS
        } else {
            descriptor.value = value
            connection.writeDescriptor(descriptor)
        }

    private fun await(event: Event, step: String, seconds: Long = 8, requireSuccess: Boolean = true): Completion {
        val deadline = SystemClock.elapsedRealtime() + seconds * 1000
        while (true) {
            val result = completions.poll((deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0), TimeUnit.MILLISECONDS)
            checkNotNull(result) { "Timed out: $step" }
            check(result.event != Event.DISCONNECT) { "BLE disconnected during $step (GATT ${result.status})" }
            if (result.event == event) {
                check(!requireSuccess || result.status == BluetoothGatt.GATT_SUCCESS) { "$step failed (GATT ${result.status})" }
                return result
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun write(command: Int, payload: ByteArray, step: String) {
        val bytes = BesBleOtaProtocol.frame(command, payload)
        check(bytes.size <= maxWriteSize) { "$step is larger than one BLE write" }
        val connection = checkNotNull(gatt)
        val mode = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        val queued = if (Build.VERSION.SDK_INT >= 33) {
            connection.writeCharacteristic(characteristic, bytes, mode) == BluetoothStatusCodes.SUCCESS
        } else {
            characteristic.writeType = mode
            characteristic.value = bytes
            connection.writeCharacteristic(characteristic)
        }
        check(queued) { "Android could not send $step" }
        await(Event.WRITE, "send $step")
    }

    override fun writeData(payload: ByteArray) = write(0x85, payload, "firmware data")

    override fun exchange(command: Int, expected: Int, payload: ByteArray, step: String): ByteArray {
        val pair = "0x${command.toString(16)}/0x${expected.toString(16)}"
        if (command != 0x82) Log.i(BES_BLE_OTA_TAG, "TX $step $pair")
        write(command, payload, step)
        val header = BesBleOtaProtocol.HEADER_SIZE
        val deadline = SystemClock.elapsedRealtime() + if (command == 0x88) 30_000L else 12_000L
        while (true) {
            if (pending.size >= header) {
                val size = BesBleOtaProtocol.leInt(pending, 1)
                check(size in 0..(BesBleOtaProtocol.MAX_FRAME_SIZE - header)) { "$step: invalid OTA frame length" }
                if (pending.size >= size + header) {
                    val kind = pending[0].toInt() and 255
                    val data = pending.copyOfRange(header, size + header)
                    pending = pending.copyOfRange(size + header, pending.size)
                    if (kind == 0x8b) continue
                    if (command != 0x82 || kind != expected) {
                        Log.i(BES_BLE_OTA_TAG, "RX $step 0x${kind.toString(16)} ${data.joinToString(" ") { "%02x".format(it) }}")
                    }
                    check(kind == expected) { "$step: got 0x${kind.toString(16)} (status ${data.firstOrNull()?.toUByte() ?: "none"})" }
                    return data
                }
            }
            val remaining = deadline - SystemClock.elapsedRealtime()
            check(remaining > 0) { "$step: timed out waiting for the BES ($pair)" }
            val next = notifications.poll(remaining, TimeUnit.MILLISECONDS)
            checkNotNull(next) { "$step: timed out waiting for the BES ($pair)" }
            check(next.isNotEmpty()) { "$step: BLE disconnected before the BES replied" }
            pending += next
        }
    }

    fun awaitDisconnect(seconds: Long): Boolean = linkLost.await(seconds, TimeUnit.SECONDS)

    override fun close() {
        val current = gatt ?: return
        gatt = null
        val descriptor = subscribed
        subscribed = null
        try {
            if (descriptor != null && isConnected) {
                // The LE link can outlive this client: release the BES OTA datapath first.
                runCatching {
                    check(writeSubscription(current, descriptor, BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE))
                    await(Event.SUBSCRIBE, "release notifications", 3)
                }.onFailure { Log.w(BES_BLE_OTA_TAG, "Could not release the OTA notifications before closing", it) }
            }
            current.disconnect()
            linkLost.await(2, TimeUnit.SECONDS)
        } finally {
            current.close()
        }
    }
}
