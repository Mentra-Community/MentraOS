package com.mentra.crust.jsc

import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * A miniapp's WebSockets end with its context: [JSCRuntime.kill] closes them, so the server (an ElevenLabs
 * conversation, say) isn't left open by a miniapp that was stopped.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], manifest = Config.NONE)
class WebSocketKillTest {
    private val packageName = "com.mentra.wskilltest"
    private val results = LinkedBlockingQueue<Map<*, *>>()
    /** What the server saw: "open", then "closing <code>" or "failure". */
    private val serverEvents = LinkedBlockingQueue<String>()
    private lateinit var server: MockWebServer
    private lateinit var runtime: JSCRuntime

    private val polyfill: String by lazy { File("../../jspolyfill/assets/startup.js").readText() }

    @Before fun setUp() {
        server = MockWebServer().apply {
            enqueue(
                MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        serverEvents.add("open")
                    }
                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        serverEvents.add("closing $code")
                        webSocket.close(code, reason)
                    }
                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        serverEvents.add("failure")
                    }
                }),
            )
            start()
        }
        runtime = JSCRuntime.shared(RuntimeEnvironment.getApplication())
        JSCPolyfillBridge.install(runtime)
        runtime.onOutbound = { message ->
            if (message.payload["iface"] == "test") {
                results.add((message.payload["args"] as List<*>).first() as Map<*, *>)
            }
        }
    }

    @After fun tearDown() {
        runtime.kill(packageName)
        runtime.onOutbound = null
        server.shutdown()
    }

    @Test fun `kill closes the WebSockets the miniapp left open`() {
        val url = server.url("/conversation").toString().replaceFirst("http", "ws")
        val script =
            """
            const report = (value) => __mentraSendOneShot("test", "result", [value])
            const socket = new WebSocket("$url")
            socket.onopen = () => report({open: true})
            socket.onerror = (event) => report({error: String(event && event.message)})
            """.trimIndent()
        assertTrue("spawn failed", runtime.spawn(packageName, polyfill, script))
        val opened = results.poll(15, TimeUnit.SECONDS) ?: throw AssertionError("the socket never opened")
        assertEquals(true, opened["open"])
        assertEquals("open", serverEvents.poll(5, TimeUnit.SECONDS))
        assertEquals(1, JSCPolyfillBridge.openSocketCount(packageName))

        runtime.kill(packageName)

        assertEquals(0, JSCPolyfillBridge.openSocketCount(packageName))
        assertEquals("closing 1001", serverEvents.poll(5, TimeUnit.SECONDS))
    }
}
