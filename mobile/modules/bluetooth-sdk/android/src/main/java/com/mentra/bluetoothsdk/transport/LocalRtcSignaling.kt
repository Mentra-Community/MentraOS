package com.mentra.bluetoothsdk.transport

import com.mentra.glasses.messages.Nodes
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Local WebRTC uses ordinary transport files because complete SDP won't fit in an envelope.
 * A new receiver owns a new id. Its offers keep their publisher nonce through the answer.
 */
class LocalRtcSignaling(private val negotiate: (String, String) -> String?) : AutoCloseable {
    private val id = UUID.randomUUID().toString()
    val url = "mentra://webrtc/$id"

    init { receivers[id] = this }

    override fun close() { receivers.remove(id, this) }

    internal data class Addresses(val local: String, val peer: String)

    companion object {
        private val worker = Executors.newSingleThreadExecutor { Thread(it, "local-rtc-offer").apply { isDaemon = true } }
        private val receivers = ConcurrentHashMap<String, LocalRtcSignaling>()
        private const val LIMIT = 64 * 1024
        private const val UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
        private val offer = Regex("rtc-offer-($UUID_PATTERN)-($UUID_PATTERN)\\.sdp")

        // A shared LAN is already visible to libwebrtc. Never use its opaque HTTP alias for ICE.
        @Volatile internal var lan: Addresses? = null
        val localAddress get() = lan?.local
        val peerAddress get() = lan?.peer

        internal fun receive(name: String, file: File, transport: GlassesTransport): Boolean {
            val (id, nonce) = offer.matchEntire(name)?.destructured ?: return false
            val receiver = receivers[id] ?: return false
            if (file.length() !in 1L..LIMIT.toLong()) return false
            // The transport thread must remain free to acknowledge receipt during ICE gathering.
            worker.execute {
                var handedOff = false
                try {
                    if (receivers[id] !== receiver) return@execute
                    val answer = receiver.negotiate(nonce, file.readText())?.toByteArray() ?: return@execute
                    if (answer.size !in 1..LIMIT || receivers[id] !== receiver) return@execute
                    file.writeBytes(answer)
                    val hash = MessageDigest.getInstance("SHA-256").digest(answer).joinToString("") { "%02x".format(it) }
                    val reply = GlassesTransport.OutgoingFile(file.path, "rtc-answer-$id-$nonce.sdp",
                        answer.size.toLong(), hash, needsFastLink = true)
                    transport.sendFile(Nodes.ASG, reply, { _, _ -> }) { file.delete() }
                    handedOff = true
                } catch (_: Exception) {
                    // A failed negotiation has no answer. The publisher owns its retry deadline.
                } finally {
                    if (!handedOff) file.delete()
                }
            }
            return true
        }
    }
}
