package com.mentra.glassesmedia.publisher

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WhipOfferRequestTest {
  @Test
  fun `the offer carries the bearer token only when there is one`() {
    val endpoint = "https://ingest.example/whip"
    assertEquals("Bearer secret", PhoneWhipPublisher.offerRequest(endpoint, "v=0", "secret").header("Authorization"))
    assertNull(PhoneWhipPublisher.offerRequest(endpoint, "v=0", null).header("Authorization"))
  }
}
