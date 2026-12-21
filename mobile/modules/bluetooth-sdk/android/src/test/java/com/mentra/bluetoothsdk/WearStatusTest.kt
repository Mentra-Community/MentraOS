package com.mentra.bluetoothsdk

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test

class WearStatusTest {
    @Test
    fun `a report is taken at its word unless the sensor isn't sensing or hasn't settled`() {
        assertThat(WearStore.derive(on = true, sensing = null, confirmed = null)).isEqualTo(WearState.WORN)
        assertThat(WearStore.derive(on = false, sensing = null, confirmed = null)).isEqualTo(WearState.NOT_WORN)
        assertThat(WearStore.derive(on = true, sensing = true, confirmed = true)).isEqualTo(WearState.WORN)
        assertThat(WearStore.derive(on = true, sensing = false, confirmed = true)).isEqualTo(WearState.UNKNOWN)
        assertThat(WearStore.derive(on = false, sensing = true, confirmed = false)).isEqualTo(WearState.UNKNOWN)
    }

    @Test
    fun `a change is announced once, with its new state and its new time together`() {
        val before = WearStatus(WearState.NOT_WORN, 1_000L)
        // applyState stores the time first: the dispatch can see the new time with the old state.
        val midWrite = WearStatus(WearState.NOT_WORN, 2_000L)
        val after = WearStatus(WearState.WORN, 2_000L)

        assertThat(WearStore.isNewState(before, midWrite)).isFalse()
        assertThat(WearStore.isNewState(midWrite, after)).isTrue()
        assertThat(WearStore.isNewState(after, after)).isFalse()
        assertThat(WearStore.isNewState(null, after)).isFalse()
    }

    @Test
    fun `connected glasses carry the wear state and an unknown one reads as unknown`() {
        val worn = GlassesRuntimeState.from(GlassesStatus.fromMap(mapOf("connected" to true, "wearState" to "worn")))
        val odd = GlassesRuntimeState.from(GlassesStatus.fromMap(mapOf("connected" to true, "wearState" to "sideways")))

        assertThat((worn as GlassesRuntimeState.Connected).wearState).isEqualTo(WearState.WORN)
        assertThat((odd as GlassesRuntimeState.Connected).wearState).isEqualTo(WearState.UNKNOWN)
        assertThat(GlassesStatus.fromMap(mapOf("wearState" to "not_worn")).toMap()["wearState"]).isEqualTo("not_worn")
    }

    @Test
    fun `a timeout the glasses never reported is absent from the map, as null is`() {
        val settings = WearSettings(true, false, null, WearSupport(wearSensor = true, unwornPowerOffTimeout = false))
        assertThat(settings.toMap()).doesNotContainKey("unwornPowerOffTimeoutMs")
        assertThat(settings.copy(unwornPowerOffTimeoutMs = 300_000).toMap()["unwornPowerOffTimeoutMs"]).isEqualTo(300_000)
        assertThat(WearStatus(WearState.UNKNOWN, null).toMap()).isEqualTo(mapOf("state" to "unknown"))
    }
}
