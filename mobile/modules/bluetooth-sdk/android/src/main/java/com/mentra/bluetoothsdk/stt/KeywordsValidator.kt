package com.mentra.bluetoothsdk.stt

/**
 * Checks a keywords.txt against the model's tokens.txt before sherpa-onnx sees it.
 *
 * sherpa-onnx 1.13.2 does not report a bad keyword line as an error: an unknown token makes the spotter's
 * constructor call `exit()`, and a malformed `:boost` or `#threshold` throws from `std::stof` inside JNI. Either way
 * the whole app dies, and the `wake_word_keywords` developer setting that caused it survives the restart. Each line
 * is tokens of the model, then optional `:<boost>`, `#<threshold>` and `@<label>`, as sherpa parses it.
 */
internal object KeywordsValidator {
    /** The symbols of a tokens.txt (`<symbol> <id>` per line). */
    fun symbols(tokensTxt: String): Set<String> =
        tokensTxt.lineSequence().mapNotNull { line -> line.trim().split(Regex("\\s+")).firstOrNull()?.takeIf { it.isNotEmpty() } }.toSet()

    /** Null when every line is valid, else what is wrong with the first bad line. */
    fun problem(keywordsTxt: String, symbols: Set<String>): String? {
        var count = 0
        keywordsTxt.lines().forEachIndexed { index, raw ->
            val line = raw.trim()
            if (line.isEmpty()) return@forEachIndexed
            count++
            var tokens = 0
            for (word in line.split(Regex("\\s+"))) {
                if (word in symbols) {
                    tokens++
                    continue
                }
                val bad =
                    when (word[0]) {
                        ':', '#' -> word.substring(1).toFloatOrNull()?.takeIf { it.isFinite() } == null
                        '@' -> word.length == 1
                        else -> true
                    }
                if (bad) return "line ${index + 1}: \"$word\" is not a token of this model nor a valid :boost, #threshold or @label"
            }
            if (tokens == 0) return "line ${index + 1} has no tokens"
        }
        return if (count == 0) "no keywords" else null
    }
}
