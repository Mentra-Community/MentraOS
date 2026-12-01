package com.mentra.bluetoothsdk.hotspot

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.Test

class WifiDirectJoinRetryTest {
    @Test
    fun `an attempt ends only once it was connecting`() {
        val progress = WifiDirectJoin.ConnectProgress()
        assertThat(progress.ended("DISCONNECTED")).isFalse()
        assertThat(progress.ended("CONNECTING")).isFalse()
        assertThat(progress.ended("DISCONNECTED")).isTrue()
    }

    @Test
    fun `an attempt the OS ended is tried again with the time left`() {
        var now = 0L
        val given = mutableListOf<Long>()
        WifiDirectJoin.joinWithin(20_000L, { now }) { remaining ->
            given += remaining
            now += 10_500L
            given.size == 2
        }
        assertThat(given).containsExactly(20_000L, 9_500L)
    }

    @Test
    fun `the join times out once the budget is spent`() {
        var now = 0L
        var attempts = 0
        assertThatThrownBy {
            WifiDirectJoin.joinWithin(20_000L, { now }) {
                attempts++
                now += 10_500L
                false
            }
        }.hasMessageContaining("wifi_direct_join_timeout")
        assertThat(attempts).isEqualTo(2)
    }
}
