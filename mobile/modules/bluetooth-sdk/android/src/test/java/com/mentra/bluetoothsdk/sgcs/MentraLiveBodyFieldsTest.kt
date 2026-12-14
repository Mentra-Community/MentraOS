package com.mentra.bluetoothsdk.sgcs

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Every old BES body key MentraLive still speaks to Mentra Live has its readable name for Mentra
 * Live 2 there too, so no Live 2 reader or sender is left on an old key.
 */
class MentraLiveBodyFieldsTest {
    @Test
    fun thePhoneSpeaksTheReadableBodyNames() {
        val bodies = JSONObject(File("../test-cases/glasses-messages.json").readText()).getJSONObject("bodies")
        val source = File("src/main/java/com/mentra/bluetoothsdk/sgcs/MentraLive.kt").readText()
        // runtime_log is the ASG's; its short old keys match unrelated words here.
        val missing = bodies.keys().asSequence().filter { !it.startsWith("runtime_log") }.flatMap { type ->
            val renames = bodies.getJSONObject(type)
            renames.keys().asSequence().filter { it.toIntOrNull() == null && "\"$it\"" in source }.map { renames.getString(it) }
        }.distinct().filter { "\"$it\"" !in source }.toList()
        assertTrue("MentraLive.kt doesn't speak $missing", missing.isEmpty())
    }
}
