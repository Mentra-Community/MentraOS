package com.mentra.bluetoothsdk.sgcs

/** When Mentra Live retries a message to the glasses, and when it gives up. */
internal object MentraLiveDeliveryPolicy {
    enum class VersionRequestStep {
        /** The session ended or this session's version_info arrived. */
        STOP,
        /** Every attempt went unanswered: report the request undelivered. */
        GIVE_UP,
        /** Ask (again). */
        REQUEST,
    }

    /**
     * The next step of asking for version_info until it arrives. Only this session's answer stops
     * it: a build cached from the previous connection says nothing about whether this request
     * arrived. The first attempt always asks.
     */
    fun versionRequestStep(
            attempt: Int,
            sessionGeneration: Long,
            currentGeneration: Long,
            connected: Boolean,
            answeredSession: Long,
            maxRetries: Int,
    ): VersionRequestStep {
        if (attempt > 0) {
            if (sessionGeneration != currentGeneration || !connected) return VersionRequestStep.STOP
            if (answeredSession == sessionGeneration) return VersionRequestStep.STOP
        }
        if (attempt > maxRetries) return VersionRequestStep.GIVE_UP
        return VersionRequestStep.REQUEST
    }

    enum class AckTimeoutAction {
        /** The timer belongs to another send of the message: leave it. */
        NONE,
        /** Send the message again. */
        RETRY,
        /** Every retry went unacknowledged: drop it and report it undelivered. */
        GIVE_UP,
        /** The message's BLE session is over: drop it without reporting. */
        DROP_STALE,
    }

    /**
     * What an ACK timeout armed in [timerGeneration] does to a message still waiting for its ACK,
     * sent in [messageGeneration], now that the BLE session is [currentGeneration].
     */
    fun ackTimeoutAction(
            messageGeneration: Long,
            timerGeneration: Long,
            currentGeneration: Long,
            retryCount: Int,
            maxRetries: Int,
    ): AckTimeoutAction =
            when {
                messageGeneration != timerGeneration -> AckTimeoutAction.NONE
                timerGeneration != currentGeneration -> AckTimeoutAction.DROP_STALE
                retryCount < maxRetries -> AckTimeoutAction.RETRY
                else -> AckTimeoutAction.GIVE_UP
            }
}
