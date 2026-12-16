package com.mentra.bluetoothsdk.sgcs

import java.nio.charset.StandardCharsets
import org.json.JSONObject

/** Decisions about the incident logs Mentra Live relays over Bluetooth. */
internal object MentraLiveIncidentPolicy {
    // Longer than the glasses' bounded relay of one report (BES logs, two file transfers,
    // the phone POST), so an unreleased name cannot be reused while its report is in flight.
    const val INCIDENT_RELAY_OWNERSHIP_MS = 10 * 60_000L

    /**
     * True when a relay name reserved by [ownerIncidentId] at [ownerReservedAtMs] still belongs to
     * that report, so [incidentId] must not take it at [nowMs].
     */
    fun relayBusy(ownerIncidentId: String, ownerReservedAtMs: Long, incidentId: String, nowMs: Long): Boolean =
            ownerIncidentId != incidentId && nowMs - ownerReservedAtMs < INCIDENT_RELAY_OWNERSHIP_MS

    /** Who a Core access token speaks for, or null if it isn't a readable token. */
    fun coreTokenOwner(token: String?): String? {
        return try {
            val payload = token?.split(".")?.getOrNull(1) ?: return null
            val decoded = android.util.Base64.decode(
                    payload, android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP)
            val claims = JSONObject(String(decoded, StandardCharsets.UTF_8))
            claims.optString("iss") + "|" + claims.optString("sub")
        } catch (e: Exception) {
            null
        }
    }

    /** The on-disk name a held BES log is stored under. */
    fun besHeldFileName(incidentId: String): String =
            incidentId.replace(Regex("[^A-Za-z0-9._-]"), "_") + ".json"
}
