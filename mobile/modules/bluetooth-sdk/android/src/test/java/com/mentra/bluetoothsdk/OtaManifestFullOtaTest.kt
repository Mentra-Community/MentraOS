package com.mentra.bluetoothsdk

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class OtaManifestFullOtaTest {
    private fun full(): JSONObject = JSONObject()
        .put("end_firmware", "MentraLive_20260908.10")
        .put("url", "https://cdn/full.zip").put("sha256", "a".repeat(64)).put("size", 640341205)

    private fun hasUpdate(manifest: JSONObject, current: String): Boolean =
        OtaManifestChecker.hasUpdate("38", current, "", manifest.put("versionCode", 38))

    @Test fun anyOtherMtkIsAnUpdateInEitherDirection() {
        val manifest = JSONObject().put("mtk_full_ota", full())
        assertTrue(OtaManifestChecker.hasMtkPatches(manifest))
        for (current in listOf("20260709", "MentraLive_20260908.9", "20260908.11", "MentraLive_20261001.1")) {
            assertTrue(current, hasUpdate(manifest, current))
        }
        for (current in listOf("", "unknown", "20260908.10", "MentraLive_20260908.10")) {
            assertFalse(current, hasUpdate(manifest, current))
        }
    }

    @Test fun theTargetIsTheFullOtasOrTheOneEveryPatchEndsAt() {
        assertFalse(hasUpdate(JSONObject().put("mtk_full_ota", full().put("end_firmware", 20260908)), "20260709"))
        val delta = JSONObject().put("start_firmware", "20260709").put("end_firmware", "20260908.10")
        assertTrue(hasUpdate(JSONObject().put("mtk_patches", JSONArray().put(delta)), "MentraLive_20260801"))
        assertFalse(hasUpdate(JSONObject().put("mtk_patches", JSONArray().put(delta)), "20260908.10"))
        assertFalse(hasUpdate(JSONObject(), "20260709"))
    }
}
