package com.mentra.bluetoothsdk.glasseswifi

import java.io.IOException
import java.net.InetAddress
import java.net.URL
import java.security.cert.CertificateException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class GlassesLanTest {
    private val pin = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    private val endpoint = LanEndpoint("active", "192.168.7.24", "a".repeat(64), pin)

    @Test fun requiresDistinctPeersOnTheWifiSubnet() {
        val peer = InetAddress.getByName(endpoint.address)
        val local = InetAddress.getByName("192.168.7.145")
        assertEquals(true, sameLan(local, peer, 24))
        assertEquals(false, sameLan(local, peer, 25))
        assertEquals(false, sameLan(local, peer, 0))
        assertEquals(false, sameLan(peer, peer, 24))
    }

    @Test fun pinsTheBluetoothLeafAndPreservesTheResource() {
        endpoint.verify("abc".toByteArray())
        assertThrows(CertificateException::class.java) { endpoint.verify("other".toByteArray()) }
        val url = URL("http://${endpoint.gateway}:8089/api/a%20b?x=%2F")
        assertEquals("https://192.168.7.24:8090/api/a%20b?x=%2F", endpoint.secure(url).toString())
    }

    @Test fun neverAuthorizesAnotherOrExpiredEndpoint() {
        for (target in listOf("mentra-old.invalid:8089", "192.168.7.24:8089", "host.example:8089",
            "${endpoint.gateway}:8090", "user@${endpoint.gateway}:8089")) {
            assertThrows(IOException::class.java) { endpoint.secure(URL("http://$target/api/health")) }
        }
    }

    @Test fun acceptsOnlyCanonicalPrivateIpv4AndCompleteCredentials() {
        for (ip in listOf("1.1.1.1", "127.0.0.1", "10.1.2.03", "localhost", "172.32.0.1", "10.0.1.256")) {
            assertThrows(IllegalArgumentException::class.java) { LanEndpoint("active", ip, "a".repeat(64), pin) }
        }
        assertThrows(IllegalArgumentException::class.java) { LanEndpoint("active", endpoint.address, "", pin) }
        assertThrows(IllegalArgumentException::class.java) { LanEndpoint("active", endpoint.address, "a".repeat(64), "bad") }
    }
}
