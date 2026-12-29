package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveHeartbeatPolicy.HeartbeatActions
import com.mentra.bluetoothsdk.sgcs.MentraLiveHeartbeatPolicy.SocStep
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveHeartbeatPolicyTest {
    @Test
    fun aSocThatIsNotReadyReportsNoBattery() {
        assertEquals(HeartbeatActions(SocStep.NOT_READY, false), actions(ready = 0, battery = 80))
        assertEquals(HeartbeatActions(SocStep.NOT_READY, false), actions(ready = 0, battery = 0))
        assertEquals(HeartbeatActions(SocStep.NOT_READY, false), actions(ready = 0, battery = 21))
    }

    @Test
    fun aLowBatteryWhileNotReadyFailsPairing() {
        assertEquals(SocStep.NOT_READY_BATTERY_TOO_LOW, actions(ready = 0, battery = 1).soc)
        assertEquals(SocStep.NOT_READY_BATTERY_TOO_LOW, actions(ready = 0, battery = 20).soc)
    }

    @Test
    fun aReadySocStartsTheExchangeOnlyBeforeGlassesReady() {
        assertEquals(HeartbeatActions(SocStep.SEND_PHONE_READY, true), actions(ready = 1, glassesReady = false))
        assertEquals(HeartbeatActions(SocStep.ALREADY_READY, true), actions(ready = 1, glassesReady = true))
    }

    @Test
    fun batteryNeedsBothFields() {
        assertEquals(false, actions(ready = 1, battery = -1).updateBattery)
        assertEquals(false, actions(ready = 1, charging = -1).updateBattery)
        assertEquals(HeartbeatActions(SocStep.NONE, true), actions(ready = 2))
    }

    private fun actions(ready: Int, battery: Int = 50, charging: Int = 0, glassesReady: Boolean = false) =
            MentraLiveHeartbeatPolicy.heartbeatActions(ready, battery, charging, glassesReady)
}
