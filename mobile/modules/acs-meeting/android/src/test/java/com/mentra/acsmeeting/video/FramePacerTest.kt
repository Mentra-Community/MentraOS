package com.mentra.acsmeeting.video

import kotlin.random.Random
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.within
import org.junit.Test

class FramePacerTest {
  @Test
  fun firstFrameAlwaysAdmits() {
    val pacer = FramePacer()
    assertThat(pacer.tryAdmit(FramePacer.intervalNs(8f), nowNs = 1_000L)).isTrue()
  }

  /**
   * The Live 2 Teams case that froze: a source at, or a little under, the advertised rate, its
   * frames jittered by the network and the decoder. Every frame is one ACS is waiting for, so none
   * may be dropped. The grid pacer this replaced dropped 212 of them in one sample at 720p15.
   */
  @Test
  fun aSourceAtOrUnderTheAdvertisedRateLosesNothingToJitter() {
    val cases = listOf(
      // source fps to advertised fps; 14.5 is what the phone measured from a 15 fps Live 2.
      14.5f to 15f,
      15f to 15f,
      29.97f to 30f,
      30f to 30f,
    )
    for ((sourceFps, advertisedFps) in cases) {
      // Most of an interval either way: far more than the capture timestamps the sender paces on
      // ever carry, and more than the grid pacer's zero tolerance.
      val arrivals = jittered(sourceFps, jitterNs = FramePacer.intervalNs(advertisedFps) * 8 / 10)
      val admitted = admit(arrivals, advertisedFps)
      assertThat(arrivals.size - admitted.size).`as`("drops, %s fps into %s", sourceFps, advertisedFps).isZero()
    }
  }

  /**
   * The pacer only drops; it never holds a frame. So the longest hole between two frames it lets
   * through is never longer than the longest hole the source itself left.
   */
  @Test
  fun addsNoHoleTheSourceDidNotHave() {
    for ((sourceFps, advertisedFps) in listOf(15f to 15f, 30f to 30f, 14.5f to 15f)) {
      val arrivals = jittered(sourceFps, jitterNs = FramePacer.intervalNs(advertisedFps) / 2)
      val admitted = admit(arrivals, advertisedFps)
      assertThat(maxGap(admitted)).`as`("%s fps into %s", sourceFps, advertisedFps).isEqualTo(maxGap(arrivals))
    }
  }

  /** A camera at 30 behind a 15 fps advertise is halved evenly: every other frame, no doubled holes. */
  @Test
  fun aSourceTwiceTheAdvertisedRateIsHalvedEvenly() {
    val interval = FramePacer.intervalNs(30f)
    val arrivals = jittered(30f, jitterNs = 4_000_000L)
    val admitted = admit(arrivals, 15f)
    // After the bucket's opening burst, the sent rate is the advertised one...
    val steady = admitted.drop(4)
    val seconds = (steady.last() - steady.first()) / 1e9
    assertThat((steady.size - 1) / seconds).isCloseTo(15.0, within(0.1))
    // ...and no hole is longer than two source frames plus their jitter.
    assertThat(maxGap(steady)).isLessThanOrEqualTo(2 * interval + 8_000_000L)
  }

  /** A source faster than the advertise is held to it over time, whatever its rate. */
  @Test
  fun sustainsTheAdvertisedRateFromAnyFasterSource() {
    for (sourceFps in listOf(14.49f, 14.6f, 15f, 30f)) {
      assertThat(sustainedFps(advertisedFps = 8f, sourceFps = sourceFps))
        .`as`("source %s fps", sourceFps)
        .isCloseTo(8.0, within(0.05))
    }
    assertThat(sustainedFps(advertisedFps = 30f, sourceFps = 31f)).isCloseTo(30.0, within(0.05))
  }

  /** A source slower than the advertise passes through untouched, not padded. */
  @Test
  fun neverInventsFramesTheSourceDidNotSend() {
    assertThat(sustainedFps(advertisedFps = 8f, sourceFps = 5f)).isCloseTo(5.0, within(0.05))
  }

  /** After a stall, at most a bucket's worth of frames (two) goes through back to back. */
  @Test
  fun aStallBuysAtMostOneBurst() {
    val pacer = FramePacer()
    val interval = FramePacer.intervalNs(8f)
    assertThat(pacer.tryAdmit(interval, nowNs = 0L)).isTrue()
    val afterStall = 10 * interval
    var admitted = 0
    for (i in 0 until 10) {
      if (pacer.tryAdmit(interval, nowNs = afterStall + i)) admitted += 1
    }
    assertThat(admitted).isEqualTo(FramePacer.BURST_FRAMES.toInt())
  }

  /** Timestamps that go backwards are a new stream: start again rather than refuse it. */
  @Test
  fun aClockThatGoesBackwardsStartsAgain() {
    val pacer = FramePacer()
    val interval = FramePacer.intervalNs(15f)
    repeat(5) { assertThat(pacer.tryAdmit(interval, nowNs = 10_000_000_000L + it * interval)).isTrue() }
    assertThat(pacer.tryAdmit(interval, nowNs = 1_000L)).isTrue()
  }

  @Test
  fun resetForgetsTheLastAdmit() {
    val pacer = FramePacer()
    val interval = FramePacer.intervalNs(8f)
    repeat(FramePacer.BURST_FRAMES.toInt()) { pacer.tryAdmit(interval, nowNs = 0L) }
    assertThat(pacer.tryAdmit(interval, nowNs = 1L)).isFalse()
    pacer.reset()
    assertThat(pacer.tryAdmit(interval, nowNs = 2L)).isTrue()
  }

  @Test
  fun zeroIntervalNeverPaces() {
    val pacer = FramePacer()
    assertThat(FramePacer.intervalNs(0f)).isEqualTo(0L)
    assertThat(pacer.tryAdmit(0L, nowNs = 0L)).isTrue()
    assertThat(pacer.tryAdmit(0L, nowNs = 1L)).isTrue()
  }

  @Test
  fun eightFpsIntervalIsOneHundredTwentyFiveMilliseconds() {
    assertThat(FramePacer.intervalNs(8f)).isEqualTo(125_000_000L)
  }

  /**
   * [frames] timestamps of a source at [fps], each moved by up to [jitterNs] either way and kept in
   * order. Seeded, so a failure replays.
   */
  private fun jittered(fps: Float, jitterNs: Long, frames: Int = 20_000, seed: Int = 7): List<Long> {
    val random = Random(seed)
    val period = 1_000_000_000.0 / fps
    var previous = Long.MIN_VALUE
    return (0 until frames).map { i ->
      val ideal = (i * period).toLong() + 10 * jitterNs
      val t = maxOf(previous + 1, ideal + random.nextLong(-jitterNs, jitterNs + 1))
      previous = t
      t
    }
  }

  private fun admit(arrivals: List<Long>, advertisedFps: Float): List<Long> {
    val pacer = FramePacer()
    val interval = FramePacer.intervalNs(advertisedFps)
    return arrivals.filter { pacer.tryAdmit(interval, nowNs = it) }
  }

  private fun maxGap(times: List<Long>): Long = times.zipWithNext { a, b -> b - a }.max()

  private fun sustainedFps(advertisedFps: Float, sourceFps: Float, frames: Int = 3000): Double {
    val pacer = FramePacer()
    val interval = FramePacer.intervalNs(advertisedFps)
    val arrival = FramePacer.intervalNs(sourceFps)
    var admitted = 0
    for (i in 0 until frames) {
      if (pacer.tryAdmit(interval, nowNs = i * arrival)) admitted += 1
    }
    return admitted / ((frames - 1).toDouble() * arrival / 1_000_000_000.0)
  }
}
