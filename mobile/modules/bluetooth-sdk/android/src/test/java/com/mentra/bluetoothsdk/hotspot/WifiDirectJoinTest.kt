package com.mentra.bluetoothsdk.hotspot

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test

class WifiDirectJoinTest {
    @Test
    fun `usableGroupFrequency keeps non-DFS 2_4 GHz channels`() {
        for (freq in listOf(2412, 2437, 2462, 2472, 2484)) {
            assertThat(WifiDirectJoin.usableGroupFrequency(freq))
                .describedAs("2.4 GHz %d MHz", freq)
                .isEqualTo(freq)
        }
    }

    @Test
    fun `usableGroupFrequency keeps non-DFS 5 GHz UNII-1 and UNII-3 channels`() {
        for (freq in listOf(5180, 5200, 5220, 5240, 5745, 5765, 5785, 5805, 5825)) {
            assertThat(WifiDirectJoin.usableGroupFrequency(freq))
                .describedAs("5 GHz non-DFS %d MHz", freq)
                .isEqualTo(freq)
        }
    }

    @Test
    fun `usableGroupFrequency drops DFS 5 GHz channels`() {
        // UNII-2A (ch 52..64: 5260..5320) and UNII-2C/Extended (ch 100..144: 5500..5720)
        for (freq in listOf(5260, 5280, 5300, 5320, 5500, 5580, 5660, 5700, 5720)) {
            assertThat(WifiDirectJoin.usableGroupFrequency(freq))
                .describedAs("5 GHz DFS %d MHz", freq)
                .isEqualTo(0)
        }
    }

    @Test
    fun `usableGroupFrequency drops 6 GHz channels`() {
        for (freq in listOf(5925, 5955, 6115, 6515, 7115)) {
            assertThat(WifiDirectJoin.usableGroupFrequency(freq))
                .describedAs("6 GHz %d MHz", freq)
                .isEqualTo(0)
        }
    }

    @Test
    fun `usableGroupFrequency drops invalid, boundary-adjacent, and non-positive values`() {
        for (freq in listOf(Int.MIN_VALUE, -1, 0, 2411, 2485, 5179, 5241, 5744, 5826, 5845)) {
            assertThat(WifiDirectJoin.usableGroupFrequency(freq))
                .describedAs("invalid %d MHz", freq)
                .isEqualTo(0)
        }
    }
}
