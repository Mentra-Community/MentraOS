package com.mentra.bluetoothsdk.utils.audio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The phone mic's echo canceller places what the speaker plays, and what the mic records, on one
 * clock. The canceller itself is tested natively (ios/Packages/EchoCanceller/tests).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class EchoCancellerTimingTest {
    @Test
    fun aFrameAfterTheTimestampIsHeardLater() {
        // A track timestamp: frame 8000 played at t = 2 s. Frame 24000 at 16 kHz is 1 s later.
        assertEquals(3_000_000L, EchoCancellerTiming.frameTimeUs(8_000, 2_000_000_000L, 24_000, 16_000))
    }

    @Test
    fun aFrameBeforeTheTimestampWasCapturedEarlier() {
        // A recorder timestamp: frame 48000 captured at t = 5 s. Frame 47520 at 16 kHz is 30 ms before.
        assertEquals(4_970_000L, EchoCancellerTiming.frameTimeUs(48_000, 5_000_000_000L, 47_520, 16_000))
    }

    @Before
    fun forgetTheSpeakersLatency() {
        EchoCancellerTiming.forgetOutputLatency()
    }

    @Test
    fun whileTheTrackPlaysItsTimestampStandsAndTeachesTheSpeakersLatency() {
        // Frame 8000 was heard at t = 2 s, so frame 24000 is heard at 3 s. At t = 2.1 s, while frame
        // 9600 is heard, the head is at 10240: frames leave it 40 ms before they are heard.
        assertEquals(3_000_000L, EchoCancellerTiming.heardAtUs(8_000, 2_000_000_000L, 10_240, 24_000, 16_000, 2_100_000_000L))
        assertEquals(40_000L, EchoCancellerTiming.outputLatencyUs)
    }

    @Test
    fun beforeItsFirstTimestampATrackIsHeardAfterTheLearnedLatency() {
        EchoCancellerTiming.heardAtUs(8_000, 2_000_000_000L, 10_240, 24_000, 16_000, 2_100_000_000L)
        // A new track at t = 5 s, not playing yet: its frame 2400 (150 ms of lead-in) is heard
        // 150 ms + 40 ms later, as the one before it would have been.
        assertEquals(5_190_000L, EchoCancellerTiming.heardAtUs(null, 0, 0, 2_400, 16_000, 5_000_000_000L))
    }

    @Test
    fun aFrameWrittenAfterTheTrackRanDryIsHeardAfterTheLearnedLatency() {
        EchoCancellerTiming.heardAtUs(8_000, 2_000_000_000L, 10_240, 24_000, 16_000, 2_100_000_000L)
        // The timestamp stopped at frame 16000, t = 1 s, when the track ran dry; it is now t = 3 s
        // and the head is at 16000. Frame 16000 extrapolates to t = 1 s, but it plays from now,
        // and is heard the speaker's latency later.
        assertEquals(3_040_000L, EchoCancellerTiming.heardAtUs(16_000, 1_000_000_000L, 16_000, 16_000, 16_000, 3_000_000_000L))
        assertEquals(40_000L, EchoCancellerTiming.outputLatencyUs)
    }

    @Test
    fun withNoLatencyLearnedYetTheHeadAlonePlacesTheFrame() {
        assertEquals(3_000_000L, EchoCancellerTiming.heardAtUs(null, 0, 16_000, 16_000, 16_000, 3_000_000_000L))
    }

    @Test
    fun otherRatesUseTheirOwnFrameDuration() {
        assertEquals(1_000_000L, EchoCancellerTiming.frameTimeUs(0, 0, 48_000, 48_000))
        assertEquals(500_000L, EchoCancellerTiming.frameTimeUs(0, 0, 12_000, 24_000))
    }

    @Test
    fun renderSlicesAreWholeFramesOfAtMostAHundredMilliseconds() {
        assertEquals(1_600 * 2, EchoCancellerTiming.renderSliceBytes(16_000, 2))
        assertEquals(4_800 * 4, EchoCancellerTiming.renderSliceBytes(48_000, 4))
        assertEquals(0, EchoCancellerTiming.renderSliceBytes(44_100, 4) % 4)
    }

    /** Robolectric has no native library: the mic records as before and players play as before. */
    @Test
    fun withoutTheNativeLibraryTheMicAudioIsUntouched() {
        PhoneEchoCanceller.setEnabled(true)
        assertFalse(PhoneEchoCanceller.isEnabled)
        val pcm = shortArrayOf(1, -2, 3, -4)
        val linear = ShortArray(pcm.size)
        PhoneEchoCanceller.processCapture(pcm, pcm.size, 0, linear)
        assertArrayEquals(shortArrayOf(1, -2, 3, -4), pcm)
        // The wake-word detector hears the same audio.
        assertArrayEquals(pcm, linear)
        PhoneEchoCanceller.render(PhoneEchoCanceller.newStreamId(), ByteArray(4), 0, 4, 16_000, 1, 0)
        PhoneEchoCanceller.renderEnd(1)
        assertEquals(null, PhoneEchoCanceller.stats())
    }
}
