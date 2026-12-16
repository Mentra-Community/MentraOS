package com.mentra.bluetoothsdk.sgcs

/** How Mentra Live names the files it sends: a transfer ID, then an extension. */
internal object MentraLiveFileNames {
    /**
     * The transfer ID a photo or incident relay is tracked under: [fileName] without its last
     * extension. A leading dot is part of the name, not an extension.
     */
    fun baseName(fileName: String): String {
        val dotIndex = fileName.lastIndexOf('.')
        return if (dotIndex > 0) fileName.substring(0, dotIndex) else fileName
    }
}
