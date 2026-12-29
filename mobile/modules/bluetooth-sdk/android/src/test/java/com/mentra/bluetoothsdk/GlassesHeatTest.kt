package com.mentra.bluetoothsdk

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test

class GlassesHeatTest {
    @Test
    fun `connected glasses report the heat state and an unknown one reads as ok`() {
        val hot = GlassesRuntimeState.from(GlassesStatus.fromMap(mapOf("connected" to true, "heat" to "hot")))
        val unknown = GlassesRuntimeState.from(GlassesStatus.fromMap(mapOf("connected" to true, "heat" to "warm")))

        assertThat((hot as GlassesRuntimeState.Connected).heat).isEqualTo(GlassesHeat.HOT)
        assertThat((unknown as GlassesRuntimeState.Connected).heat).isEqualTo(GlassesHeat.OK)
    }
}
