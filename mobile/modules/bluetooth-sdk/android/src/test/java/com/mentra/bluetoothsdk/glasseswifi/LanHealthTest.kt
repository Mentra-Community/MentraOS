package com.mentra.bluetoothsdk.glasseswifi

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LanHealthTest {
    private val url = "http://mentra-test.invalid:8089/api/health"
    private val methods = mutableListOf<String>()
    private var advertised: String? = "1048576"
    private var answer = """{"upload_us":300000}"""
    private var retryAnswer: String? = null
    private val health = LanHealth(OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        methods.add(request.method)
        val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1).message("OK").code(200)
        if (request.method == "GET") {
            advertised?.let { response.header("X-Lan-Probe-Bytes", it) }
        } else {
            if (methods.takeLast(2) == listOf("POST", "POST")) retryAnswer?.let { answer = it }
            assertEquals(url, request.url.toString())
            val bytes = Buffer()
            request.body!!.writeTo(bytes)
            assertEquals(1048576L, bytes.size)
            assertEquals(1048576L, request.body!!.contentLength())
        }
        response.body(answer.toResponseBody()).build()
    }.build(), url)

    @Test fun measuresOnlyForNewSessionsAndOnlyOnSupportingGlasses() = runBlocking {
        assertTrue(health.check(false)) // lease renewal or forced lab LAN
        advertised = null
        assertTrue(health.check(true))
        advertised = "999999999"
        assertTrue(health.check(true))
        assertEquals(listOf("GET", "GET", "GET"), methods)
    }

    @Test fun measuresOnceAtOrAboveTwentyMbps() = runBlocking {
        // Last whole microsecond at or above 20 Mbps for 917,504 timed bytes.
        answer = """{"upload_us":367001}"""
        assertTrue(health.check(true))
        assertEquals(listOf("GET", "POST"), methods)
    }

    @Test fun acceptsARecoveredSecondMeasurement() = runBlocking {
        answer = """{"upload_us":500000}"""
        retryAnswer = """{"upload_us":367001}"""
        assertTrue(health.check(true))
        assertEquals(listOf("GET", "POST", "POST"), methods)
    }

    @Test fun rejectsAfterTwoSlowMeasurements() = runBlocking {
        answer = """{"upload_us":367002}"""
        assertFalse(health.check(true))
        assertEquals(listOf("GET", "POST", "POST"), methods)
    }

    @Test fun invalidTimingCannotPassTheCutoff() = runBlocking {
        for (value in listOf("bad", "{}", """{"upload_us":0}""", """{"upload_us":-20}""")) {
            methods.clear()
            answer = value
            assertFalse(health.check(true))
            assertEquals(listOf("GET", "POST"), methods)
        }
    }

    @Test fun cancellationAbortsTheUploadInsteadOfSelectingAnotherNetwork() = runBlocking {
        val started = CompletableDeferred<okhttp3.Call>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            if (chain.request().method == "POST") {
                started.complete(chain.call())
                while (!chain.call().isCanceled()) Thread.sleep(2)
                throw IOException("cancelled")
            }
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("OK").code(200)
                .header("X-Lan-Probe-Bytes", "1048576").body("{}".toResponseBody()).build()
        }.build()
        val check = async { LanHealth(client, url).check(true) }
        val call = withTimeout(3000) { started.await() }
        check.cancelAndJoin()
        assertTrue(call.isCanceled())
        assertTrue(check.isCancelled)
    }
}
