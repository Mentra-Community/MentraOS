package com.mentra.bluetoothsdk.besbleota

import android.content.Context
import android.os.PowerManager
import com.mentra.bluetoothsdk.sgcs.MentraLiveBase
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.io.File
import java.util.concurrent.Executors

/**
 * The transport's file link to the BES updater: Mentra Live 2's BES firmware (`update_ota.bin`)
 * over the BES update channel (GATT 6666/7777) of the glasses' Bluetooth link, which ends at the
 * BES2700 without the glasses' Android side. The image is the update itself, so a file here ends
 * with the BES applying it: the send succeeds once the BES confirmed Apply, or dropped the link to
 * restart before its reply arrived. It installs whatever image it is given.
 */
internal class BesUpdateFileLink(
    private val glasses: MentraLiveBase,
    private val context: () -> Context?,
) : GlassesTransport.FileLink {
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "BesUpdate").apply { isDaemon = true } }

    override val name = GlassesTransport.BES_UPDATE

    override fun isUp() = glasses.besUpdateAvailable()

    override fun carries(file: GlassesTransport.OutgoingFile) = !file.needsFastLink && file.whole

    override fun sendFile(
        endpoint: String,
        file: GlassesTransport.OutgoingFile,
        progress: (Long, Long) -> Unit,
        done: (String?) -> Unit,
    ) {
        worker.execute {
            val error =
                try {
                    install(File(file.path.removePrefix("file://")), progress)
                    null
                } catch (failure: Throwable) {
                    Log.e(BES_BLE_OTA_TAG, "BES update failed", failure)
                    failure.message ?: failure.javaClass.simpleName
                }
            done(error)
        }
    }

    private fun install(path: File, progress: (Long, Long) -> Unit) {
        val image = BesBleOtaImage.read(path)
        val wakeLock =
            context()?.getSystemService(PowerManager::class.java)?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Mentra:BesBleOta")
        wakeLock?.acquire(20 * 60 * 1000L)
        try {
            glasses.openBesUpdateChannel().use { channel ->
                val session = BesBleOtaSession(BesBleOtaChannelLink(channel))
                session.transfer(image) { sent, total ->
                    Log.i(BES_BLE_OTA_TAG, "Segment verified at $sent of $total bytes")
                    progress(sent.toLong(), total.toLong())
                }
                Log.i(BES_BLE_OTA_TAG, "Whole image verified, applying")
                try {
                    session.apply()
                } catch (failure: Exception) {
                    if (channel.isConnected) throw failure
                    // The BES can restart before its Apply reply reaches us.
                    Log.w(BES_BLE_OTA_TAG, "Bluetooth dropped before the Apply reply arrived; the version after the restart tells", failure)
                    return
                }
                val restarted = channel.awaitLinkLost(40_000)
                Log.i(BES_BLE_OTA_TAG, if (restarted) "BES confirmed Apply and restarted" else "BES confirmed Apply but kept the link")
            }
        } finally {
            if (wakeLock?.isHeld == true) wakeLock.release()
        }
    }
}
