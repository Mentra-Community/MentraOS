package com.mentra.bluetoothsdk.besbleota

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/**
 * Expo surface for checking a Mentra Live 2 BES firmware image before it is sent. The image goes
 * to the BES through the glasses transport (`transportSendFile` to `bes-updater`), whose
 * [BesUpdateFileLink] sends and applies it.
 */
class MentraBesBleOtaModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("MentraBesBleOta")

        AsyncFunction("validateImage") { filePath: String ->
            val image = BesBleOtaImage.read(File(filePath.removePrefix("file://")))
            mapOf("size" to image.size, "crc32" to "%08x".format(BesBleOtaProtocol.crc(image)))
        }
    }
}
