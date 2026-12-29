package com.mentra.acsmeeting.video

/**
 * ACS [RawVideoFrame.setTimestampInTicks] uses Windows / .NET ticks:
 * 100-nanosecond units. A frame with timestamp 0 is "no time", and a run of
 * those makes the Teams jitter buffer hold the last picture until it decides
 * the stream has moved — which looks like a random freeze.
 *
 * Prefer the stream clock when ACS is advancing it (Microsoft's sample does
 * exactly that). Otherwise convert a capture timestamp. Always emit a tick
 * strictly after [lastTicks] so two frames never share a presentation time.
 */
object AcsTimestamp {
  const val NS_PER_TICK = 100L

  fun resolve(streamTicks: Long, captureNs: Long, lastTicks: Long): Long {
    val fromStream = streamTicks > 0
    val fromCapture = captureNs > 0
    val candidate = when {
      fromStream && streamTicks > lastTicks -> streamTicks
      fromCapture -> captureNs / NS_PER_TICK
      else -> lastTicks + 1
    }
    return if (candidate <= lastTicks) lastTicks + 1 else candidate
  }
}

/** One clock per outgoing stream, confined to its serial sender executor. */
internal class CaptureAnchoredTicks(private val captureCadence: Boolean = true) {
  private var lastTicks = 0L
  private var offset: Long? = null
  private var anchored = false

  fun next(streamTicks: Long, captureNs: Long): Long {
    if (!captureCadence) {
      lastTicks = AcsTimestamp.resolve(streamTicks, captureNs, lastTicks)
      return lastTicks
    }

    // Camera time and ACS time have different epochs. Keep the offset across missing
    // stream timestamps so device uptime can never jump the outgoing clock forward.
    val capture = captureNs / AcsTimestamp.NS_PER_TICK
    val projected = offset?.let { capture + it }
    val candidate = when {
      capture <= 0 -> streamTicks
      streamTicks > lastTicks && (!anchored || projected == null || kotlin.math.abs(projected - streamTicks) > REANCHOR_TICKS) -> {
        offset = streamTicks - capture
        anchored = true
        streamTicks
      }
      projected == null || (streamTicks <= lastTicks && kotlin.math.abs(projected - lastTicks) > REANCHOR_TICKS) -> {
        // No stream clock yet, or a new source appeared while it was unavailable.
        // Use relative capture time until ACS supplies a usable clock.
        offset = lastTicks + 1 - capture
        anchored = false
        lastTicks + 1
      }
      else -> projected
    }
    lastTicks = AcsTimestamp.resolve(candidate, 0, lastTicks)
    return lastTicks
  }

  private companion object {
    // Hand-off jitter is below 100 ms. A change of source can shift the clock by seconds.
    const val REANCHOR_TICKS = 2_500_000L
  }
}
