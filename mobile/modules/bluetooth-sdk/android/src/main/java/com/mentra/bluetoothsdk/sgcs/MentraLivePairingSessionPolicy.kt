package com.mentra.bluetoothsdk.sgcs

/** Which pairing-protocol messages a Mentra Live GATT session sends, and when. */
internal object MentraLivePairingSessionPolicy {
    enum class PairingSessionMessages(val hello: Boolean, val pairSelect: Boolean) {
        NONE(false, false),
        HELLO(true, false),
        PAIR_SELECT(false, true),
        HELLO_AND_PAIR_SELECT(true, true),
    }

    /**
     * `phone_hello` so v4 glasses send window events to this phone, and `pair_select` only when
     * the user chose these glasses; each once per session, and none to glasses that show no sign
     * of speaking the protocol.
     *
     * @param speaksProtocol the target, the saved glasses, this session's `pairing_info` or the
     *   scan's trailer says secure-pairing firmware
     * @param pairSelectWanted [MentraLiveOwnerLossPolicy.shouldSendPairSelect] for this session
     */
    fun pairingSessionMessages(
            speaksProtocol: Boolean,
            helloSent: Boolean,
            pairSelectSent: Boolean,
            pairSelectWanted: Boolean,
    ): PairingSessionMessages {
        if (!speaksProtocol) return PairingSessionMessages.NONE
        val hello = !helloSent
        val pairSelect = !pairSelectSent && pairSelectWanted
        return when {
            hello && pairSelect -> PairingSessionMessages.HELLO_AND_PAIR_SELECT
            hello -> PairingSessionMessages.HELLO
            pairSelect -> PairingSessionMessages.PAIR_SELECT
            else -> PairingSessionMessages.NONE
        }
    }
}
