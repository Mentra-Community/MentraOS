package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLivePairingSessionPolicy.PairingSessionMessages
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLivePairingSessionPolicyTest {
    @Test
    fun glassesThatDoNotSpeakTheProtocolGetNothing() {
        assertEquals(PairingSessionMessages.NONE, messages(speaksProtocol = false, pairSelectWanted = true))
    }

    @Test
    fun aFreshSessionSaysHelloAndSelectsWhenTheUserChose() {
        assertEquals(PairingSessionMessages.HELLO_AND_PAIR_SELECT, messages(pairSelectWanted = true))
        assertEquals(PairingSessionMessages.HELLO, messages(pairSelectWanted = false))
    }

    @Test
    fun eachMessageGoesOncePerSession() {
        assertEquals(PairingSessionMessages.PAIR_SELECT, messages(helloSent = true, pairSelectWanted = true))
        assertEquals(PairingSessionMessages.NONE, messages(helloSent = true, pairSelectSent = true, pairSelectWanted = true))
    }

    private fun messages(
            speaksProtocol: Boolean = true,
            helloSent: Boolean = false,
            pairSelectSent: Boolean = false,
            pairSelectWanted: Boolean = false,
    ) = MentraLivePairingSessionPolicy.pairingSessionMessages(speaksProtocol, helloSent, pairSelectSent, pairSelectWanted)
}
