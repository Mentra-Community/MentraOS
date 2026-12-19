package com.mentra.bluetoothsdk.hotspot

import android.content.Intent
import android.net.NetworkInfo
import android.net.wifi.p2p.WifiP2pManager
import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkInfo

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class WifiDirectJoinStateTest {
    private companion object {
        /** ConnectivityManager.TYPE_WIFI_P2P, hidden from apps. */
        const val TYPE_WIFI_P2P = 13
    }

    private fun broadcast(state: NetworkInfo.DetailedState): Intent =
        Intent(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION).putExtra(
            WifiP2pManager.EXTRA_NETWORK_INFO,
            ShadowNetworkInfo.newInstance(state, TYPE_WIFI_P2P, 0, true, false),
        )

    @Test
    fun `a FAILED broadcast ends the attempt, so the join connects again`() {
        val progress = WifiDirectJoin.ConnectProgress()
        val states = listOf(NetworkInfo.DetailedState.CONNECTING, NetworkInfo.DetailedState.FAILED)
            .map { WifiDirectJoin.connectionState(broadcast(it))!! }
        assertThat(states).containsExactly("CONNECTING", "FAILED")
        assertThat(progress.ended(states[0])).isFalse()
        assertThat(progress.ended(states[1])).isTrue()
    }

    @Test
    fun `a broadcast without a state leaves it to the OS to ask`() {
        assertThat(WifiDirectJoin.connectionState(Intent(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION))).isNull()
    }
}
