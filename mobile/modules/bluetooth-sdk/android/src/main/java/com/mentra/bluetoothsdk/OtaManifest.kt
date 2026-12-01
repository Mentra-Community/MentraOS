package com.mentra.bluetoothsdk

import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import org.json.JSONObject

internal object OtaManifestDefaults {
    // ASG builds before 39 ignore ota_start.ota_version_url, so SDK checks must
    // use the same legacy production manifest those glasses will install from.
    const val LEGACY_PROD_OTA_VERSION_URL = "https://ota.mentraglass.com/prod_live_version.json"

    fun defaultOtaVersionUrl(): String {
        val manifestUrl = GeneratedReleaseMetadata.OTA_MANIFEST_URL.trim()
        if (manifestUrl.isBlank()) {
            throw BluetoothSdkException(
                "ota_manifest_unconfigured",
                "This source-built Bluetooth SDK has no embedded OTA manifest. Configure one with the debug API.",
            )
        }
        return manifestUrl
    }
}

internal object OtaManifestChecker {
    /**
     * Package the stock Mentra glasses client installs as, and the key every apps-shaped manifest
     * is pinned under. A client reporting any other package is a sideloaded build that this
     * manifest cannot describe.
     */
    internal const val ASG_CLIENT_PACKAGE = "com.mentra.asg_client"

    fun normalizeHttpUrl(value: String): String {
        val trimmed = value.trim()
        if (trimmed.isEmpty()) {
            throw BluetoothSdkException("invalid_ota_url", "OTA version URL must be a non-empty http(s) URL.")
        }

        val uri =
            try {
                URI(trimmed)
            } catch (error: Exception) {
                throw BluetoothSdkException("invalid_ota_url", "OTA version URL must be a valid http(s) URL.", error)
            }

        val scheme = uri.scheme?.lowercase()
        if ((scheme != "http" && scheme != "https") || uri.host.isNullOrBlank()) {
            throw BluetoothSdkException("invalid_ota_url", "OTA version URL must be an http(s) URL.")
        }

        return uri.toString()
    }

    fun fetch(otaVersionUrl: String): JSONObject {
        val connection = URL(otaVersionUrl).openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        connection.requestMethod = "GET"
        return try {
            val status = connection.responseCode
            if (status !in 200..299) {
                throw BluetoothSdkException("ota_manifest_request_failed", "OTA manifest request failed with HTTP $status for $otaVersionUrl.")
            }
            JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
        } finally {
            connection.disconnect()
        }
    }

    fun hasUpdate(
        currentBuildNumber: String,
        currentMtkVersion: String,
        currentBesVersion: String,
        manifest: JSONObject,
    ): Boolean =
        hasApkUpdate(currentBuildNumber, manifest) ||
            hasMtkUpdate(manifest, currentMtkVersion) ||
            hasBesUpdate(manifest.optJSONObject("bes_firmware"), currentBesVersion)

    fun hasMtkPatches(manifest: JSONObject): Boolean =
        (manifest.optJSONArray("mtk_patches")?.length() ?: 0) > 0 || manifest.optJSONObject("mtk_full_ota") != null

    fun hasBesFirmware(manifest: JSONObject): Boolean =
        manifest.optJSONObject("bes_firmware") != null

    private fun latestAppInfo(manifest: JSONObject): JSONObject {
        val apps = manifest.optJSONObject("apps")
        val app = apps?.optJSONObject(ASG_CLIENT_PACKAGE)
        if (app != null && app.hasNumber("versionCode")) {
            return app
        }

        if (manifest.hasNumber("versionCode")) {
            return manifest
        }

        throw BluetoothSdkException("invalid_ota_manifest", "OTA manifest is missing ASG app versionCode.")
    }

    private fun hasApkUpdate(
        currentBuildNumber: String,
        manifest: JSONObject,
    ): Boolean {
        val currentVersion =
            currentBuildNumber.toLongOrNull()
                ?: throw BluetoothSdkException(
                    "invalid_glasses_version",
                    "Cannot check OTA update because glasses build number is invalid.",
                )
        // Only apps-shaped manifests are exact pins. A legacy top-level manifest (versionCode at
        // the root, no apps entry) is NOT a pin and stays strictly upgrade-only, matching the
        // engine TS checker — otherwise a build newer than such a manifest would report a false
        // downgrade the JS path ignores.
        val isExactPin = manifest.optJSONObject("apps")?.optJSONObject(ASG_CLIENT_PACKAGE)?.hasNumber("versionCode") == true
        val serverVersion = latestAppInfo(manifest).requiredLong("versionCode")
        if (!isExactPin) {
            return serverVersion > currentVersion
        }
        // Exact pin: any mismatch is an update in either direction (downgrades take the
        // uninstall-then-reinstall detour on the glasses). A non-positive pin is only legitimate
        // in the frozen legacy rescue manifests that pre-39 glasses are checked against; for
        // modern glasses it means the manifest cannot verify anything, and that must surface as an
        // error — never as "no update".
        if (serverVersion <= 0) {
            if (currentVersion >= 39) {
                throw BluetoothSdkException(
                    "invalid_ota_manifest",
                    "OTA manifest ASG pin is missing or zero; cannot verify update state.",
                )
            }
            return false
        }
        // Exact match: already on the pin, no update.
        return serverVersion != currentVersion
    }

    private fun normalizeMtk(version: String): String = version.trim().substringAfterLast('_')

    /** The MTK this manifest pins: its full OTA's version, or else the one version its patches all end at. */
    internal fun mtkTarget(manifest: JSONObject): String? {
        (manifest.optJSONObject("mtk_full_ota")?.opt("end_firmware") as? String)?.let { return normalizeMtk(it) }
        var target: String? = null
        val patches = manifest.optJSONArray("mtk_patches")
        for (index in 0 until (patches?.length() ?: 0)) {
            val end = normalizeMtk(patches?.optJSONObject(index)?.optString("end_firmware", "") ?: "")
            if (target != null && target != end) return null
            target = end
        }
        return target
    }

    /**
     * Whether the glasses would install the manifest's MTK: it differs from theirs, in either
     * direction. They take the patch from theirs, or else the full OTA, which installs over any build.
     */
    internal fun hasMtkUpdate(manifest: JSONObject, currentVersion: String): Boolean {
        val current = normalizeMtk(currentVersion)
        val target = mtkTarget(manifest) ?: return false
        return Regex("[0-9]{8}(\\.[0-9]{1,9})?").matches(current) && current != target
    }

    private fun hasBesUpdate(besFirmware: JSONObject?, currentVersion: String): Boolean {
        if (besFirmware == null) return false
        val serverVersion = besFirmware.optString("version", "")
        if (serverVersion.isBlank()) {
            throw BluetoothSdkException("invalid_ota_manifest", "OTA manifest bes_firmware.version is missing.")
        }
        if (currentVersion.isBlank()) return true
        return serverVersion != currentVersion
    }

    private fun JSONObject.hasNumber(key: String): Boolean = !isNull(key) && opt(key) is Number

    private fun JSONObject.requiredLong(key: String): Long =
        (opt(key) as? Number)?.toLong()
            ?: throw BluetoothSdkException("invalid_ota_manifest", "OTA manifest is missing ASG app versionCode.")
}
