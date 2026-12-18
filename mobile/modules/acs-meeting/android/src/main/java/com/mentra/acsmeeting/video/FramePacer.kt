package com.mentra.acsmeeting.video

/**
 * Keeps the long-run rate we hand ACS at or under the rate we advertised, and drops nothing a
 * source at that rate sends.
 *
 * ACS reserves its budget for the rate in the format we declared, so a source that runs faster than
 * that (a 15 fps stream against the 8 fps software-encoder arm, a 30 fps camera against a 15 fps
 * advertise) has to be decimated here rather than inside ACS's encoder. A source at or below the
 * advertised rate needs nothing: every frame it sends is one ACS is waiting for.
 *
 * A token bucket does both. Tokens accrue at the advertised rate, each admitted frame spends one,
 * and the bucket holds [BURST_FRAMES]. A faster source drains it and is then decimated evenly (30
 * into 15 admits every other frame); a source at the advertised rate, however its frames are spaced,
 * never runs it dry while its jitter stays under (BURST_FRAMES − 1) / 2 intervals either way.
 * Nothing is queued, so the pacer adds no latency, only drops.
 *
 * The rule this replaces kept an absolute schedule anchored to the first frame's arrival with no
 * tolerance, and re-anchored it to "now" after any two-interval lag. A 14.5–15 fps source against a
 * 15 fps advertise sits on that grid's edge: every frame that arrived a few milliseconds early was
 * dropped and left a two-interval hole (133 ms at 15 fps). On a Live 2 Teams call at 720p15 that was
 * 212 drops in one sample, the pacer itself reporting `bound=PACER_SHORT`.
 *
 * Time is the frame's capture timestamp where it has one ([AcsFrameSender] passes it), so network
 * and decoder jitter between the glasses and this sink do not count against the source; ACS gets the
 * same timestamp for the frame, so it plays at its captured cadence.
 */
class FramePacer(private val burstFrames: Double = BURST_FRAMES) {
  private var tokens = 0.0
  private var lastNs = UNSET

  @Synchronized
  fun reset() {
    lastNs = UNSET
    tokens = 0.0
  }

  /**
   * True when this frame may go to ACS. [minIntervalNs] is derived from the advertised fps so the
   * long-run rate cannot drift above the format we declared.
   */
  @Synchronized
  fun tryAdmit(minIntervalNs: Long, nowNs: Long = System.nanoTime()): Boolean {
    if (minIntervalNs <= 0) return true
    val last = lastNs
    // A first frame, or a clock that went backwards (a new stream, a hold card's timestamps giving
    // way to the glasses'): start full, as after any long pause.
    if (last == UNSET || nowNs < last) {
      lastNs = nowNs
      tokens = burstFrames - 1.0
      return true
    }
    lastNs = nowNs
    tokens = minOf(burstFrames, tokens + (nowNs - last).toDouble() / minIntervalNs)
    if (tokens < 1.0) return false
    tokens -= 1.0
    return true
  }

  companion object {
    /** Not a legal timestamp. 0 is — [System.nanoTime] can start there in tests. */
    private const val UNSET = Long.MIN_VALUE

    /**
     * How many frames the bucket holds. 2.75 tolerates 0.875 of an interval of jitter either way
     * (29 ms at 30 fps, 58 ms at 15) and lets two frames through back to back after a pause.
     *
     * A quarter short of three on purpose. Decimating 2:1, the bucket's level moves in half tokens;
     * a whole-number capacity would put every other frame exactly on the admit threshold, where a
     * millisecond of jitter decides between an even cadence and a doubled hole. A quarter keeps a
     * quarter of an interval of margin either side.
     */
    const val BURST_FRAMES = 2.75

    fun intervalNs(fps: Float): Long {
      if (fps <= 0f) return 0L
      return (1_000_000_000.0 / fps).toLong()
    }
  }
}
