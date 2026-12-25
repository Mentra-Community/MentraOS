package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.PhotoRequest
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLivePossibleValuesTest {
    @Test fun `Mentra Live drops the values that mean nothing`() {
        val request = PhotoRequest(requestId = "photo-1", iso = 400)
        assertEquals(request.copy(iso = null),
                possible(request.copy(exposureTimeNs = 0.0, aeExposureDivisor = 1, isoCap = 0)))
        val manual = request.copy(exposureTimeNs = 8_000_000.0, aeExposureDivisor = 2, isoCap = 800)
        assertEquals(manual, possible(manual))
    }
}
