package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import org.json.JSONObject

/** Live 2 replies are correlated by the transport. A status event never completes a request. */
internal class Live2Requests(private val transport: GlassesTransport) {
    suspend fun ask(
        type: String,
        body: JSONObject = JSONObject(),
        timeoutMs: Long = 15_000L,
        progress: (JSONObject) -> Unit = {},
    ): JSONObject {
        val answer = transport.request(Nodes.ASG, type, body, timeoutMs = timeoutMs, onProgress = progress)
        if (!answer.ok) throw BluetoothSdkException(answer.code ?: "failed", answer.message ?: "$type failed")
        return answer.body ?: JSONObject()
    }

    suspend fun scan(): List<WifiScanResult> {
        val networks = linkedMapOf<String, WifiScanResult>()
        ask(MessageType.REQUEST_WIFI_SCAN, timeoutMs = 20_000L) { progress ->
            val chunk = progress.optJSONArray("networks_neo") ?: return@ask
            for (index in 0 until chunk.length()) {
                val item = chunk.optJSONObject(index) ?: continue
                val ssid = item.optString("ssid")
                if (ssid.isNotBlank()) networks.putIfAbsent(ssid, WifiScanResult(
                    ssid, item.optBoolean("requiresPassword"), item.optInt("signalStrength", -1),
                    item.optInt("frequency").takeIf { it > 0 },
                ))
            }
        }
        return networks.values.toList()
    }

    suspend fun saved(): SavedWifiNetworksResult {
        val body = ask(MessageType.REQUEST_SAVED_WIFI_NETWORKS)
        val outcome = SavedWifiNetworksOutcome.fromWire(body.optString("outcome")) ?: malformed()
        val names = body.optJSONArray("networks") ?: malformed()
        val networks = List(names.length()) { names.opt(it) as? String ?: malformed() }
        if (outcome != SavedWifiNetworksOutcome.CONFIRMED && networks.isNotEmpty()) malformed()
        return SavedWifiNetworksResult(outcome, networks.filter { it.isNotBlank() }.distinct())
    }

    suspend fun forget(ssid: String): WifiForgetResult {
        val body = ask(MessageType.FORGET_WIFI, JSONObject().put("ssid", ssid))
        val outcome = WifiForgetOutcome.fromWire(body.optString("outcome")) ?: malformed()
        if (body.optString("ssid") != ssid || outcome == WifiForgetOutcome.LEGACY_UNVERIFIED) malformed()
        return WifiForgetResult(ssid, outcome, body.opt("connected") as? Boolean,
            body.opt("current_ssid") as? String, body.opt("local_ip") as? String)
    }

    suspend fun gallery(): GalleryStatusEvent {
        val body = ask(MessageType.QUERY_GALLERY_STATUS)
        val busy = body.opt("camera_busy")
        val reason = (busy as? String)?.trim()?.takeUnless { it.isEmpty() || it.equals("false", true) }
        return GalleryStatusEvent(buildMap {
            put("type", "gallery_status")
            put("photos", body.getInt("photos"))
            put("videos", body.getInt("videos"))
            put("total", body.getInt("total"))
            put("totalSize", body.getLong("total_size"))
            put("hasContent", body.getBoolean("has_content"))
            put("cameraBusy", busy == true || reason != null)
            if (reason != null) put("cameraBusyReason", reason)
        })
    }

    private fun malformed(): Nothing = throw BluetoothSdkException("invalid_response", "Invalid glasses response")
}
