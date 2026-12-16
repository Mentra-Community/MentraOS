package com.mentra.bluetoothsdk.stt

import com.mentra.bluetoothsdk.Bridge
import java.io.File

/**
 * The thresholds of [WakeWordDetector]: the sensitivity level's ([WakeWordSensitivity]), with measurement overrides
 * read from `wake_tuning.txt` in the app's external files directory (`/sdcard/Android/data/<package>/files/`, where `adb push` can put it and nothing else can). Absent file:
 * the level's values. Checked every [CHECK_MS]; a change applies without restarting detection.
 *
 * Lines (`#` starts a comment):
 * - `agc=on|off`, `agc_target=12000`, `agc_max_gain=8`: [InputGain].
 * - `verify=0.99`: the verifier threshold; `verify_quiet=0.99` below `quiet_db=-30` (the input's peak over the last
 *   1.5 s, before gain, in dBFS).
 * - `strong=0.995`, `strong_frames=4` (0: off): the verifier's own path ([WakeWordDetector.STRONG_SCORE]).
 * - `cooldown_ms=250`: detections this soon after the last one are ignored.
 * - `dump=on`: write the input PCM (before gain, int16 little-endian, 16 kHz) to `wake_dump/<time>.pcm` beside the
 *   file; detections and rejections log their sample position in it (`pos=`).
 * - `kw <keywords.txt line>`: replaces the keywords (one line each), e.g. `kw HH EY1 M EH1 N T R AH0 :4.0 #0.01 @HEY_MENTRA`.
 */
internal class WakeWordTuning(
    val agc: Boolean = WakeWordDetector.AGC_DEFAULT,
    val agcTarget: Float = InputGain.TARGET_PEAK,
    val agcMaxGain: Float = InputGain.MAX_GAIN,
    val verify: Float = WakeWordDetector.VERIFY_THRESHOLD,
    val verifyQuiet: Float = WakeWordDetector.VERIFY_THRESHOLD_QUIET,
    val quietDb: Float = WakeWordDetector.QUIET_DB,
    val strong: Float = WakeWordDetector.STRONG_SCORE,
    val strongFrames: Int = WakeWordDetector.STRONG_FRAMES,
    val cooldownMs: Long = WakeWordDetector.DETECTION_COOLDOWN_MS,
    val dump: Boolean = false,
    val keywords: String? = null,
) {
    override fun toString() =
        "agc=$agc target=$agcTarget maxGain=$agcMaxGain verify=$verify verifyQuiet=$verifyQuiet quietDb=$quietDb " +
            "strong=$strong strongFrames=$strongFrames cooldownMs=$cooldownMs " +
            "dump=$dump keywords=${keywords?.lines()?.size ?: "built-in"}"

    companion object {
        const val FILE = "wake_tuning.txt"
        const val CHECK_MS = 2000L

        fun dir(): File? = try {
            Bridge.getContext().getExternalFilesDir(null)
        } catch (error: Exception) {
            null
        }

        /** The file's text, or null when there is none. */
        fun read(): String? = try {
            dir()?.let { File(it, FILE) }?.takeIf { it.isFile }?.readText()
        } catch (error: Exception) {
            null
        }

        /** [text]'s overrides on top of [base] (the sensitivity level's values, [WakeWordSensitivity.tuning]). */
        fun parse(text: String?, base: WakeWordTuning = WakeWordTuning()): WakeWordTuning {
            if (text == null) return base
            val values = HashMap<String, String>()
            val keywords = ArrayList<String>()
            for (raw in text.lines()) {
                val line = raw.substringBefore('#').trim().let { if (raw.trim().startsWith("kw ")) raw.trim() else it }
                if (line.isEmpty()) continue
                if (line.startsWith("kw ")) {
                    keywords.add(line.removePrefix("kw ").trim())
                    continue
                }
                val key = line.substringBefore('=').trim()
                val value = line.substringAfter('=', "").trim()
                if (key.isNotEmpty()) values[key] = value
            }
            fun f(key: String, default: Float) = values[key]?.toFloatOrNull() ?: default
            fun b(key: String, default: Boolean) = values[key]?.let { it == "on" || it == "true" || it == "1" } ?: default
            return WakeWordTuning(
                agc = b("agc", base.agc),
                agcTarget = f("agc_target", base.agcTarget),
                agcMaxGain = f("agc_max_gain", base.agcMaxGain),
                verify = f("verify", base.verify),
                verifyQuiet = f("verify_quiet", base.verifyQuiet),
                quietDb = f("quiet_db", base.quietDb),
                strong = f("strong", base.strong),
                strongFrames = values["strong_frames"]?.toIntOrNull() ?: base.strongFrames,
                cooldownMs = values["cooldown_ms"]?.toLongOrNull() ?: base.cooldownMs,
                dump = b("dump", false),
                keywords = keywords.takeIf { it.isNotEmpty() }?.joinToString("\n"),
            )
        }
    }
}
