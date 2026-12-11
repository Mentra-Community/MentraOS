package com.mentra.bluetoothsdk

import java.security.MessageDigest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class OtaIndexResolveTest {
    private val live = """{"releaseVersion":"3.6.0","apps":{"com.mentra.asg_client":{"versionCode":40}}}"""
    private val live2 = """{"product":"mentra-live-2","sw5100_full_ota":{},"apps":{}}"""

    private fun sha(text: String) =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun index(sha256: String) = JSONObject()
        .put("mentra_live", JSONObject().put("url", "https://cdn/live.json").put("sha256", sha256))
        .put("mentra_live_2", JSONObject().put("url", "https://cdn/live2.json").put("sha256", sha(live2)))
        .toString()

    private fun resolve(files: Map<String, String>) =
        OtaManifestChecker.resolve("https://cdn/pin.json") { files.getValue(it).toByteArray() }

    @Test fun anIndexResolvesToMentraLivesVerifiedManifest() {
        val resolved = resolve(mapOf("https://cdn/pin.json" to index(sha(live)), "https://cdn/live.json" to live))!!
        assertEquals("https://cdn/live.json", resolved.url)
        assertEquals("3.6.0", resolved.manifest.getString("releaseVersion"))
    }

    @Test fun aReleaseBeforeTheIndexWithItsLive2PointerIsMentraLivesManifest() {
        val combined = JSONObject(live)
            .put("mentra_live_2", JSONObject().put("url", "https://cdn/live2.json").put("sha256", sha(live2)))
            .toString()
        val resolved = resolve(mapOf("https://cdn/pin.json" to combined))!!
        assertEquals("https://cdn/pin.json", resolved.url)
        assertEquals("3.6.0", resolved.manifest.getString("releaseVersion"))
    }

    @Test fun anIndexNamingOnlyMentraLive2OffersNoUpdate() {
        val only2 = JSONObject()
            .put("releaseVersion", "pr-1-a")
            .put("mentra_live_2", JSONObject().put("url", "https://cdn/live2.json").put("sha256", sha(live2)))
            .toString()
        assertNull(resolve(mapOf("https://cdn/pin.json" to only2)))
    }

    @Test fun aShaMismatchIsAnInvalidManifest() {
        val error = assertThrows(BluetoothSdkException::class.java) {
            resolve(mapOf("https://cdn/pin.json" to index("0".repeat(64)), "https://cdn/live.json" to live))
        }
        assertEquals("invalid_ota_manifest", error.code)
    }

    @Test fun aPlainManifestIsUsedAsItIsForItsModel() {
        assertEquals("https://cdn/pin.json", resolve(mapOf("https://cdn/pin.json" to live))!!.url)
        assertNull(resolve(mapOf("https://cdn/pin.json" to live2)))
    }
}
