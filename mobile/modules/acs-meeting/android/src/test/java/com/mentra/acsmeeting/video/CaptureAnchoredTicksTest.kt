package com.mentra.acsmeeting.video

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test

class CaptureAnchoredTicksTest {
  private val frameNs = 33_333_333L

  @Test
  fun jitteredHandOffKeepsTheCaptureSpacing() {
    val clock = CaptureAnchoredTicks()
    // Captured every 33.3 ms, handed to ACS 0, 40, 5, 30 and 80 ms late.
    val lateMs = listOf(0L, 40L, 5L, 30L, 80L)
    val out = lateMs.mapIndexed { i, late ->
      val captureNs = 1_000_000_000L + i * frameNs
      val stream = 9_000_000_000L + (captureNs + late * 1_000_000L) / 100
      clock.next(stream, captureNs)
    }
    val gaps = out.zipWithNext { a, b -> b - a }
    assertThat(gaps).allSatisfy { assertThat(it).isBetween(333_333L, 333_334L) }
    // On the stream's clock, anchored at the first frame.
    assertThat(out.first()).isEqualTo(9_000_000_000L + 10_000_000L)
  }

  @Test
  fun aNewSourceClockReanchors() {
    val clock = CaptureAnchoredTicks()
    clock.next(streamTicks = 50_000_000L, captureNs = 1_000_000_000L)
    // The capture clock jumps back by about a second (a hold card gives way to the glasses).
    val second = clock.next(streamTicks = 50_333_333L, captureNs = 1_000_000L)
    assertThat(second).isEqualTo(50_333_333L)
  }

  @Test
  fun neverReusesTheLastTick() {
    val clock = CaptureAnchoredTicks()
    val first = clock.next(streamTicks = 1_000_000L, captureNs = 100_000_000L)
    val same = clock.next(streamTicks = 1_000_100L, captureNs = 100_000_000L)
    assertThat(same).isEqualTo(first + 1)
  }

  @Test
  fun captureCadenceStartsBeforeTheFirstAcsTimestamp() {
    val clock = CaptureAnchoredTicks()
    val uptime = 50_000_000_000_000L
    assertThat(clock.next(0, uptime)).isEqualTo(1L)
    assertThat(clock.next(0, uptime + frameNs)).isEqualTo(333_334L)
    assertThat(clock.next(0, uptime + 2 * frameNs)).isEqualTo(666_667L)
    assertThat(clock.next(1_200_000, uptime + 3 * frameNs)).isEqualTo(1_200_000L)
  }

  @Test
  fun missingClockDoesNotSwitchToUptime() {
    val clock = CaptureAnchoredTicks()
    val uptime = 50_000_000_000_000L
    assertThat(clock.next(0, uptime)).isEqualTo(1L)
    assertThat(clock.next(9_000_000, uptime + frameNs)).isEqualTo(9_000_000L)
    assertThat(clock.next(0, uptime + 2 * frameNs)).isEqualTo(9_333_333L)
    assertThat(clock.next(9_700_000, uptime + 3 * frameNs)).isEqualTo(9_666_666L)
    assertThat(clock.next(9_900_000, 0)).isEqualTo(9_900_000L)
  }

  @Test
  fun sourceChangeWhileTheStreamClockIsMissingKeepsRelativeTime() {
    val clock = CaptureAnchoredTicks()
    val previous = clock.next(1_000_000, 90_000_000_000)
    val first = clock.next(0, 1_000_000)
    val second = clock.next(0, 1_000_000 + frameNs)
    assertThat(first).isGreaterThan(previous)
    assertThat(second - first).isEqualTo(333_333L)
  }

  @Test
  fun aNewStreamHasNoPreviousAnchorAndOtherSourcesStillFollowAcs() {
    val first = CaptureAnchoredTicks()
    first.next(8_000_000, frameNs)
    val second = CaptureAnchoredTicks()
    assertThat(second.next(10_000, frameNs)).isEqualTo(10_000L)
    val direct = CaptureAnchoredTicks(captureCadence = false)
    direct.next(1_000, frameNs)
    assertThat(direct.next(1_500, 2 * frameNs)).isEqualTo(1_500L)
  }
}
