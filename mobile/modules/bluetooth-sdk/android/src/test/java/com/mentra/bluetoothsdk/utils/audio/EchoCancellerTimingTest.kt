package com.mentra.bluetoothsdk.utils.audio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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

    @Test
    fun aFrameWrittenAfterTheTrackRanDryIsHeardNoEarlierThanNow() {
        // The timestamp stopped at frame 16000, t = 1 s, when the track ran dry; it is now t = 3 s.
        // Frame 16000 extrapolates to t = 1 s, but it can't be heard before now.
        assertEquals(3_000_000L, EchoCancellerTiming.heardAtUs(16_000, 1_000_000_000L, 16_000, 16_000, 3_000_000_000L))
        // While the track plays, the timestamp's own time stands.
        assertEquals(3_000_000L, EchoCancellerTiming.heardAtUs(8_000, 2_000_000_000L, 24_000, 16_000, 2_100_000_000L))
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
        PhoneEchoCanceller.processCapture(pcm, pcm.size, 0)
        assertArrayEquals(shortArrayOf(1, -2, 3, -4), pcm)
        PhoneEchoCanceller.render(PhoneEchoCanceller.newStreamId(), ByteArray(4), 0, 4, 16_000, 1, 0)
        PhoneEchoCanceller.renderEnd(1)
        assertEquals(null, PhoneEchoCanceller.stats())
    }
}
