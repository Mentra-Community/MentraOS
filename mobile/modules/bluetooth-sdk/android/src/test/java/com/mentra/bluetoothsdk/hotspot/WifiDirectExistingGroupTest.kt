package com.mentra.bluetoothsdk.hotspot

import com.mentra.bluetoothsdk.hotspot.WifiDirectJoin.ExistingGroup
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.Test

class WifiDirectExistingGroupTest {
    @Test
    fun `the glasses' group the phone is still in is joined as it is`() {
        assertThat(WifiDirectJoin.existingGroup("DIRECT-ML-Eenp", isOwner = false, ssid = "DIRECT-ML-Eenp"))
            .isEqualTo(ExistingGroup.ADOPT)
    }

    @Test
    fun `any other group is left before connecting`() {
        assertThat(WifiDirectJoin.existingGroup("DIRECT-ML-old1", isOwner = false, ssid = "DIRECT-ML-Eenp"))
            .isEqualTo(ExistingGroup.REMOVE)
        assertThat(WifiDirectJoin.existingGroup("DIRECT-ML-Eenp", isOwner = true, ssid = "DIRECT-ML-Eenp"))
            .isEqualTo(ExistingGroup.REMOVE)
    }

    @Test
    fun `no group, nothing to do`() {
        assertThat(WifiDirectJoin.existingGroup(null, isOwner = false, ssid = "DIRECT-ML-Eenp")).isEqualTo(ExistingGroup.NONE)
    }

    @Test
    fun `the join goes on once the OS's broadcast announces the group gone`() {
        val order = mutableListOf<String>()
        WifiDirectJoin.removeThenConfirm(
            remove = { order += "remove" },
            awaitGone = { order += "gone"; true },
            groupLeft = { order += "checked"; true },
        )
        // A question asked after the broadcast can still list the group the OS is tearing down.
        assertThat(order).containsExactly("remove", "gone")
    }

    @Test
    fun `a group that ends on its own while the phone removes it does not fail the join`() {
        // The lab's Mentra Live 2 run of 2026-12-20: the glasses ended the old group as the phone asked to
        // remove it, so the OS refused the removal of a group it no longer had, then announced it gone.
        var refused = false
        WifiDirectJoin.removeThenConfirm(
            remove = { refused = true },
            awaitGone = { true },
            groupLeft = { error("asked after the broadcast") },
        )
        assertThat(refused).isTrue()
    }

    @Test
    fun `without a broadcast in time, the OS's state decides`() {
        WifiDirectJoin.removeThenConfirm({}, { false }, { false })
        assertThatThrownBy { WifiDirectJoin.removeThenConfirm({}, { false }, { true }) }
            .hasMessageContaining("wifi_direct_other_group_not_removed")
    }
}
