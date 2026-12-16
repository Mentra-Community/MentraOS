package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveDeliveryPolicy.AckTimeoutAction
import com.mentra.bluetoothsdk.sgcs.MentraLiveDeliveryPolicy.VersionRequestStep
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveDeliveryPolicyTest {
    @Test
    fun theFirstVersionRequestAlwaysGoes() {
        assertEquals(VersionRequestStep.REQUEST, version(attempt = 0, current = 9, connected = false, answered = 1))
    }

    @Test
    fun versionRequestsStopWithTheSessionOrItsAnswer() {
        assertEquals(VersionRequestStep.STOP, version(attempt = 1, current = 2))
        assertEquals(VersionRequestStep.STOP, version(attempt = 1, connected = false))
        assertEquals(VersionRequestStep.STOP, version(attempt = 1, answered = 1))
        assertEquals(VersionRequestStep.REQUEST, version(attempt = 1, answered = 0))
    }

    @Test
    fun versionRequestsGiveUpAfterTheRetries() {
        assertEquals(VersionRequestStep.REQUEST, version(attempt = 3))
        assertEquals(VersionRequestStep.GIVE_UP, version(attempt = 4))
    }

    @Test
    fun anAckTimeoutRetriesThenGivesUp() {
        assertEquals(AckTimeoutAction.RETRY, ack(retryCount = 0))
        assertEquals(AckTimeoutAction.RETRY, ack(retryCount = 2))
        assertEquals(AckTimeoutAction.GIVE_UP, ack(retryCount = 3))
    }

    @Test
    fun anAckTimeoutFromAnEndedSessionDropsTheMessage() {
        assertEquals(AckTimeoutAction.DROP_STALE, ack(current = 2, retryCount = 0))
    }

    @Test
    fun anAckTimeoutForAnotherSendDoesNothing() {
        assertEquals(AckTimeoutAction.NONE, ack(message = 2, current = 2))
    }

    private fun version(
            attempt: Int,
            current: Long = 1,
            connected: Boolean = true,
            answered: Long = -1,
    ) = MentraLiveDeliveryPolicy.versionRequestStep(attempt, 1, current, connected, answered, maxRetries = 3)

    private fun ack(message: Long = 1, current: Long = 1, retryCount: Int = 0) =
            MentraLiveDeliveryPolicy.ackTimeoutAction(message, 1, current, retryCount, maxRetries = 3)
}
