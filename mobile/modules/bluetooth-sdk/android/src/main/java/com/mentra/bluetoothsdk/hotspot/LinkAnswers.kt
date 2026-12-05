package com.mentra.bluetoothsdk.hotspot

import java.net.NoRouteToHostException
import java.net.SocketTimeoutException

/**
 * Whether the glasses still answer on the link joined now. The radios can keep a link joined that
 * passes no traffic: on 2026-12-04 a Wi-Fi Direct group stayed associated on both sides for four
 * minutes while every connection to the glasses timed out, and neither side reported a loss. Only
 * the connections over it can tell, so the link counts them: [limit] in a row that get no answer at
 * all make it lost, as if Android had reported it. A refusal is an answer: the glasses are there.
 */
class LinkAnswers(private val limit: Int = LIMIT) {
    private var unanswered = 0
    private var lost = false

    /** A connection the glasses answered, a refusal included. */
    @Synchronized
    fun answered() {
        unanswered = 0
    }

    /** A connection that got no answer. True once: for the one that makes the link lost. */
    @Synchronized
    fun unanswered(): Boolean {
        if (lost) return false
        unanswered++
        if (unanswered < limit) return false
        lost = true
        return true
    }

    companion object {
        const val LIMIT = 2

        /**
         * A connect that nothing on the link answered: no SYN-ACK in time, or no route to the
         * glasses (their address stopped answering ARP). Refused and every other error are answers.
         */
        fun isNoAnswer(error: Throwable): Boolean =
            generateSequence(error) { it.cause }.take(8).any { cause ->
                cause is SocketTimeoutException ||
                    cause is NoRouteToHostException ||
                    cause.message.orEmpty().let { "EHOSTUNREACH" in it || "ENETUNREACH" in it }
            }
    }
}
