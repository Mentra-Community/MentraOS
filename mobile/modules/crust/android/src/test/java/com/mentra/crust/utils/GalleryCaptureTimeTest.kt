package com.mentra.crust.utils

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GalleryCaptureTimeTest {
  /** 2026-11-14 05:14:13 UTC, a Mentra Live photo whose EXIF says "2026:11:14 05:14:13". */
  private val capture = 1_794_633_253_000L

  @Test fun `glasses on UTC give a zero offset despite the seconds between exposure and file write`() {
    assertEquals("+00:00", GalleryCaptureTime.utcOffsetOf("2026:11:14 05:14:13", capture))
    assertEquals("+00:00", GalleryCaptureTime.utcOffsetOf("2026:11:14 05:14:11", capture + 2_400))
  }

  @Test fun `a local wall clock gives its zone offset`() {
    // Pacific Standard Time: 21:14:13 on the 13th is 05:14:13 UTC on the 14th.
    assertEquals("-08:00", GalleryCaptureTime.utcOffsetOf("2026:11:13 21:14:13", capture))
    // India: +05:30.
    assertEquals("+05:30", GalleryCaptureTime.utcOffsetOf("2026:11:14 10:44:13", capture))
    // Chatham Islands daylight time: +13:45.
    assertEquals("+13:45", GalleryCaptureTime.utcOffsetOf("2026:11:14 18:59:13", capture))
  }

  @Test fun `no offset when the difference is not a real time zone or the time is unreadable`() {
    assertNull(GalleryCaptureTime.utcOffsetOf("2026:11:15 20:14:13", capture)) // +39 h
    assertNull(GalleryCaptureTime.utcOffsetOf("2026:11:13 16:14:13", capture)) // -13 h
    assertNull(GalleryCaptureTime.utcOffsetOf("    :  :     :  :  ", capture))
    assertNull(GalleryCaptureTime.utcOffsetOf("2026-11-14T05:14:13", capture))
    assertNull(GalleryCaptureTime.utcOffsetOf(null, capture))
    assertNull(GalleryCaptureTime.utcOffsetOf("2026:11:14 05:14:13", 0))
  }

  @Test fun `formats a capture time as an EXIF date in UTC`() {
    assertEquals("2026:11:14 05:14:13", GalleryCaptureTime.exifDateTimeUtc(capture))
  }
}
