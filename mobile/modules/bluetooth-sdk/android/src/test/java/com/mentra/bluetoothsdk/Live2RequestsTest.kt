package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.Nodes
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class Live2RequestsTest {
    private val phone = GlassesTransport(GlassesTransport.realClock())
    private val asg = MessageNode(Nodes.ASG, phone.clock)
    private val requests = Live2Requests(phone)

    private class Wire(val other: MessageNode) : MessageLink {
        lateinit var peer: Wire
        override val name = GlassesTransport.BLUETOOTH
        override fun isUp() = true
        override fun send(frame: String) = other.receive(frame, peer)
    }

    init {
        val outgoing = Wire(asg)
        val incoming = Wire(phone.messages)
        outgoing.peer = incoming
        incoming.peer = outgoing
        phone.setLinks(Nodes.ASG, listOf(outgoing))
        asg.setRoutes(Nodes.PHONE, listOf(incoming))
    }

    @Test fun scanProgressIsScopedToTheRequest() = runBlocking {
        asg.handle(MessageType.REQUEST_WIFI_SCAN) { request ->
            assertEquals(0, request.body.length())
            for (name in listOf("one", "one", "two")) {
                val network = JSONObject().put("ssid", name).put("requiresPassword", true).put("signalStrength", -55)
                request.progress(JSONObject().put("networks_neo", JSONArray().put(network)))
            }
            request.ok()
        }
        assertEquals(listOf("one", "two"), requests.scan().map { it.ssid })
        asg.handle(MessageType.REQUEST_WIFI_SCAN) { it.ok() }
        assertEquals(emptyList<WifiScanResult>(), requests.scan())
    }

    @Test fun nativeErrorsAndResultsNeedNoCustomIds() = runBlocking {
        asg.handle(MessageType.FORGET_WIFI) {
            assertEquals(setOf("ssid"), it.body.keys().asSequence().toSet())
            it.fail("denied", "Rejected")
        }
        val failure = runCatching { requests.forget("test") }.exceptionOrNull()
        assertEquals("denied", (failure as BluetoothSdkException).code)
        asg.handle(MessageType.REQUEST_SAVED_WIFI_NETWORKS) {
            it.ok(JSONObject().put("outcome", "confirmed").put("networks", JSONArray().put("one")))
        }
        assertEquals(listOf("one"), requests.saved().networks)
    }
}
