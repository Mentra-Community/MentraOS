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
    fun `the join goes on only after the OS reports the group gone`() {
        val order = mutableListOf<String>()
        WifiDirectJoin.removeThenConfirm(
            remove = { order += "remove"; true },
            awaitGone = { order += "gone" },
            groupLeft = { order += "checked"; false },
        )
        assertThat(order).containsExactly("remove", "gone", "checked")
    }

    @Test
    fun `a group still there, or a refused removal, fails the join`() {
        assertThatThrownBy { WifiDirectJoin.removeThenConfirm({ true }, {}, { true }) }
            .hasMessageContaining("wifi_direct_other_group_not_removed")
        var waited = false
        assertThatThrownBy { WifiDirectJoin.removeThenConfirm({ false }, { waited = true }, { false }) }
            .hasMessageContaining("wifi_direct_other_group_not_removed")
        assertThat(waited).isFalse()
    }
}
