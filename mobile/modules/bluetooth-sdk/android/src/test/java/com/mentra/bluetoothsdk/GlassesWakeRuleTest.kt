package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.sgcs.GlassesWakeRule
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class GlassesWakeRuleTest {
    private fun wakes(json: String) = GlassesWakeRule.wakes(JSONObject(json))

    @Test
    fun `service app commands wake the glasses, periodic and BES-only messages never do`() {
        assertEquals(true, wakes("""{"type":"request_version"}"""))
        assertEquals(true, wakes("""{"type":"take_photo","requestId":"p1"}"""))
        assertEquals(false, wakes("""{"type":"ping"}"""))
        assertEquals(false, wakes("""{"type":"msg_ack","mId":7}"""))
        assertEquals(false, wakes("""{"type":"pair_select"}"""))
        assertEquals(false, wakes("""{"C":"cs_batv","V":1,"B":""}"""))
    }
}
