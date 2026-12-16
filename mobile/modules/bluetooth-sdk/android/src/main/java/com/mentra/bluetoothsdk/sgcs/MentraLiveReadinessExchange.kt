package com.mentra.bluetoothsdk.sgcs

/** Mentra Live's phone_ready / glasses_ready exchange. */
internal object MentraLiveReadinessExchange {
    enum class GlassesReadyAction {
        /** No link: a glasses_ready left over from a dropped one. */
        IGNORE_NO_LINK,
        /** Repeats an exchange the glasses process already reset for. */
        IGNORE_REPEATED,
        /** Answers the exchange the phone is waiting on: that exchange is over. */
        ACCEPT_ANSWER,
        /** An unsolicited glasses_ready, or one from a new glasses process. */
        ACCEPT,
    }

    /**
     * A glasses_ready that echoes a readyId answers a phone_ready exchange. The answer to the
     * exchange the phone is waiting on, and any answer from a glasses process other than the one
     * this link last handled (an asg restart resets for every exchange it first sees), followed a
     * transport reset. Any other answer repeats an exchange that process already reset for, or one
     * superseded by the pending exchange, whose answer is still to come.
     */
    fun glassesReadyAction(
            linked: Boolean,
            readyId: String?,
            sid: String?,
            pendingReadyId: String?,
            readySessionId: String?,
    ): GlassesReadyAction =
            when {
                !linked -> GlassesReadyAction.IGNORE_NO_LINK
                readyId == null -> GlassesReadyAction.ACCEPT
                readyId != pendingReadyId && sid == readySessionId -> GlassesReadyAction.IGNORE_REPEATED
                readyId == pendingReadyId -> GlassesReadyAction.ACCEPT_ANSWER
                else -> GlassesReadyAction.ACCEPT
            }

    enum class SessionChange {
        /** No sid, or the one already known. */
        UNCHANGED,
        /** First sid of a fresh BLE session before readiness completes: the readiness flow is running. */
        RECORD,
        /** The ASG client restarted under a live link: re-run readiness. */
        RESTARTED,
    }

    /** What a version_info or glasses_ready `sid` says about the glasses process. */
    fun sessionChange(sid: String, previous: String?, readinessCompleted: Boolean): SessionChange =
            when {
                sid.isEmpty() || sid == previous -> SessionChange.UNCHANGED
                previous == null && !readinessCompleted -> SessionChange.RECORD
                else -> SessionChange.RESTARTED
            }
}
