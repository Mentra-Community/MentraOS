package com.mentra.bluetoothsdk.transport

import java.io.File
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap

/** One unguessable transport filename per registered in-call still, independent of the call's signaling. */
object StillPhotoInbox {
    internal const val PREFIX = "stream-photo-"
    private const val MAX_BYTES = 16L * 1024 * 1024

    private class Pending {
        val name = "$PREFIX${UUID.randomUUID()}.jpg"
        val bytes = CompletableFuture<ByteArray>()
    }

    private val pending = ConcurrentHashMap<String, Pending>()

    fun expect(requestId: String) {
        pending.put(requestId, Pending())?.bytes?.cancel(false)
    }

    fun lookup(requestId: String) = pending[requestId]?.bytes

    internal fun name(requestId: String) = pending[requestId]?.takeUnless { it.bytes.isDone }?.name

    internal fun accepts(name: String, size: Long) =
        size in 1L..MAX_BYTES && pending.values.any { it.name == name && !it.bytes.isDone }

    internal fun receive(name: String, file: File): Boolean {
        val request = pending.values.firstOrNull { it.name == name && !it.bytes.isDone } ?: return false
        if (file.length() !in 1L..MAX_BYTES) return false
        return try {
            request.bytes.complete(file.readBytes())
        } finally {
            file.delete()
        }
    }

    fun cancel(requestId: String) { pending.remove(requestId)?.bytes?.cancel(false) }
    fun cancelAll() = pending.keys.toList().forEach(::cancel)
}
