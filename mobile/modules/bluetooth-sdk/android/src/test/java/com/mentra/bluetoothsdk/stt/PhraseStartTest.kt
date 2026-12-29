package com.mentra.bluetoothsdk.stt

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PhraseStartTest {
    /**
     * sherpa-onnx 1.13.2 with the app's spotter model (chunk-8) and keywords, fed in 10 ms buffers: talk, then "Hey
     * Mentra" five times, after pauses long enough for sherpa's own reset and too short for it. Each: the decode it
     * was reported after, its token times, and where its first sound really is in the audio.
     */
    private class Heard(val decodes: Long, val tokenTimes: FloatArray, val onset: Long)

    private val heard =
        listOf(
            Heard(40, floatArrayOf(5.76f, 5.8f, 5.92f, 6.04f, 6.12f, 6.16f, 6.2f, 6.24f), 91_461),
            Heard(74, floatArrayOf(1.44f, 1.6f, 1.68f, 1.8f, 1.84f, 1.88f, 1.96f, 2.0f), 177_093),
            Heard(108, floatArrayOf(4.64f, 4.84f, 4.88f, 5.04f, 5.08f, 5.16f, 5.2f, 5.24f), 264_940),
            Heard(158, floatArrayOf(7.24f, 7.28f, 7.4f, 7.52f, 7.6f, 7.64f, 7.72f, 7.76f), 391_881),
            Heard(181, floatArrayOf(1.44f, 1.52f, 1.64f, 1.76f, 1.8f, 1.84f, 1.92f, 1.96f), 452_819),
        )

    @Test
    fun theFirstTokenIsWithin80MsOfThePhrasesFirstSound() {
        for (h in heard) {
            val start = PhraseStart.spotterSample(h.tokenTimes, h.decodes, framesPerDecode = 4, trailingBlanks = 1)!!
            val errorMs = (start - h.onset) / 16
            assertTrue("decode ${h.decodes}: off by $errorMs ms", errorMs in -80..80)
        }
    }

    @Test
    fun framesPerDecodeIsMeasuredOnceEnoughDecodesRan() {
        // The same run: its first decode came after 4960 samples, then one every 2560 (16 feature frames).
        assertNull(PhraseStart.framesPerDecode(4960, 4960 + 23L * 2560, 24))
        assertEquals(4, PhraseStart.framesPerDecode(4960, 4960 + 24L * 2560, 25))
        // Large buffers run decodes together; still 4.
        assertEquals(4, PhraseStart.framesPerDecode(4000, 4000 + 24L * 2560 - 4000, 25))
    }

    @Test
    fun noTokensNoStart() {
        assertNull(PhraseStart.spotterSample(floatArrayOf(), 40, 4, 1))
    }

    @Test
    fun theTimelineSkipsFramesTheDetectorDropped() {
        val timeline = PhraseStart.Timeline()
        timeline.add(0, 1_000, 160)
        timeline.add(160, 1_160, 160)
        // Two frames dropped from the queue: the stream goes on, the microphone timeline jumped.
        timeline.add(320, 1_640, 160)
        assertEquals(1_000L, timeline.micPosition(0))
        assertEquals(1_319L, timeline.micPosition(319))
        assertEquals(1_640L, timeline.micPosition(320))
        assertEquals(1_799L, timeline.micPosition(479))
        assertNull(timeline.micPosition(480))
    }

    @Test
    fun theTimelineForgetsOldAudioAndAudioWithNoPosition() {
        val timeline = PhraseStart.Timeline(keepSamples = 1_000)
        timeline.add(0, 0, 500)
        timeline.add(500, 900, 500)
        timeline.add(1_000, 1_900, 500)
        assertNull(timeline.micPosition(100))
        assertEquals(1_000L, timeline.micPosition(600))
        timeline.add(1_500, null, 500)
        assertNull(timeline.micPosition(1_600))
        assertNull(timeline.micPosition(1_100))
    }

    @Test
    fun theTimelineKeepsCountingPast37HoursOfContinuousAudio() {
        // A span grows for as long as the microphone runs without a gap: Int.MAX_VALUE samples is 37 h at 16 kHz.
        val timeline = PhraseStart.Timeline()
        val past = Int.MAX_VALUE.toLong()
        timeline.add(0, 0, Int.MAX_VALUE)
        timeline.add(past, past, 1_000)
        assertEquals(past + 500, timeline.micPosition(past + 500))
    }
}
