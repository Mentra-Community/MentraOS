package com.mentra.crust.utils

import java.text.ParseException
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import kotlin.math.abs
import kotlin.math.roundToLong

/**
 * Capture-time metadata for media saved to the Android gallery.
 *
 * On Android 11+ MediaProvider rescans a file when its row is published (IS_PENDING 1 -> 0) and
 * replaces DATE_TAKEN with what the file itself says, so the DATE_TAKEN passed at insert is lost:
 *  - JPEG: EXIF DateTimeOriginal. Without OffsetTimeOriginal that time has no zone, and
 *    MediaProvider guesses the zone from the file's mtime. For a file copied off the glasses later,
 *    the mtime is the copy time, so the photo lands at the copy time (copied within 24 h) or gets no
 *    DATE_TAKEN at all (later).
 *  - MP4: the movie header creation time, which is UTC and needs no help.
 *  - DATE_MODIFIED is always the file's mtime.
 *
 * Galleries that sort by these columns therefore need the capture time in the file itself.
 */
object GalleryCaptureTime {
  private const val MINUTE_MILLIS = 60_000L
  private const val ZONE_STEP_MILLIS = 15 * MINUTE_MILLIS
  /** UTC-12:00 to UTC+14:00 is the full range of real time zones. */
  private const val MIN_OFFSET_MILLIS = -12 * 60 * MINUTE_MILLIS
  private const val MAX_OFFSET_MILLIS = 14 * 60 * MINUTE_MILLIS

  private fun exifFormat() =
          SimpleDateFormat("yyyy:MM:dd HH:mm:ss", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
            isLenient = false
          }

  /**
   * The UTC offset ("+HH:MM") of an EXIF wall-clock time, given the real instant it was captured.
   *
   * The glasses write EXIF times in their own local zone and record no offset. The capture
   * instant comes from the same clock, so the difference between the two is the zone offset, up to
   * the few seconds between the sensor exposure and the file write. Rounding to 15 minutes (the
   * finest zone step) removes those seconds. Returns null when the EXIF time cannot be parsed or the
   * difference is not a real zone offset (for example a clock change between the two).
   */
  fun utcOffsetOf(exifDateTime: String?, captureTimeMillis: Long): String? {
    if (exifDateTime.isNullOrBlank() || captureTimeMillis <= 0) return null
    val wallClockAsUtc =
            try {
              exifFormat().parse(exifDateTime.trim())?.time ?: return null
            } catch (_: ParseException) {
              return null
            }
    val offset =
            ((wallClockAsUtc - captureTimeMillis).toDouble() / ZONE_STEP_MILLIS).roundToLong() *
                    ZONE_STEP_MILLIS
    if (offset < MIN_OFFSET_MILLIS || offset > MAX_OFFSET_MILLIS) return null
    val minutes = abs(offset) / MINUTE_MILLIS
    return String.format(
            Locale.US,
            "%s%02d:%02d",
            if (offset < 0) "-" else "+",
            minutes / 60,
            minutes % 60,
    )
  }

  /** An EXIF date-time string for [millis] in UTC, to pair with offset "+00:00". */
  fun exifDateTimeUtc(millis: Long): String = exifFormat().format(java.util.Date(millis))
}
