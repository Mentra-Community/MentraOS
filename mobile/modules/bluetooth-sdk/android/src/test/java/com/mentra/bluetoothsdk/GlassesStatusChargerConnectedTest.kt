package com.mentra.bluetoothsdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class GlassesStatusChargerConnectedTest {
    @Test
    fun `charger connected is absent from glasses that don't say, and kept apart from charging`() {
        val unknown = GlassesStatus.fromMap(emptyMap())
        assertNull(unknown.chargerConnected)
        assertFalse(unknown.toMap().containsKey("chargerConnected"))
        val full = GlassesStatus.fromMap(mapOf("charging" to false, "chargerConnected" to true))
        assertEquals(true, full.chargerConnected)
        assertEquals(false, full.charging)
        assertEquals(true, full.toMap()["chargerConnected"])
        assertEquals(true, GlassesStatusUpdate(chargerConnected = true).toMap()["chargerConnected"])
        assertFalse(GlassesStatusUpdate(charging = true).toMap().containsKey("chargerConnected"))
    }
}
