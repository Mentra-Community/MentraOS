package com.mentra.bluetoothsdk.sgcs

import java.util.UUID

/**
 * Mentra Live's readiness exchange on one BLE session: the cs_hrt checks that poll the SOC until
 * it boots, and the phone_ready exchange the phone is waiting on. Every phone_ready carries the
 * pending exchange's readyId until the matching glasses_ready arrives, so retries and the copies
 * the BES buffers while the glasses boot are one exchange: the glasses reset their transport once
 * for it and answer later copies without resetting.
 */
internal class MentraLiveReadinessSession(
        private val scheduler: MentraLiveScheduler,
        private val checkIntervalMs: Long,
        private val newReadyId: () -> String = { UUID.randomUUID().toString() },
) {
    /** The exchange the phone is waiting on, or null when none is. */
    var pendingReadyId: String? = null
        private set
    /** `sid` of the glasses process whose glasses_ready this session last handled. */
    private var readySessionId: String? = null

    private var checks: Cancellable? = null

    /** The readyId the next phone_ready carries: the pending exchange's, or a new exchange's. */
    fun phoneReadyId(): String = (pendingReadyId ?: newReadyId()).also { pendingReadyId = it }

    /**
     * What to do with a glasses_ready ([MentraLiveReadinessExchange.glassesReadyAction]). An
     * accepted one ends the exchange it answers and records the process that sent it.
     */
    fun admitGlassesReady(linked: Boolean, readyId: String?, sid: String?): MentraLiveReadinessExchange.GlassesReadyAction {
        val action =
                MentraLiveReadinessExchange.glassesReadyAction(
                        linked = linked,
                        readyId = readyId,
                        sid = sid,
                        pendingReadyId = pendingReadyId,
                        readySessionId = readySessionId,
                )
        when (action) {
            MentraLiveReadinessExchange.GlassesReadyAction.IGNORE_NO_LINK,
            MentraLiveReadinessExchange.GlassesReadyAction.IGNORE_REPEATED -> return action
            MentraLiveReadinessExchange.GlassesReadyAction.ACCEPT_ANSWER -> pendingReadyId = null
            MentraLiveReadinessExchange.GlassesReadyAction.ACCEPT -> Unit
        }
        readySessionId = sid
        return action
    }

    /** The BLE session ended: so did its exchange. */
    fun resetExchange() {
        pendingReadyId = null
        readySessionId = null
    }

    /**
     * Polls now and then every [checkIntervalMs] while [check] returns true. [check] gets the
     * number of this poll, from 1. Replaces checks already running.
     */
    fun startChecks(check: (Int) -> Boolean) {
        checks?.cancel()
        var number = 0
        lateinit var poll: () -> Unit
        poll = {
            number++
            checks = if (check(number)) scheduler.schedule(checkIntervalMs, poll) else checks
        }
        checks = scheduler.schedule(0, poll)
    }

    /** Stops the checks; true if they were started since the last stop, even if they ended. */
    fun stopChecks(): Boolean {
        val started = checks ?: return false
        started.cancel()
        checks = null
        return true
    }
}
