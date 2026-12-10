package com.mentra.bluetoothsdk.besbleota

import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.content.Context
import android.os.PowerManager
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.sgcs.MentraLive
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Expo surface for the Mentra Live 2 BES firmware update over BLE: the phone sends
 * `update_ota.bin` straight to the BES2700's OTA GATT service, without the glasses' Android side.
 *
 * Progress arrives as `besBleOtaProgress` events. `install` resolves once the BES has confirmed
 * Apply (and, when it can be seen, dropped the link to reboot), and rejects on any failure. The
 * update does not compare versions: it installs the image it is given.
 */
class MentraBesBleOtaModule : Module() {
    private val worker = Executors.newSingleThreadExecutor()
    private val running = AtomicBoolean(false)

    override fun definition() = ModuleDefinition {
        Name("MentraBesBleOta")

        Events("besBleOtaProgress")

        AsyncFunction("validateImage") { filePath: String ->
            val image = BesBleOtaImage.read(File(filePath.removePrefix("file://")))
            mapOf("size" to image.size, "crc32" to "%08x".format(BesBleOtaProtocol.crc(image)))
        }

        Function("isInstalling") { running.get() }

        AsyncFunction("install") { address: String, filePath: String, promise: Promise ->
            if (!running.compareAndSet(false, true)) {
                promise.reject("bes_ble_ota_busy", "A BES BLE OTA is already running", null)
                return@AsyncFunction
            }
            worker.execute {
                try {
                    promise.resolve(install(address, filePath))
                } catch (failure: Throwable) {
                    Log.e(BES_BLE_OTA_TAG, "BES BLE OTA failed", failure)
                    emit("failed", 0, 0, failure.message ?: failure::class.java.simpleName)
                    promise.reject("bes_ble_ota_failed", failure.message ?: "BES BLE OTA failed", failure)
                } finally {
                    running.set(false)
                }
            }
        }

        OnDestroy { worker.shutdownNow() }
    }

    private fun install(address: String, filePath: String): Map<String, Any> {
        val context = checkNotNull(appContext.reactContext?.applicationContext) { "No Android context" }
        emit("validating", 0, 0, "Checking $filePath")
        val image = BesBleOtaImage.read(File(filePath.removePrefix("file://")))
        // A blank address means the Mentra Live glasses the SDK is connected to right now.
        val target = address.trim().ifEmpty { connectedGlassesAddress() }.uppercase()
        check(BluetoothAdapter.checkBluetoothAddress(target)) { "Invalid Bluetooth address: $target" }
        val adapter = checkNotNull(context.getSystemService(BluetoothManager::class.java)?.adapter) { "Bluetooth is not available" }
        check(adapter.isEnabled) { "Bluetooth is off" }
        val device = adapter.getRemoteDevice(target)

        val wakeLock = context.getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Mentra:BesBleOta")
        wakeLock?.acquire(20 * 60 * 1000L)
        try {
            BesBleOtaGatt(context, device).use { gatt ->
                emit("connecting", 0, image.size, "Connecting to the BES OTA service")
                gatt.open()
                val session = BesBleOtaSession(gatt)
                session.transfer(image) { sent, total ->
                    emit("transferring", sent, total, "Segment verified at $sent of $total bytes")
                }
                emit("applying", image.size, image.size, "Whole image verified, applying")
                try {
                    session.apply()
                } catch (failure: Exception) {
                    if (gatt.isConnected) throw failure
                    // The BES can reboot before its Apply reply reaches us.
                    Log.w(BES_BLE_OTA_TAG, "BLE dropped before the Apply reply arrived", failure)
                    emit("rebooting", image.size, image.size, "Apply reply not seen; check the version after the reboot")
                    return result(image, applyConfirmed = false, disconnected = true)
                }
                emit("rebooting", image.size, image.size, "BES confirmed Apply, waiting for it to reboot")
                val disconnected = gatt.awaitDisconnect(40)
                emit("done", image.size, image.size, if (disconnected) "BES rebooted" else "BES confirmed Apply but kept the link")
                return result(image, applyConfirmed = true, disconnected = disconnected)
            }
        } finally {
            if (wakeLock?.isHeld == true) wakeLock.release()
        }
    }

    private fun connectedGlassesAddress(): String {
        val sgc = if (DeviceManager.isInitialized()) DeviceManager.getInstance().sgc else null
        val live = sgc as? MentraLive ?: error("No Mentra Live glasses are connected")
        return live.connectedBleAddress ?: error("The connected glasses have no BLE address yet")
    }

    private fun result(image: ByteArray, applyConfirmed: Boolean, disconnected: Boolean) = mapOf(
        "size" to image.size,
        "crc32" to "%08x".format(BesBleOtaProtocol.crc(image)),
        "applyConfirmed" to applyConfirmed,
        "disconnected" to disconnected,
    )

    private fun emit(phase: String, sent: Int, total: Int, message: String) {
        Log.i(BES_BLE_OTA_TAG, "$phase $sent/$total $message")
        sendEvent("besBleOtaProgress", mapOf("phase" to phase, "sent" to sent, "total" to total, "message" to message))
    }
}
