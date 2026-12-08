package com.mentra.bluetoothsdk.utils

object DeviceTypes {
    const val SIMULATED = "Simulated Glasses"
    const val G1 = "Even Realities G1"
    const val NEX = "Mentra Display"
    const val MACH1 = "Mentra Mach1"
    const val LIVE = "Mentra Live"
    const val LIVE_2 = "Mentra Live 2"
    /**
     * A Mentra product this app build does not implement. It is listed so the person can update
     * the app. It is not a pairable model and it is not in [ALL].
     */
    const val UNSUPPORTED = "Unsupported Mentra"
    const val Z100 = "Vuzix Z100"
    const val FRAME = "Brilliant Frame"
    const val G2 = "Even Realities G2"
    const val NIMO = "NIMO"
    const val AR99 = "AR99"
    val ALL = arrayOf(SIMULATED, G1, G2, MACH1, LIVE, LIVE_2, Z100, FRAME, NEX, NIMO, AR99)

    /** Mentra Live and Mentra Live 2 share MentraLive: one Bluetooth implementation for both. */
    @JvmStatic
    fun isMentraLive(type: String?): Boolean = type == LIVE || type == LIVE_2
}

object ControllerTypes {
    const val R1 = "Even Realities R1"
    val ALL = arrayOf(R1)
}

object ConnTypes {
    const val CONNECTING = "CONNECTING"
    const val CONNECTED = "CONNECTED"
    const val DISCONNECTED = "DISCONNECTED"
    const val SCANNING = "SCANNING"
    const val BONDING = "BONDING"
}

object MicTypes {
    const val PHONE_INTERNAL = "phone"
    const val GLASSES_CUSTOM = "glasses"
    const val BLUETOOTH_CLASSIC = "bluetoothClassic"
    const val BLUETOOTH = "bluetooth"
    val ALL = arrayOf(PHONE_INTERNAL, GLASSES_CUSTOM, BLUETOOTH_CLASSIC, BLUETOOTH)
}

// convert to kotlin:
object MicMap {
    val map: Map<String, List<String>> = mapOf(
        "auto" to listOf(MicTypes.GLASSES_CUSTOM, MicTypes.PHONE_INTERNAL, MicTypes.BLUETOOTH, MicTypes.BLUETOOTH_CLASSIC),
        "glasses" to listOf(MicTypes.GLASSES_CUSTOM),
        "phone" to listOf(MicTypes.PHONE_INTERNAL, MicTypes.GLASSES_CUSTOM),
        "bluetooth" to listOf(MicTypes.BLUETOOTH, MicTypes.BLUETOOTH_CLASSIC, MicTypes.PHONE_INTERNAL, MicTypes.GLASSES_CUSTOM),
    )
}
