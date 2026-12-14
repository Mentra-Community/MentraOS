package com.mentra.bluetoothsdk.besbleota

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
 * `update_ota.bin` to the BES2700 over the connected glasses' BES update channel, which ends at
 * the BES, without the glasses' Android side.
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

        AsyncFunction("install") { filePath: String, promise: Promise ->
            if (!running.compareAndSet(false, true)) {
                promise.reject("bes_ble_ota_busy", "A BES BLE OTA is already running", null)
                return@AsyncFunction
            }
            worker.execute {
                try {
                    promise.resolve(install(filePath))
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

    private fun install(filePath: String): Map<String, Any> {
        val context = checkNotNull(appContext.reactContext?.applicationContext) { "No Android context" }
        emit("validating", 0, 0, "Checking $filePath")
        val image = BesBleOtaImage.read(File(filePath.removePrefix("file://")))
        val sgc = if (DeviceManager.isInitialized()) DeviceManager.getInstance().sgc else null
        val live = sgc as? MentraLive ?: error("No Mentra Live glasses are connected")

        val wakeLock = context.getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Mentra:BesBleOta")
        wakeLock?.acquire(20 * 60 * 1000L)
        try {
            emit("connecting", 0, image.size, "Opening the BES update channel")
            live.openBesUpdateChannel().use { channel ->
                val session = BesBleOtaSession(BesBleOtaChannelLink(channel))
                session.transfer(image) { sent, total ->
                    emit("transferring", sent, total, "Segment verified at $sent of $total bytes")
                }
                emit("applying", image.size, image.size, "Whole image verified, applying")
                try {
                    session.apply()
                } catch (failure: Exception) {
                    if (channel.isConnected) throw failure
                    // The BES can reboot before its Apply reply reaches us.
                    Log.w(BES_BLE_OTA_TAG, "BLE dropped before the Apply reply arrived", failure)
                    emit("rebooting", image.size, image.size, "Apply reply not seen; check the version after the reboot")
                    return result(image, applyConfirmed = false, disconnected = true)
                }
                emit("rebooting", image.size, image.size, "BES confirmed Apply, waiting for it to reboot")
                val disconnected = channel.awaitLinkLost(40_000)
                emit("done", image.size, image.size, if (disconnected) "BES rebooted" else "BES confirmed Apply but kept the link")
                return result(image, applyConfirmed = true, disconnected = disconnected)
            }
        } finally {
            if (wakeLock?.isHeld == true) wakeLock.release()
        }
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
