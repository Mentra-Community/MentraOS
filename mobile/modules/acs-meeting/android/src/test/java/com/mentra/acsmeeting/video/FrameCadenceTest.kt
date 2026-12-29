package com.mentra.acsmeeting.video

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test

class FrameCadenceTest {
  @Test
  fun anEvenStreamHasNoBurstsOrHoles() {
    val c = FrameCadence()
    repeat(100) { c.onFrame(it * 33_333_333L) }
    val s = c.summary()
    assertThat(s.n).isEqualTo(99)
    assertThat(s.p50).isBetween(33.0, 33.5)
    assertThat(s.max).isBetween(33.0, 33.5)
    assertThat(s.bursts).isZero()
    assertThat(s.over50).isZero()
  }

  /** Five frames back to back every 166 ms: the same 30 fps, and what plays as a freeze. */
  @Test
  fun burstsAndHolesAreCounted() {
    val c = FrameCadence()
    var t = 0L
    repeat(20) {
      repeat(5) { t += 1_000_000L; c.onFrame(t) }
      t += 161_000_000L
    }
    val s = c.summary()
    assertThat(s.bursts).isGreaterThanOrEqualTo(75)
    assertThat(s.over100).isEqualTo(19)
    assertThat(s.over200).isZero()
    assertThat(s.max).isBetween(161.0, 163.0)
  }

  @Test
  fun ticksAreHundredNanoseconds() {
    val c = FrameCadence()
    c.onTicks(0)
    c.onTicks(333_333)
    assertThat(c.summary().p50).isBetween(33.3, 33.4)
  }

  @Test
  fun resetForgetsThePreviousFrame() {
    val c = FrameCadence()
    c.onFrame(0)
    c.reset()
    c.onFrame(5_000_000_000L)
    assertThat(c.summary().n).isZero()
  }
}
