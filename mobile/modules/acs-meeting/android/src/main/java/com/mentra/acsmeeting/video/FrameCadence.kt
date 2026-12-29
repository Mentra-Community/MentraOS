package com.mentra.acsmeeting.video

import kotlin.math.roundToInt

/**
 * The spacing of consecutive frames at one point of the video path, as a distribution.
 *
 * A frame rate says how many frames passed; it does not say whether they were evenly spaced, and a
 * 30 fps stream that arrives as bursts of five every 170 ms plays as a freeze at the far end. So
 * each hop records the interval since its previous frame, and [summary] reports the shape: median,
 * tails, the longest hole, how many frames came in a burst (under [BURST_MS] after the previous
 * one) and how many holes passed 50, 100 and 200 ms.
 *
 * Bounded: it keeps the last [capacity] intervals (a little over 30 s at 30 fps). Synchronized, so
 * one thread can feed it while another summarises it.
 */
class FrameCadence(private val capacity: Int = 1024) {
  private val intervals = DoubleArray(capacity)
  private var count = 0
  private var index = 0
  private var last = Long.MIN_VALUE

  /** Records a frame seen at [at] (nanoseconds on any one clock; `100 ns` ticks via [onTicks]). */
  @Synchronized
  fun onFrame(at: Long) {
    val previous = last
    last = at
    if (previous == Long.MIN_VALUE) return
    push((at - previous) / 1_000_000.0)
  }

  /** ACS ticks are 100 ns. */
  fun onTicks(ticks: Long) = onFrame(ticks * AcsTimestamp.NS_PER_TICK)

  @Synchronized
  fun reset() {
    count = 0
    index = 0
    last = Long.MIN_VALUE
  }

  private fun push(ms: Double) {
    intervals[index] = ms
    index = (index + 1) % capacity
    if (count < capacity) count += 1
  }

  data class Summary(
    val n: Int,
    val p50: Double,
    val p95: Double,
    val p99: Double,
    val max: Double,
    val bursts: Int,
    val over50: Int,
    val over100: Int,
    val over200: Int,
  ) {
    override fun toString(): String =
      if (n == 0) "na" else "n=$n p50=${r(p50)} p95=${r(p95)} p99=${r(p99)} max=${r(max)} " +
        "burst=$bursts gt50=$over50 gt100=$over100 gt200=$over200"

    private fun r(v: Double) = ((v * 10).roundToInt() / 10.0).toString()
  }

  @Synchronized
  fun summary(): Summary {
    if (count == 0) return Summary(0, 0.0, 0.0, 0.0, 0.0, 0, 0, 0, 0)
    val sorted = intervals.copyOf(count).also { it.sort() }
    fun q(p: Double) = sorted[((sorted.size - 1) * p).roundToInt().coerceIn(0, sorted.lastIndex)]
    return Summary(
      n = count,
      p50 = q(0.50),
      p95 = q(0.95),
      p99 = q(0.99),
      max = sorted.last(),
      bursts = sorted.count { it < BURST_MS },
      over50 = sorted.count { it > 50.0 },
      over100 = sorted.count { it > 100.0 },
      over200 = sorted.count { it > 200.0 },
    )
  }

  companion object {
    /** A third of a 30 fps interval: closer than this, two frames arrived together. */
    const val BURST_MS = 10.0
  }
}
