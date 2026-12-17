package com.mentra.crust.utils

import android.media.ExifInterface
import android.os.Build
import java.io.FileDescriptor

/** Writes the capture time zone into a JPEG's EXIF; see [GalleryCaptureTime]. */
object GalleryCaptureExif {
  /**
   * Adds the UTC offset of DateTimeOriginal, DateTime and DateTimeDigitized where the camera left
   * it out, or writes DateTimeOriginal in UTC when there is none. [descriptor] must be a writable,
   * seekable JPEG. Returns true when the file was rewritten.
   */
  fun addCaptureTimeOffsets(descriptor: FileDescriptor, captureTimeMillis: Long): Boolean {
    // ExifInterface reads and writes the offset tags from Android 11 on.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
    val exif = ExifInterface(descriptor)
    var changed = false
    if (exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL).isNullOrBlank()) {
      exif.setAttribute(
              ExifInterface.TAG_DATETIME_ORIGINAL,
              GalleryCaptureTime.exifDateTimeUtc(captureTimeMillis),
      )
      exif.setAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL, "+00:00")
      changed = true
    }
    for ((timeTag, offsetTag) in
            listOf(
                    ExifInterface.TAG_DATETIME_ORIGINAL to ExifInterface.TAG_OFFSET_TIME_ORIGINAL,
                    ExifInterface.TAG_DATETIME to ExifInterface.TAG_OFFSET_TIME,
                    ExifInterface.TAG_DATETIME_DIGITIZED to ExifInterface.TAG_OFFSET_TIME_DIGITIZED,
            )) {
      if (!exif.getAttribute(offsetTag).isNullOrBlank()) continue
      val offset =
              GalleryCaptureTime.utcOffsetOf(exif.getAttribute(timeTag), captureTimeMillis)
                      ?: continue
      exif.setAttribute(offsetTag, offset)
      changed = true
    }
    if (changed) exif.saveAttributes()
    return changed
  }
}
