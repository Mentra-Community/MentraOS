package com.mentra.bluetoothsdk.stt

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.res.AssetManager
import java.nio.FloatBuffer

/**
 * The "Hey Mentra" verifier: a small classifier trained for this one phrase (and against its near misses: "hey
 * mentor", "hey mantra", "Mentra" alone, ...) on top of openWakeWord's audio features. It confirms the keyword
 * spotter's proposals; on its own it fires only when it is certain (see WakeWordDetector).
 *
 * Licences (decided 2026-12-14; the same note is `assets/wakeword/LICENSE-NOTICE.md`):
 * - openWakeWord's code is Apache-2.0 (https://github.com/dscripka/openWakeWord).
 * - `embedding_model.onnx` is derived from Google's speech_embedding model, released under Apache-2.0
 *   (https://tfhub.dev/google/speech_embedding/1).
 * - `melspectrogram.onnx` is a parameter-free export of Torch's melspectrogram from the openWakeWord code
 *   (Apache-2.0).
 * - `hey_mentra.onnx` was trained by Mentra on CC BY 4.0 TTS voices.
 * - None of openWakeWord's pre-trained wake-word models (CC BY-NC-SA 4.0,
 *   https://huggingface.co/davidscripka/openwakeword) are included.
 *
 * Every 80 ms (1280 samples at 16 kHz): `melspectrogram.onnx` on the last 1760 samples gives 8 mel rows
 * (scaled `x / 10 + 2`), `embedding_model.onnx` on the last 76 rows gives one 96-value embedding, and
 * `hey_mentra.onnx` scores the last 16 embeddings (1.28 s). The three files ship in the SDK's assets
 * (`wakeword/`); the pipeline matches `scratchpad/wake/eval/oww_stream.py`, which the model was evaluated with.
 *
 * Not thread-safe: one worker thread owns an instance (WakeWordDetector's).
 */
internal class HeyMentraModel(assets: AssetManager) {
    companion object {
        const val CHUNK = 1280
        private const val MEL_INPUT = 1760
        private const val MEL_BINS = 32
        private const val MEL_WINDOW = 76
        private const val EMBEDDING = 96
        private const val FEATURES = 16
        const val ASSET_DIR = "wakeword"
    }

    private val env = OrtEnvironment.getEnvironment()
    private val options = OrtSession.SessionOptions().apply {
        setIntraOpNumThreads(1)
        setInterOpNumThreads(1)
    }
    private val mel: OrtSession
    private val embedding: OrtSession
    private val head: OrtSession
    private val headInput: String

    private val raw = FloatArray(MEL_INPUT)
    private val pending = FloatArray(CHUNK)
    private var pendingCount = 0
    private val melRows = FloatArray(MEL_WINDOW * MEL_BINS) { 1f }
    private val features = FloatArray(FEATURES * EMBEDDING)
    private var featureCount = 0

    init {
        fun load(name: String): OrtSession =
            assets.open("$ASSET_DIR/$name").use { env.createSession(it.readBytes(), options) }
        mel = load("melspectrogram.onnx")
        embedding = try { load("embedding_model.onnx") } catch (e: Throwable) { mel.close(); throw e }
        head = try { load("hey_mentra.onnx") } catch (e: Throwable) { mel.close(); embedding.close(); throw e }
        headInput = head.inputNames.first()
    }

    fun reset() {
        raw.fill(0f)
        pendingCount = 0
        melRows.fill(1f)
        featureCount = 0
    }

    fun release() {
        head.close()
        embedding.close()
        mel.close()
        options.close()
    }

    /**
     * Feed 16-bit PCM samples (as int16-valued floats). Calls [onScore] with each new score (one per 80 ms once
     * 1.28 s of audio has been seen) and how many of [samples] had been consumed when it was scored.
     */
    fun accept(samples: FloatArray, onScore: (score: Float, consumed: Int) -> Unit) {
        var i = 0
        while (i < samples.size) {
            val n = minOf(CHUNK - pendingCount, samples.size - i)
            System.arraycopy(samples, i, pending, pendingCount, n)
            pendingCount += n
            i += n
            if (pendingCount == CHUNK) {
                pendingCount = 0
                step()?.let { onScore(it, i) }
            }
        }
    }

    private fun step(): Float? {
        // raw keeps the last 1760 samples: the new chunk plus 480 of context.
        System.arraycopy(raw, CHUNK, raw, 0, MEL_INPUT - CHUNK)
        System.arraycopy(pending, 0, raw, MEL_INPUT - CHUNK, CHUNK)

        val newRows = run(mel, "input", raw, longArrayOf(1, MEL_INPUT.toLong()))
        val rows = newRows.size / MEL_BINS
        if (rows > 0) {
            val keep = MEL_WINDOW - minOf(rows, MEL_WINDOW)
            System.arraycopy(melRows, (MEL_WINDOW - keep) * MEL_BINS, melRows, 0, keep * MEL_BINS)
            val from = (rows - minOf(rows, MEL_WINDOW)) * MEL_BINS
            for (k in 0 until minOf(rows, MEL_WINDOW) * MEL_BINS) {
                melRows[keep * MEL_BINS + k] = newRows[from + k] / 10f + 2f
            }
        }

        val emb = run(embedding, "input_1", melRows, longArrayOf(1, MEL_WINDOW.toLong(), MEL_BINS.toLong(), 1))
        System.arraycopy(features, EMBEDDING, features, 0, (FEATURES - 1) * EMBEDDING)
        System.arraycopy(emb, 0, features, (FEATURES - 1) * EMBEDDING, EMBEDDING)
        if (featureCount < FEATURES) featureCount++
        if (featureCount < FEATURES) return null

        return run(head, headInput, features, longArrayOf(1, FEATURES.toLong(), EMBEDDING.toLong()))[0]
    }

    private fun run(session: OrtSession, input: String, data: FloatArray, shape: LongArray): FloatArray {
        OnnxTensor.createTensor(env, FloatBuffer.wrap(data), shape).use { tensor ->
            session.run(mapOf(input to tensor)).use { result ->
                val out = (result[0] as OnnxTensor).floatBuffer
                return FloatArray(out.remaining()).also { out.get(it) }
            }
        }
    }
}
