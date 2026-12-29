package com.mentra.bluetoothsdk.stt

/**
 * Where a "Hey Mentra" began on the microphone timeline: the sample positions `mic_pcm` buffers carry
 * (DeviceManager.handlePcm counts them), so a consumer finds the phrase in the audio it kept.
 *
 * The keyword spotter times each token of the phrase, in 40 ms encoder frames since its hypotheses were last reset:
 * after every detection, and by sherpa-onnx itself after 1.5 s without a token, which the caller can't see. Resets fall
 * between decodes, and every decode adds the same number of frames ([framesPerDecode]), so the reset point follows
 * from the decode the keyword was reported after: sherpa reports it [trailingBlanks] + 1 frames after its last token.
 * On recorded "Hey Mentra"s this gives the phrase's first sound to within 80 ms, across resets and buffer sizes.
 */
internal object PhraseStart {
    /** One encoder frame: 40 ms at 16 kHz. */
    const val FRAME_SAMPLES = 640

    /** Decodes [framesPerDecode] needs to have seen before it answers. */
    const val MEASURE_DECODES = 25

    /**
     * The spotter's encoder frames per decode, from the samples it had been given at its first decode and at its
     * [decodes]th, or null before [MEASURE_DECODES] (a buffer larger than a decode makes a few decodes run together).
     */
    fun framesPerDecode(samplesAtFirstDecode: Long, samples: Long, decodes: Long): Int? {
        if (decodes < MEASURE_DECODES) return null
        val frames = Math.round((samples - samplesAtFirstDecode).toDouble() / FRAME_SAMPLES / (decodes - 1)).toInt()
        return frames.takeIf { it > 0 }
    }

    /**
     * The sample on the spotter's stream (counted from its creation) where a keyword's first token began. [tokenTimes]
     * are sherpa-onnx's, in seconds; [decodes] counts the decodes since the stream was created, the last of them the
     * one after which the keyword was reported.
     */
    fun spotterSample(tokenTimes: FloatArray, decodes: Long, framesPerDecode: Int, trailingBlanks: Int): Long? {
        if (tokenTimes.isEmpty() || decodes < 1 || framesPerDecode < 1) return null
        val first = Math.round(tokenTimes.first() / 0.04f).toLong()
        val reported = Math.round(tokenTimes.last() / 0.04f).toLong() + trailingBlanks + 1
        val resetAt = (decodes - 1) * framesPerDecode - framesPerDecode * (reported / framesPerDecode)
        return ((resetAt + first) * FRAME_SAMPLES).takeIf { it >= 0 }
    }

    /**
     * The spotter's stream against the microphone timeline: frames the detector dropped while behind are missing from
     * the stream but not from the timeline. Keeps the last [keepSamples] of the stream.
     */
    class Timeline(private val keepSamples: Long = 160_000) {
        private class Span(val start: Long, val mic: Long, val length: Long)

        private val spans = ArrayDeque<Span>()

        /** The stream's next [length] samples are the microphone's from [micPosition] (null: unknown). */
        fun add(streamStart: Long, micPosition: Long?, length: Int) {
            if (micPosition == null) {
                spans.clear()
                return
            }
            val last = spans.lastOrNull()
            if (last != null && last.start + last.length == streamStart && last.mic + last.length == micPosition) {
                spans.removeLast()
                spans.addLast(Span(last.start, last.mic, last.length + length))
            } else {
                spans.addLast(Span(streamStart, micPosition, length.toLong()))
            }
            while (spans.size > 1 && spans.first().start + spans.first().length <= streamStart + length - keepSamples) {
                spans.removeFirst()
            }
        }

        /** The microphone position of [streamSample], or null when it isn't kept (or came with no position). */
        fun micPosition(streamSample: Long): Long? {
            val span = spans.lastOrNull { it.start <= streamSample } ?: return null
            if (streamSample >= span.start + span.length) return null
            return span.mic + (streamSample - span.start)
        }

        fun clear() = spans.clear()
    }
}
