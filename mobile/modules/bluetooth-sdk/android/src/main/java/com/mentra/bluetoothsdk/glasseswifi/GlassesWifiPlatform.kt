package com.mentra.bluetoothsdk.glasseswifi

/**
 * What the glasses Wi-Fi service needs from the phone and the glasses: their hotspot command,
 * the phone's joins and its network state. The SDK's own implementation is
 * [AndroidGlassesWifiPlatform]; the shared test cases use a scripted one.
 */
interface GlassesWifiPlatform {
    /** The glasses' answer to a hotspot command. */
    data class Hotspot(
        val state: String,
        val ssid: String? = null,
        val password: String? = null,
        val localIp: String? = null,
        val frequency: Int? = null,
    ) {
        val enabled: Boolean get() = state == "enabled"
    }

    data class LinkChoice(val kind: GlassesWifiKind, val reason: String, val updateOnly: Boolean = false)

    data class DirectJoin(val ssid: String, val localAddress: String?, val gateway: String?)

    data class GlassesLink(val connected: Boolean, val ready: Boolean)

    /** Whether the permission every join needs is granted (Nearby devices, or location before Android 13). */
    suspend fun wifiPermissionGranted(): Boolean

    /** Whether the phone's Wi-Fi is on: with it off, the phone can join neither of the glasses' networks. */
    suspend fun phoneWifiEnabled(): Boolean

    /** Wi-Fi Direct when the glasses advertise it and the phone can hold a group, else their hotspot. */
    suspend fun chooseLink(): LinkChoice

    /** Probe the paired glasses on the current Wi-Fi. Null means unavailable and cleaned up.
     * A denial or cancellation must throw so that the service does not start a hotspot. */
    suspend fun tryLan(purpose: GlassesWifiPurpose): GlassesWifiBinding? = null

    /** Whether the OS reports the phone's own internet now: a validated default network. */
    suspend fun phoneHasInternet(): Boolean

    /**
     * Whether joining the glasses' hotspot now would leave the phone with no internet: its internet
     * rides the Wi-Fi the join takes over, and nothing else (mobile data, a cable) can carry it.
     */
    suspend fun hotspotLeavesNoInternet(): Boolean

    /** Whether it does within [timeoutMs]; at once when it already does. */
    suspend fun awaitPhoneInternet(timeoutMs: Long): Boolean

    /** Sends the glasses a hotspot command. A failure carries the SDK's code as a [CodedError]. */
    suspend fun setHotspot(enabled: Boolean): Hotspot

    /** Joins the glasses' hotspot; returns the phone's address on it, when the platform reports it. */
    suspend fun joinHotspot(
        ssid: String,
        password: String,
        gateway: String?,
        frequency: Int?,
        purpose: GlassesWifiPurpose,
        onPermissionRequired: (String) -> Unit,
    ): String?

    /** Asks the glasses for their Wi-Fi Direct group over Bluetooth and joins it. */
    suspend fun joinWifiDirect(purpose: GlassesWifiPurpose): DirectJoin

    /** Leaves whatever the phone joined, or stops a join in progress. Leaving a group also removes it. */
    suspend fun leave()

    /** The glasses' Bluetooth connection now. */
    fun glassesLink(): GlassesLink
}
