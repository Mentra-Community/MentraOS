package com.mentra.bluetoothsdk

import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceMapTest {
    /** The scan row that JS hands back to connect: the pairing flow needs its capability before pairing_info. */
    @Test fun `a selected scan row keeps its secure pairing capability`() {
        val row = Device(
                model = DeviceModel.MENTRA_LIVE,
                name = "Mentra_Live_0BB0",
                address = "AA:BB:CC:DD:0B:B0",
                pairingMode = true,
                pairingCode = "1A2B",
                securePairingCapable = true,
        )
        assertEquals(row, Device.fromMap(row.toMap()))
    }

    @Test fun `a Mentra Live 2 scan row is not rewritten as Mentra Live`() {
        val row = Device.fromMap(mapOf("model" to "Mentra Live 2", "name" to "Anything_03BE"))
        assertEquals(DeviceModel.MENTRA_LIVE, row?.model)
        assertEquals("Mentra Live 2", row?.toMap()?.get("model"))
    }

    @Test fun `an unsupported Mentra product is not rewritten as Mentra Live`() {
        val row = Device.fromMap(mapOf("model" to "Unsupported Mentra", "name" to "Future_0001"))
        assertEquals(DeviceModel.UNSUPPORTED, row?.model)
        assertEquals("Unsupported Mentra", row?.toMap()?.get("model"))
    }
}
