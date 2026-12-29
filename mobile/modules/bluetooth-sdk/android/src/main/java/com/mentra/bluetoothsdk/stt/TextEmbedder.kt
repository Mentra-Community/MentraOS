package com.mentra.bluetoothsdk.stt

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.nio.LongBuffer

/**
 * The on-phone sentence-embedding model behind miniapp intents (`transcription.onIntent`): loaded
 * while the Engine has an intent to score, released after. It turns token ids into the model's last
 * hidden state; the Engine tokenizes, pools and scores. Runs on ONNX Runtime, the library Sherpa
 * already ships.
 */
internal object TextEmbedder {
    private var session: OrtSession? = null
    private var loadedPath: String? = null

    @Synchronized
    fun load(path: String) {
        if (session != null && loadedPath == path) return
        unload()
        val options = OrtSession.SessionOptions().apply { setIntraOpNumThreads(2) }
        session = OrtEnvironment.getEnvironment().createSession(path, options)
        loadedPath = path
    }

    @Synchronized
    fun unload() {
        session?.close()
        session = null
        loadedPath = null
    }

    /** `ids.size` rows of the model's width, flattened. */
    @Synchronized
    fun hiddenState(ids: List<Int>): FloatArray {
        val session = session ?: throw IllegalStateException("Text embedder is not loaded")
        val env = OrtEnvironment.getEnvironment()
        val tokens = ids.map { it.toLong() }.toLongArray()
        val shape = longArrayOf(1, tokens.size.toLong())
        val inputs =
            mapOf(
                "input_ids" to tokens,
                "attention_mask" to LongArray(tokens.size) { 1 },
                "token_type_ids" to LongArray(tokens.size),
            ).mapValues { (_, values) -> OnnxTensor.createTensor(env, LongBuffer.wrap(values), shape) }
        try {
            session.run(inputs, setOf("last_hidden_state")).use { result ->
                val hidden = result[0] as OnnxTensor
                val buffer = hidden.floatBuffer
                return FloatArray(buffer.remaining()).also { buffer.get(it) }
            }
        } finally {
            inputs.values.forEach { it.close() }
        }
    }
}
