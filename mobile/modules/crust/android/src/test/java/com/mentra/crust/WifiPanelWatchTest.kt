package com.mentra.crust

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WifiPanelWatchTest {
  private var clock = 0L
  private val queue = mutableListOf<Pair<Long, Runnable>>()
  private val watch =
      WifiPanelWatch(
          schedule = { r, ms -> queue.add(clock + ms to r) },
          cancel = { r -> queue.removeAll { it.second === r } },
          now = { clock },
      )

  /** Run what is due up to [until], in order. */
  private fun advance(until: Long) {
    while (true) {
      val next = queue.filter { it.first <= until }.minByOrNull { it.first } ?: break
      queue.remove(next)
      clock = next.first
      next.second.run()
    }
    clock = until
  }

  @Test
  fun closesThePanelOnceTheRadioReadsOn() {
    var wifi = false
    var closed = 0
    watch.start({ wifi }, { closed++ })
    advance(2_000)
    assertEquals(0, closed)
    wifi = true
    advance(2_500)
    assertEquals(1, closed)
    assertFalse(watch.watching)
    advance(10_000)
    assertEquals(1, closed)
  }

  @Test
  fun thePanelReturningStopsTheWatch() {
    var wifi = false
    var closed = 0
    watch.start({ wifi }, { closed++ })
    advance(1_000)
    assertTrue(watch.watching)
    // Dismissed without Wi-Fi: the activity result stops it, so Wi-Fi turned on later doesn't pull Mentra forward.
    watch.stop()
    wifi = true
    advance(60_000)
    assertEquals(0, closed)
    assertFalse(watch.watching)
    assertTrue(queue.isEmpty())
  }

  @Test
  fun givesUpAfterTheLimit() {
    var closed = 0
    var wifi = false
    watch.start({ wifi }, { closed++ })
    advance(WifiPanelWatch.LIMIT_MS + 1_000)
    assertFalse(watch.watching)
    wifi = true
    advance(WifiPanelWatch.LIMIT_MS + 10_000)
    assertEquals(0, closed)
  }

  @Test
  fun startingAgainReplacesTheEarlierWatch() {
    var first = 0
    var second = 0
    var wifi = false
    watch.start({ wifi }, { first++ })
    watch.start({ wifi }, { second++ })
    wifi = true
    advance(1_000)
    assertEquals(0, first)
    assertEquals(1, second)
  }
}
