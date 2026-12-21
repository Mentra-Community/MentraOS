package com.mentra.bluetoothsdk

import android.graphics.BitmapFactory
import android.net.Uri
import com.mentra.glasses.messages.Codes
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * One photo kept on the phone, in stages. [captured]: the camera is done and free for the next
 * one. [preview]: the glasses' at most 500 px preview, when the request asked for one
 * ([PhotoRequest.preview]). [photo]: the full photo as a file; the first
 * call asks the glasses to send it, and until then it waits on the glasses ("deferred delivery").
 * [release]: the full photo isn't needed, and the glasses delete it. Glasses without deferred
 * photos send the whole photo at once; it is then also the preview, if one was asked for.
 * The full photo comes with its [PhotoResponseEvent.thumbnail], made on the phone.
 */
class PhotoCapture internal constructor(
    val request: PhotoRequest,
    private val deferred: Boolean,
    private val glasses: Glasses,
    private val makeThumbnail: (String) -> PhotoThumbnail? = PhotoThumbnails::make,
) {
    internal interface Glasses {
        fun fetch(request: PhotoRequest, preview: Boolean)

        fun release(requestId: String)

        fun forget(requestId: String)
    }

    val requestId: String get() = request.requestId
    internal val createdAtMs = System.currentTimeMillis()
    private val capturedStage = CompletableDeferred<Unit>()
    private val previewStage = CompletableDeferred<PhotoPreview>()
    private val photoStage = CompletableDeferred<PhotoResponseEvent>()
    private val photoAsked = AtomicBoolean(!deferred)

    /** The glasses answered for it (a status, its preview or a response): they have its take_photo. */
    @Volatile private var answered = false
    private val thumbnailLock = Mutex()
    private var withThumbnail: PhotoResponseEvent? = null

    init {
        if (!request.preview) {
            previewStage.completeExceptionally(
                BluetoothSdkException("preview_not_requested", "Ask for a preview with preview = true when capturing."),
            )
        }
    }

    /** Resolves once the glasses wrote the photo: the camera takes the next request. */
    suspend fun captured() = await(capturedStage, CAPTURED_TIMEOUT_MS, "capture")

    /** The preview, if the request asked for one; else it fails with `preview_not_requested`. */
    suspend fun preview(): PhotoPreview = await(previewStage, STAGE_TIMEOUT_MS, "preview")

    /**
     * The full photo; `photoUrl` is a `file://` URI in the app's cache folder, the caller's to move,
     * and `thumbnail` its small copy beside it (null if the photo couldn't be read), also the caller's.
     */
    suspend fun photo(): PhotoResponseEvent {
        if (photoAsked.compareAndSet(false, true)) glasses.fetch(request, preview = false)
        val event = await(photoStage, STAGE_TIMEOUT_MS, "photo")
        // Made once, when the photo is first asked for: later calls return the same one.
        return thumbnailLock.withLock {
            withThumbnail ?: run {
                val photoUrl = (event.response as? PhotoResponse.Success)?.photoUrl
                val thumbnail = photoUrl?.takeIf { it.isNotBlank() }?.let { withContext(Dispatchers.IO) { makeThumbnail(it) } }
                event.copy(thumbnail = thumbnail).also { withThumbnail = it }
            }
        }
    }

    /** The full photo isn't needed: the glasses delete it. Stages not reached yet fail. */
    fun release() {
        glasses.forget(requestId)
        // The glasses keep the photo after sending it, so a released one goes even once fetched.
        if (deferred) glasses.release(requestId)
        fail(BluetoothSdkException("photo_released", "The photo was released."))
    }

    internal val done: Boolean
        get() = capturedStage.isCompleted && previewStage.isCompleted && photoStage.isCompleted

    internal fun onStatus(event: PhotoStatusEvent) {
        answered = true
        if (event.status == "captured") capturedStage.complete(Unit)
    }

    internal fun onPreview(preview: PhotoPreview) {
        answered = true
        // A preview is made from the written capture.
        capturedStage.complete(Unit)
        previewStage.complete(preview)
    }

    internal fun onResponse(event: PhotoResponseEvent) {
        answered = true
        when (val response = event.response) {
            is PhotoResponse.Success -> {
                capturedStage.complete(Unit)
                if (!deferred) previewStage.complete(previewOf(response))
                photoStage.complete(event)
            }
            is PhotoResponse.Error -> {
                val error = BluetoothSdkException(response.errorCode ?: "photo_request_failed", response.errorMessage)
                when {
                    // Only the preview failed: the capture is written and the photo still on the glasses.
                    response.errorCode == "PREVIEW_FAILED" -> {
                        capturedStage.complete(Unit)
                        previewStage.completeExceptionally(error)
                    }
                    !capturedStage.isCompleted -> fail(error)
                    else -> photoStage.completeExceptionally(error)
                }
            }
        }
    }

    /**
     * The glasses are back after a reconnect or restart: ask again for what is still awaited. The
     * glasses keep a written capture across a restart, but what they sent while the link was down
     * is lost, its `captured` status included: so a capture not known to be written is asked too.
     * Its preview also says it was written; one the glasses never wrote is answered
     * `PHOTO_NOT_PENDING` and fails. One the glasses haven't answered for isn't asked: its
     * take_photo may still be on its way, and a fetch that overtook it would be answered
     * `PHOTO_NOT_PENDING`, failing a photo about to be taken. Without a preview asked for, nothing
     * is asked before [photo]: [captured] waits for its status.
     */
    internal fun resume() {
        if (!deferred || !answered) return
        if (!previewStage.isCompleted) glasses.fetch(request, preview = true)
        if (photoAsked.get() && !photoStage.isCompleted) glasses.fetch(request, preview = false)
    }

    internal fun onFetchRejected(error: Throwable) {
        // A new ASG session resumes outstanding fetches. Keep the original stage deadline.
        if (error is BluetoothSdkException && (error.code == Codes.PEER_RESTARTED || error.code == Codes.UNREACHABLE)) return
        fail(error)
    }

    internal fun fail(error: Throwable) {
        capturedStage.completeExceptionally(error)
        previewStage.completeExceptionally(error)
        photoStage.completeExceptionally(error)
    }

    private suspend fun <T> await(stage: CompletableDeferred<T>, timeoutMs: Long, name: String): T =
        withTimeoutOrNull(timeoutMs) { stage.await() }
            ?: throw BluetoothSdkException("request_timeout", "Photo $name timed out waiting for the glasses.")

    /** Older glasses send no preview: the whole photo stands in, with its pixel size. */
    private fun previewOf(response: PhotoResponse.Success): PhotoPreview {
        val url = response.photoUrl.orEmpty()
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        Uri.parse(url).path?.let { BitmapFactory.decodeFile(it, bounds) }
        return PhotoPreview(url, bounds.outWidth.takeIf { it > 0 }, bounds.outHeight.takeIf { it > 0 })
    }

    internal companion object {
        /** Glasses from this `deferred_photos` version on keep the full photo and send a preview only when asked. */
        const val DEFERRED_PHOTOS_VERSION = 2
        private const val CAPTURED_TIMEOUT_MS = 45_000L
        // Capture, preview ACK and retries, then the send queue's wait behind other photos.
        private const val STAGE_TIMEOUT_MS = 110_000L
    }
}
