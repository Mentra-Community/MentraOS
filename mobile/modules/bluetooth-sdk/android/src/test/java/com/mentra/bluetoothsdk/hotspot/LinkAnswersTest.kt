package com.mentra.bluetoothsdk.hotspot

import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException

class LinkAnswersTest {
    @Test
    fun `two connections in a row with no answer make the link lost, once`() {
        val link = LinkAnswers()
        assertThat(link.unanswered()).isFalse()
        assertThat(link.unanswered()).isTrue()
        assertThat(link.unanswered()).isFalse()
    }

    @Test
    fun `an answer in between starts the count again`() {
        val link = LinkAnswers()
        assertThat(link.unanswered()).isFalse()
        link.answered()
        assertThat(link.unanswered()).isFalse()
        assertThat(link.unanswered()).isTrue()
    }

    @Test
    fun `a connect timeout or no route to the glasses is no answer`() {
        // As the phone logged them on 2026-12-04, over a Wi-Fi Direct group that passed nothing.
        assertThat(
            LinkAnswers.isNoAnswer(
                SocketTimeoutException(
                    "failed to connect to /192.168.43.1 (port 8089) from /192.168.43.206 (port 60978) after 10000ms",
                ),
            ),
        ).isTrue()
        assertThat(LinkAnswers.isNoAnswer(NoRouteToHostException("No route to host"))).isTrue()
        val wrapped = ConnectException("Failed to connect to /192.168.43.1:8089")
        wrapped.initCause(ConnectException("isConnected failed: EHOSTUNREACH (No route to host)"))
        assertThat(LinkAnswers.isNoAnswer(wrapped)).isTrue()
    }

    @Test
    fun `a refusal is an answer`() {
        val refused = ConnectException("Failed to connect to /192.168.43.1:8089")
        refused.initCause(ConnectException("isConnected failed: ECONNREFUSED (Connection refused)"))
        assertThat(LinkAnswers.isNoAnswer(refused)).isFalse()
    }
}
