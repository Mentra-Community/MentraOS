package com.mentra.bluetoothsdk.sgcs

import org.json.JSONObject

/**
 * What Mentra Live's BLE wire negotiated with the glasses in this wire epoch: the K900 length
 * endianness, the capabilities the glasses advertised in `wire_caps`, and the binary wire v2
 * handshake. An epoch ends on BLE disconnect and on every glasses_ready, whose glasses reset
 * their side to legacy framing first ([reset]).
 *
 * The handshake and its reply are fire-and-forget binary frames with no ACK tracking: if either
 * is lost, a queued handshake would block every later one and the link would silently stay on
 * the legacy string wire. So an unanswered handshake is re-armed after [retryGraceMs], up to
 * [maxAttempts] per epoch, so glasses that advertise binary but never answer aren't pinged
 * forever (later caps or version triggers may still retry).
 */
internal class MentraLiveWireNegotiation(
        private val scheduler: MentraLiveScheduler,
        val retryGraceMs: Long,
        val maxAttempts: Int,
) {
    /** K900 STRING lengths are little-endian; legacy big-endian until the glasses show otherwise. */
    var k900Le = false
        private set
    /** The link speaks binary wire v2. */
    var binaryActive = false
        private set
    var filePayloadV2 = false
        private set
    /** The firmware understands cs_mictun / cs_micst / cs_micrms. */
    var micTuning = false
        private set
    var wearTuning = false
        private set
    /**
     * The firmware has cs_swit type 12, the unworn power-off, apart from type 11, wear detection.
     * Without it type 11 also powers the glasses off unworn.
     */
    var unwornPowerOff = false
        private set
    /** The firmware takes cs_upto, the unworn power-off timeout, and keeps it (`upt`). */
    var unwornPowerOffTimeout = false
        private set
    private var peerBinary = false
    private var handshakeQueued = false
    private var handshakeAttempts = 0
    /** The epoch of the last handshake sent: only a reply to this epoch's activates v2. */
    private var handshakeSentEpoch = -1
    /** Bumped on every [reset], so a retry timer from an old epoch stands down. */
    private var epoch = 0

    /** Capabilities `wire_caps` newly turned on. */
    data class CapsChange(
            val k900Le: Boolean,
            val wearTuning: Boolean,
            val micTuning: Boolean,
            val unwornPowerOff: Boolean = false,
            val unwornPowerOffTimeout: Boolean = false,
    )

    fun reset() {
        binaryActive = false
        handshakeQueued = false
        handshakeAttempts = 0
        epoch++
        k900Le = false
        peerBinary = false
        filePayloadV2 = false
        wearTuning = false
        micTuning = false
        unwornPowerOff = false
        unwornPowerOffTimeout = false
        handshakeSentEpoch = -1
    }

    /** A received frame's K900 length showed the glasses' endianness. */
    fun observeFrameEndian(littleEndian: Boolean) {
        k900Le = littleEndian
    }

    /**
     * Applies a `wire_caps` object from version_info or glasses_ready. A capability it leaves out
     * keeps its value; wear and mic tuning and the unworn power-off, once on, stay on for the epoch.
     */
    fun applyCaps(caps: JSONObject): CapsChange {
        val k900LeOn = caps.optBoolean("k900_le", false) && !k900Le
        if (k900LeOn) k900Le = true
        if (caps.has("binary")) peerBinary = caps.optBoolean("binary", false)
        if (caps.has("file_payload_v2")) filePayloadV2 = caps.optBoolean("file_payload_v2", false)
        var wearTuningOn = false
        if (caps.has("wear_tuning") && !wearTuning) {
            // Firmware advertises this as a JSON bool (`true`), not `1`.
            wearTuning = K900Codec.jsonFlagOn(caps, "wear_tuning")
            wearTuningOn = wearTuning
        }
        var micTuningOn = false
        if (caps.has("mic_tuning") && !micTuning) {
            micTuning = K900Codec.jsonFlagOn(caps, "mic_tuning")
            micTuningOn = micTuning
        }
        var unwornPowerOffOn = false
        // "upo": switch type 12, the unworn power-off, apart from type 11 (short for sr_syvr's 512-byte limit).
        if (caps.has("upo") && !unwornPowerOff) {
            unwornPowerOff = K900Codec.jsonFlagOn(caps, "upo")
            unwornPowerOffOn = unwornPowerOff
        }
        var unwornPowerOffTimeoutOn = false
        // "upt": cs_upto, the unworn power-off timeout the glasses keep in NV.
        if (caps.has("upt") && !unwornPowerOffTimeout) {
            unwornPowerOffTimeout = K900Codec.jsonFlagOn(caps, "upt")
            unwornPowerOffTimeoutOn = unwornPowerOffTimeout
        }
        return CapsChange(k900LeOn, wearTuningOn, micTuningOn, unwornPowerOffOn, unwornPowerOffTimeoutOn)
    }

    /**
     * Whether to send the v2 handshake: only once the glasses advertised binary support in
     * `wire_caps` (builds of 5 or more without it stay on the legacy wire), none is waiting for its
     * reply, and v2 is not already on.
     */
    fun shouldHandshake(buildNumber: Int): Boolean =
            buildNumber >= 5 && peerBinary && !handshakeQueued && !binaryActive

    /** The number of the next handshake attempt in this epoch, from 1. */
    val nextAttempt: Int
        get() = handshakeAttempts + 1

    /** A handshake is going out in this epoch. */
    fun handshakeQueued() {
        handshakeQueued = true
        handshakeSentEpoch = epoch
    }

    /**
     * Counts the queued handshake as an attempt and re-arms it after [retryGraceMs] if still
     * unanswered in this epoch: [onUnanswered] then gets the attempt's number and whether
     * another attempt may go out.
     */
    fun armHandshakeRetry(onUnanswered: (attempt: Int, mayRetry: Boolean) -> Unit) {
        handshakeAttempts++
        val armedEpoch = epoch
        scheduler.schedule(retryGraceMs) {
            if (armedEpoch == epoch && handshakeQueued && !binaryActive) {
                handshakeQueued = false
                onUnanswered(handshakeAttempts, handshakeAttempts < maxAttempts)
            }
        }
    }

    /** A handshake reply now answers this epoch's handshake, not one from an earlier epoch. */
    val replyIsCurrent: Boolean
        get() = handshakeSentEpoch == epoch

    /** Turns binary wire v2, which implies little-endian K900 lengths, on. */
    fun activateBinary() {
        binaryActive = true
        handshakeQueued = false
        handshakeAttempts = 0
        k900Le = true
    }
}
