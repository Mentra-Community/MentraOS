package com.mentra.bluetoothsdk.glasseswifi

/** The radio of the glasses Wi-Fi link. */
enum class GlassesWifiKind(val wire: String) {
    HOTSPOT("hotspot"),
    LAN("lan"),
    WIFI_DIRECT("wifi_direct"),
}

/** Who connects to whom over the link: "incoming-server" when the glasses connect to the phone (OTA, video). */
enum class GlassesWifiPurpose(val wire: String) {
    OUTGOING_CLIENT("outgoing-client"),
    INCOMING_SERVER("incoming-server"),
    ;

    companion object {
        fun fromWire(value: String?): GlassesWifiPurpose = entries.firstOrNull { it.wire == value } ?: OUTGOING_CLIENT
    }
}

/** The link as it is up: the glasses' network, and where the glasses and the phone are on it. */
data class GlassesWifiBinding(
    val ssid: String,
    /** The hotspot's password; empty for Wi-Fi Direct and LAN. */
    val password: String,
    /** The glasses' endpoint. On LAN this is a session alias for use through the SDK's network APIs. */
    val gateway: String,
    /** The phone's address on the link, when the join reports it. */
    val phoneIpv4: String? = null,
    val frequency: Int? = null,
    val kind: GlassesWifiKind = GlassesWifiKind.HOTSPOT,
) {
    fun toMap(): Map<String, Any> =
        buildMap {
            put("ssid", ssid)
            put("password", password)
            put("gateway", gateway)
            phoneIpv4?.let { put("phoneIpv4", it) }
            frequency?.let { put("frequency", it) }
            put("kind", kind.wire)
        }
}

/** What a holder hears about the link it holds. */
sealed class GlassesWifiEvent {
    /** The link went down; it ends at [deadlineAt] (ms, the service's clock) unless the glasses are back. */
    data class Lost(val reason: String, val deadlineAt: Long) : GlassesWifiEvent()

    data class Restored(val binding: GlassesWifiBinding) : GlassesWifiEvent()

    data class Ended(val reason: String) : GlassesWifiEvent()
}

/** Bringing the link up failed: the glasses did not enable it ([Stage.ENABLE]), or the phone did not join it. */
class GlassesWifiException(
    val stage: Stage,
    /** The join's code, e.g. `SOFTAP_UNAVAILABLE`, when it has one. */
    val code: String?,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause) {
    enum class Stage(val wire: String) {
        ENABLE("enable"),
        JOIN("join"),
    }

    companion object {
        fun of(stage: Stage, cause: Throwable): GlassesWifiException =
            cause as? GlassesWifiException
                ?: GlassesWifiException(stage, (cause as? CodedError)?.code, cause.message ?: cause.toString(), cause)
    }
}

/** A failure with a code from below the service: a join or a glasses command. */
open class CodedError(val code: String, message: String) : Exception(message)

/** A hold given back before the link came up, or a bring-up nobody wants any more. */
class GlassesWifiCancelled(message: String = "Glasses Wi-Fi hold cancelled") : Exception(message)

/** A Wi-Fi Direct join that failed while someone held the link, whichever feature it was for. */
data class WifiDirectJoinFailure(val error: GlassesWifiException, val consumers: List<String>)

class GlassesWifiHoldOptions @JvmOverloads constructor(
    /** Who holds it, for logs and failure reports. */
    val consumer: String,
    val purpose: GlassesWifiPurpose = GlassesWifiPurpose.OUTGOING_CLIENT,
    /** Runs once the glasses report their hotspot and before the first join, e.g. an explanation. */
    val beforeJoin: (suspend (ssid: String) -> Unit)? = null,
    /** iOS: the join waited a few seconds for Local Network access, which may have been denied. */
    val onPermissionRequired: ((systemAnswer: String) -> Unit)? = null,
    /** Narration for a consumer that shows its steps. */
    val report: ((line: String) -> Unit)? = null,
    /**
     * Wi-Fi Direct or nothing: never bring up or join the glasses' hotspot for this holder. Glasses
     * that don't advertise Wi-Fi Direct fail the hold with `WIFI_DIRECT_UNAVAILABLE`, so the caller
     * stays on Bluetooth. Honoured while every holder asks for it.
     */
    val wifiDirectOnly: Boolean = false,
    /**
     * This holder needs the phone's own internet while it holds the link (a call, a live stream to
     * the cloud). A bring-up for it never joins the glasses' hotspot when that would leave the
     * phone with no internet at all: it fails with `HOTSPOT_LEAVES_NO_INTERNET` instead.
     */
    val needsPhoneInternet: Boolean = false,
)

/** A hold of the link. */
interface GlassesWifiHold {
    /** The link as it is now; after a loss, the last one until it is restored. */
    val binding: GlassesWifiBinding

    /** Hear the link go down, come back or end. Returns a remover. */
    fun addListener(listener: (GlassesWifiEvent) -> Unit): () -> Unit

    /** The binding once the link is up: now, or when it is restored. Throws when it ends. */
    suspend fun ready(): GlassesWifiBinding

    /** Idempotent. The link goes down [GlassesWifiService.RELEASE_LINGER_MS] after nobody holds it. */
    suspend fun release()
}
