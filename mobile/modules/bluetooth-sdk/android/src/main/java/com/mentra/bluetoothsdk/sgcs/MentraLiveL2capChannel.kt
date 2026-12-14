package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothSocket
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.io.Closeable
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/**
 * One LE L2CAP connection-oriented channel to the glasses' BES, under [MentraLive], the owner of
 * the glasses' Bluetooth link. Its credits are the flow control. It is read as a byte stream, as
 * on iOS, where SDU boundaries don't reach the app: what is in the bytes says where a message
 * ends ([MessageReader] on the message channel, [K900FileFrameAssembler] for file frames).
 *
 * Mentra Live 2's BES offers two: the message channel (PSM 0xCB) and the data channel (PSM 0xC9).
 * A channel that can't open (no server on that PSM, a timeout) is logged once and left closed;
 * MentraLive keeps GATT for whatever it would have carried.
 */
class MentraLiveL2capChannel(
        private val name: String,
        private val onBytes: (ByteArray) -> Unit,
        /** The channel connected. */
        private val onOpen: () -> Unit = {},
        /** The channel couldn't open, or the glasses closed it; not when its owner closed it. */
        private val onClosed: () -> Unit = {},
) {
    /** The socket under a channel: Android's L2CAP `BluetoothSocket`, or a fake in tests. */
    interface SduSocket : Closeable {
        val maxTransmitSize: Int
        val maxReceiveSize: Int
        fun connect()
        /** Bytes into [buffer], how many, or -1 once the channel has closed. */
        fun read(buffer: ByteArray): Int
        fun write(sdu: ByteArray)
    }

    class AndroidSduSocket(private val socket: BluetoothSocket) : SduSocket {
        override val maxTransmitSize get() = socket.maxTransmitPacketSize
        override val maxReceiveSize get() = socket.maxReceivePacketSize
        override fun connect() = socket.connect()
        override fun read(buffer: ByteArray) = socket.inputStream.read(buffer)
        override fun write(sdu: ByteArray) {
            socket.outputStream.write(sdu)
            socket.outputStream.flush()
        }
        override fun close() = socket.close()
    }

    companion object {
        private const val TAG = "LiveL2cap"

        // BluetoothSocket.connect() has no timeout parameter; a watchdog closes the socket to
        // abort a stuck connect after this long.
        private const val CONNECT_TIMEOUT_MS = 3000L
        private const val MIN_READ_BUFFER = 4096
    }

    @Volatile private var socket: SduSocket? = null
    @Volatile private var closed = false
    private val writeLock = Any()

    /** True while the channel is connected and its read loop is running. */
    @Volatile
    var isOpen = false
        private set

    /** The most bytes one SDU takes, once open: what the far end said it receives. */
    @Volatile
    var maxSduSize = 0
        private set

    /**
     * Connects the socket [create] makes and reads it on a background thread. Never throws: a
     * failure is logged and leaves the channel closed.
     */
    fun open(create: () -> SduSocket) {
        val thread = Thread({ run(create) }, "MentraLive-L2CAP-$name")
        thread.isDaemon = true
        thread.start()
    }

    /**
     * [bytes] as consecutive SDUs of at most [maxSduSize], together: the channel is a byte stream
     * whose messages carry their own length, so the far end reads them back whatever the cut (the
     * BES takes at most 512 B per SDU). False when the channel is closed or the write failed.
     */
    fun send(bytes: ByteArray): Boolean {
        val sock = socket?.takeIf { isOpen } ?: return false
        val sdu = maxSduSize.coerceAtLeast(1)
        return try {
            synchronized(writeLock) {
                var start = 0
                while (start < bytes.size) {
                    val end = minOf(start + sdu, bytes.size)
                    sock.write(bytes.copyOfRange(start, end))
                    start = end
                }
            }
            true
        } catch (e: IOException) {
            Log.w(TAG, "L2CAP $name: write failed: ${e.message}")
            fail()
            false
        }
    }

    /**
     * The channel broke on this side: a write failed, or its bytes made no sense. Closed, and
     * reported to [onClosed] like the glasses closing it, so its owner opens it again.
     */
    fun fail() {
        close()
        reportClosed()
    }

    private val closeReported = AtomicBoolean(false)

    private fun reportClosed() {
        if (closeReported.compareAndSet(false, true)) onClosed()
    }

    /** The owner's close: safe to call more than once and while connecting; not reported. */
    fun close() {
        closed = true
        isOpen = false
        closeSocketQuietly()
    }

    private fun run(create: () -> SduSocket) {
        val sock =
                try {
                    create()
                } catch (e: Exception) { // IOException or SecurityException
                    logUnavailable(e)
                    reportClosed()
                    return
                }
        socket = sock
        if (closed) {
            closeSocketQuietly()
            return
        }

        // Watchdog: closing the socket makes a stuck connect() throw an IOException.
        val connectDone = AtomicBoolean(false)
        val watchdog =
                Thread(
                        {
                            try {
                                Thread.sleep(CONNECT_TIMEOUT_MS)
                            } catch (ie: InterruptedException) {
                                return@Thread // connect finished in time
                            }
                            if (!connectDone.get()) {
                                Log.w(TAG, "L2CAP $name: connect timed out after ${CONNECT_TIMEOUT_MS}ms")
                                closeSocketQuietly()
                            }
                        },
                        "MentraLive-L2CAP-Watchdog"
                )
        watchdog.isDaemon = true
        watchdog.start()

        try {
            sock.connect()
        } catch (e: Exception) { // IOException or SecurityException
            connectDone.set(true)
            watchdog.interrupt()
            closeSocketQuietly()
            if (!closed) {
                logUnavailable(e)
                reportClosed()
            }
            return
        }
        connectDone.set(true)
        watchdog.interrupt()
        if (closed) {
            closeSocketQuietly()
            return
        }

        maxSduSize = sock.maxTransmitSize
        isOpen = true
        Bridge.log("LIVE: L2CAP $name: channel open (max SDU out $maxSduSize, in ${sock.maxReceiveSize})")
        onOpen()
        readLoop(sock)
    }

    private fun readLoop(sock: SduSocket) {
        val buffer = ByteArray(maxOf(sock.maxReceiveSize, MIN_READ_BUFFER))
        try {
            while (!closed) {
                val n = sock.read(buffer)
                if (n < 0) break // closed by the glasses
                if (n == 0) continue
                try {
                    onBytes(buffer.copyOf(n))
                } catch (t: Throwable) {
                    Log.e(TAG, "L2CAP $name: onBytes threw", t)
                }
            }
        } catch (e: IOException) {
            if (!closed) Log.w(TAG, "L2CAP $name: read loop ended: ${e.message}")
        } finally {
            isOpen = false
            closeSocketQuietly()
            if (!closed) {
                Bridge.log("LIVE: L2CAP $name: channel closed")
                reportClosed()
            }
        }
    }

    private fun logUnavailable(e: Exception) {
        Bridge.log("LIVE: L2CAP $name: unavailable, staying on GATT (${e.javaClass.simpleName})")
    }

    private fun closeSocketQuietly() {
        try {
            socket?.close()
        } catch (e: IOException) {
            // ignore
        }
    }
}

/**
 * Messages on Mentra Live 2's message channel: `[length u16 LE][type][payload]`, the length
 * counting type and payload, at most the BES's `msg_coc`. The payload is bare JSON: 0x30 the ASG
 * client's, 0x50 the BES's. The same on Android and iOS.
 */
object MessageFraming {
    const val TYPE_BES: Byte = 0x50
    const val TYPE_ASG: Byte = 0x30

    /**
     * Whether a Mentra Live 2 message goes on GATT rather than the message channel: until the
     * channel is up, the BES's own commands (`phone_hello`, `pair_select`, `cs_hrt`, …) and the ASG
     * client's `phone_ready`, which the BES needs over GATT before it offers the channel at all.
     */
    fun isGattBootstrap(type: Byte, payload: ByteArray, channelUp: Boolean): Boolean =
            !channelUp &&
                    (type == TYPE_BES ||
                            runCatching { JSONObject(String(payload, Charsets.UTF_8)).optString("type") }.getOrNull() ==
                                    "phone_ready")

    /**
     * What a K900 string envelope `{"C": …}` from the GATT path becomes on the message channel,
     * whose type byte already says whose the payload is, so no envelope rides along:
     * - `C` holding a JSON message: that message, bare, for the ASG client (0x30), or for the BES
     *   (0x50) when its type is one the BES reads itself;
     * - any other command name (`cs_…`, `enable_custom_audio_tx`, `android_control_led`): the
     *   BES's own command object (0x50), as it is minus the GATT wake flag `W`.
     * Null when [payload] isn't such an envelope, or carries a GATT chunk: it stays on GATT.
     */
    fun fromEnvelope(payload: ByteArray, besTypedCommands: Set<String>): Pair<Byte, ByteArray>? {
        val envelope =
                try {
                    org.json.JSONObject(String(payload, Charsets.UTF_8))
                } catch (_: org.json.JSONException) {
                    return null
                }
        val command = envelope.optString("C", "")
        if (command.isEmpty()) return null
        if (!command.startsWith("{")) {
            envelope.remove("W")
            return TYPE_BES to envelope.toString().toByteArray(Charsets.UTF_8)
        }
        val message =
                try {
                    org.json.JSONObject(command)
                } catch (_: org.json.JSONException) {
                    return null
                }
        if (com.mentra.bluetoothsdk.utils.MessageChunker.isChunkedMessage(message)) return null
        val type = if (message.optString("type") in besTypedCommands) TYPE_BES else TYPE_ASG
        return type to command.toByteArray(Charsets.UTF_8)
    }

    /** One message's bytes, or null when type and payload are over [maxMessage]. */
    fun encode(type: Byte, payload: ByteArray, maxMessage: Int): ByteArray? {
        val length = 1 + payload.size
        if (length > maxMessage) return null
        val out = ByteArray(2 + length)
        out[0] = (length and 0xFF).toByte()
        out[1] = ((length shr 8) and 0xFF).toByte()
        out[2] = type
        System.arraycopy(payload, 0, out, 3, payload.size)
        return out
    }
}

/**
 * Whole messages out of the message channel's byte stream, wherever its SDUs split them.
 * [onMessage] gets each message's type and payload. A length of 0 or over [maxMessage] means the
 * stream can't be read any further: [add] returns false and the owner closes the channel.
 */
class MessageReader(private val maxMessage: Int, private val onMessage: (Byte, ByteArray) -> Unit) {
    private val buffer = java.io.ByteArrayOutputStream()

    fun add(bytes: ByteArray): Boolean {
        buffer.write(bytes)
        val data = buffer.toByteArray()
        var pos = 0
        while (data.size - pos >= 2) {
            val length = (data[pos].toInt() and 0xFF) or ((data[pos + 1].toInt() and 0xFF) shl 8)
            if (length == 0 || length > maxMessage) {
                Log.e("LiveL2cap", "L2CAP message: length $length out of 1..$maxMessage, the stream is lost")
                buffer.reset()
                return false
            }
            if (data.size - pos - 2 < length) break
            val message = data.copyOfRange(pos + 3, pos + 2 + length)
            try {
                onMessage(data[pos + 2], message)
            } catch (t: Throwable) {
                Log.e("LiveL2cap", "L2CAP message: onMessage threw", t)
            }
            pos += 2 + length
        }
        buffer.reset()
        buffer.write(data, pos, data.size - pos)
        return true
    }
}

/**
 * The K900 file frames the glasses send on the data channel, put back together: the frames keep
 * their GATT framing, ##(2) + type(1) + packSize(2, BE) + packIndex(2) + fileSize(4) +
 * fileName(16) + flags(2) + data(packSize) + verify(1) + $$(2), and may span reads.
 */
class K900FileFrameAssembler(private val onFrame: (ByteArray) -> Unit) {
    companion object {
        private const val TAG = "LiveL2cap"
        private const val MAX_BUFFER_SIZE = 64 * 1024
        private const val FRAME_HEADER_MIN = 5 // bytes needed to read packSize: ## + type + size
        private const val FRAME_OVERHEAD = 2 + 1 + 2 + 2 + 4 + 16 + 2 + 1 + 2 // = 32
    }

    private val acc = ByteArray(MAX_BUFFER_SIZE)
    private var accSize = 0

    fun add(bytes: ByteArray) {
        val n = bytes.size
        if (accSize + n > acc.size) {
            Log.e(TAG, "L2CAP: reassembly buffer overflow, clearing buffer")
            accSize = 0
            if (n > acc.size) return
        }
        System.arraycopy(bytes, 0, acc, accSize, n)
        accSize += n
        accSize = extractAndDispatchFrames(acc, accSize)
    }

    /**
     * Mirrors MentraLive.extractCompleteFilePackets: find ##, read packSize (bytes 3-4,
     * big-endian), wait for the whole frame, check the $$ end marker. Returns the number of
     * unconsumed bytes left at the front of [buffer].
     */
    private fun extractAndDispatchFrames(buffer: ByteArray, size: Int): Int {
        var pos = 0
        while (pos < size) {
            var startPos = -1
            for (i in pos until size - 1) {
                if (buffer[i] == 0x23.toByte() && buffer[i + 1] == 0x23.toByte()) {
                    startPos = i
                    break
                }
            }
            if (startPos < 0) {
                // No start marker; drop everything except a possible trailing '#'
                pos = if (size > 0 && buffer[size - 1] == 0x23.toByte()) size - 1 else size
                break
            }
            pos = startPos
            if (size - pos < FRAME_HEADER_MIN) break // wait for more data

            val packSize =
                    ((buffer[pos + 3].toInt() and 0xFF) shl 8) or (buffer[pos + 4].toInt() and 0xFF)
            if (packSize > com.mentra.bluetoothsdk.utils.K900ProtocolUtils.FILE_PACK_SIZE) {
                Log.w(TAG, "L2CAP: invalid packSize $packSize, skipping start marker")
                pos += 1
                continue
            }
            val frameSize = FRAME_OVERHEAD + packSize
            if (size - pos < frameSize) break // wait for the rest of the frame

            val endMarkerPos = pos + frameSize - 2
            if (buffer[endMarkerPos] != 0x24.toByte() || buffer[endMarkerPos + 1] != 0x24.toByte()) {
                Log.w(TAG, "L2CAP: end marker $$ not found (packSize=$packSize), skipping start marker")
                pos += 1
                continue
            }
            val frame = buffer.copyOfRange(pos, pos + frameSize)
            try {
                onFrame(frame)
            } catch (t: Throwable) {
                Log.e(TAG, "L2CAP: onFrame threw", t)
            }
            pos += frameSize
        }
        val remaining = size - pos
        if (remaining > 0 && pos > 0) System.arraycopy(buffer, pos, buffer, 0, remaining)
        return if (remaining > 0) remaining else 0
    }
}

/**
 * When Mentra Live 2's message channel opens again. The BES offers it in its capabilities; once it
 * did, a channel that closes or fails to open while GATT is still up is opened again after a
 * delay, from [FIRST_DELAY_MS] doubling to [MAX_DELAY_MS], whether or not the BES offers it again
 * first: an offer that comes while the old channel is still closing finds it there and is
 * ignored, so the close itself must bring the channel back.
 */
class MessageChannelReopen {
    companion object {
        const val FIRST_DELAY_MS = 1_000L
        const val MAX_DELAY_MS = 30_000L
    }

    /** The BES's last offer: its capabilities with `msg_coc`; null before one, or once the link is gone. */
    var offer: JSONObject? = null
        private set
    private var delayMs = FIRST_DELAY_MS

    fun offered(caps: JSONObject) {
        offer = caps
    }

    /** The channel opened: the next close waits the shortest. */
    fun opened() {
        delayMs = FIRST_DELAY_MS
    }

    /** The channel closed, or didn't open, with GATT up: how long until it opens again; null if never offered. */
    fun closed(): Long? {
        if (offer == null) return null
        return delayMs.also { delayMs = minOf(delayMs * 2, MAX_DELAY_MS) }
    }

    /** The link went down: the next connection's BES offers the channel anew. */
    fun reset() {
        offer = null
        delayMs = FIRST_DELAY_MS
    }
}
