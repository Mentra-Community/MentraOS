package com.mentra.bluetoothsdk

import org.assertj.core.api.Assertions.assertThat
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Test

class PhotoCaptureTest {
    private val calls = mutableListOf<String>()
    private val glasses =
        object : PhotoCapture.Glasses {
            override fun fetch(request: PhotoRequest, preview: Boolean) {
                calls += if (preview) "preview" else "fetch"
            }

            override fun release(requestId: String) {
                calls += "release"
            }

            override fun forget(requestId: String) {
                calls += "forget"
            }
        }

    private fun saved(requestId: String) =
        PhotoResponseEvent(
            mapOf(
                "requestId" to requestId,
                "state" to "success",
                "photoUrl" to "file:///cache/photo.jpg",
                "timestamp" to 1L,
            ),
        )

    @Test
    fun `a photo that arrived is still deleted from the glasses on release`(): Unit = runBlocking {
        val capture = PhotoCapture(PhotoRequest(requestId = "p1", size = PhotoSize.MEDIUM), deferred = true, glasses)
        capture.onStatus(PhotoStatusEvent(mapOf("requestId" to "p1", "status" to "captured")))
        capture.onResponse(saved("p1"))
        assertThat(capture.photo().requestId).isEqualTo("p1")
        capture.release()
        assertThat(calls).containsExactly("forget", "release")
    }

    @Test
    fun `a preview proves admission even when the command answer times out`(): Unit = runBlocking {
        val capture = capture()
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        capture.onCaptureRejected(BluetoothSdkException("timeout", "-"))
        capture.onResponse(saved("p1"))
        assertThat(capture.photo().requestId).isEqualTo("p1")
    }

    @Test
    fun `a rejection before admission fails every capture stage`(): Unit = runBlocking {
        val capture = capture()
        capture.onCaptureRejected(BluetoothSdkException("timeout", "-"))
        assertThat(errorCode { capture.captured() }).isEqualTo("timeout")
        assertThat(errorCode { capture.preview() }).isEqualTo("timeout")
        assertThat(errorCode { capture.photo() }).isEqualTo("timeout")
    }

    @Test
    fun `fetch survives a peer restart and an unavailable link until the next session`(): Unit = runBlocking {
        val capture = capture()
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        val photo = async { capture.photo() }
        yield()
        for (code in listOf("peer_restarted", "unreachable")) {
            capture.onFetchRejected(BluetoothSdkException(code, "-"))
            capture.resume()
        }
        assertThat(calls).containsExactly("fetch", "fetch", "fetch")
        capture.onResponse(saved("p1"))
        assertThat(photo.await().requestId).isEqualTo("p1")
    }

    @Test
    fun `a terminal fetch rejection fails the stage and is not retried on reconnect`(): Unit = runBlocking {
        val capture = capture()
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        val photo = async { errorCode { capture.photo() } }
        yield()
        capture.onFetchRejected(BluetoothSdkException("photo_not_pending", "-"))
        capture.resume()
        assertThat(photo.await()).isEqualTo("photo_not_pending")
        assertThat(calls).containsExactly("fetch")
    }

    @Test
    fun `after a reconnect only what is still awaited is asked again`() {
        val capture = PhotoCapture(PhotoRequest(requestId = "p1", size = PhotoSize.MEDIUM, preview = true), deferred = true, glasses)
        capture.onStatus(PhotoStatusEvent(mapOf("requestId" to "p1", "status" to "captured")))
        capture.resume()
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        capture.resume()
        assertThat(calls).containsExactly("preview")
    }

    private fun status(status: String) = PhotoStatusEvent(mapOf("requestId" to "p1", "status" to status))

    private fun failed(errorCode: String) =
        PhotoResponseEvent(
            mapOf("requestId" to "p1", "state" to "error", "errorCode" to errorCode, "errorMessage" to "-", "timestamp" to 1L),
        )

    private suspend fun errorCode(stage: suspend () -> Any?): String? =
        (runCatching { stage() }.exceptionOrNull() as? BluetoothSdkException)?.code

    private fun capture(preview: Boolean = true) =
        PhotoCapture(PhotoRequest(requestId = "p1", size = PhotoSize.MEDIUM, preview = preview), deferred = true, glasses) { null }

    @Test
    fun `a capture whose captured status a restart lost is asked for its preview, which settles it`(): Unit = runBlocking {
        val capture = capture()
        capture.onStatus(status("queued"))
        capture.resume()
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        capture.captured()
        assertThat(capture.preview().width).isEqualTo(500)
        capture.resume()
        assertThat(calls).containsExactly("preview")
    }

    @Test
    fun `a capture the glasses never took fails once asked after a restart`(): Unit = runBlocking {
        val capture = capture()
        capture.onStatus(status("queued"))
        capture.resume()
        capture.onResponse(failed("PHOTO_NOT_PENDING"))
        assertThat(calls).containsExactly("preview")
        assertThat(errorCode { capture.captured() }).isEqualTo("PHOTO_NOT_PENDING")
        assertThat(errorCode { capture.preview() }).isEqualTo("PHOTO_NOT_PENDING")
    }

    @Test
    fun `a capture the glasses haven't answered for isn't asked on resume`() {
        val capture = capture()
        capture.resume()
        assertThat(calls).isEmpty()
        capture.onStatus(status("queued"))
        capture.resume()
        assertThat(calls).containsExactly("preview")
    }

    @Test
    fun `a failed preview still means the capture is written`(): Unit = runBlocking {
        val capture = capture()
        capture.onStatus(status("queued"))
        capture.onResponse(failed("PREVIEW_FAILED"))
        capture.captured()
        assertThat(errorCode { capture.preview() }).isEqualTo("PREVIEW_FAILED")
    }

    @Test
    fun `a photo without a preview comes by itself, and is fetched only when it was cut off`(): Unit = runBlocking {
        val capture = capture(preview = false)
        val photo = async { capture.photo() }
        yield()
        capture.onStatus(status("captured"))
        assertThat(calls).isEmpty()
        capture.onResponse(failed("BLE_TRANSFER_FAILED"))
        assertThat(calls).containsExactly("fetch")
        // The glasses came back after a lost link.
        capture.resume()
        assertThat(calls).containsExactly("fetch", "fetch")
        capture.onResponse(saved("p1"))
        assertThat(photo.await().requestId).isEqualTo("p1")
    }

    @Test
    fun `a photo cut off twice fails`(): Unit = runBlocking {
        val capture = capture(preview = false)
        capture.onStatus(status("captured"))
        repeat(2) { capture.onResponse(failed("BLE_TRANSFER_FAILED")) }
        assertThat(calls).containsExactly("fetch")
        assertThat(errorCode { capture.photo() }).isEqualTo("BLE_TRANSFER_FAILED")
    }

    @Test
    fun `after a preview the full photo waits until it is asked for`(): Unit = runBlocking {
        val capture = capture()
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        assertThat(calls).isEmpty()
        val photo = async { capture.photo() }
        yield()
        assertThat(calls).containsExactly("fetch")
        capture.onResponse(saved("p1"))
        assertThat(photo.await().requestId).isEqualTo("p1")
    }

    @Test
    fun `without a preview asked for there is none`(): Unit = runBlocking {
        val capture = PhotoCapture(PhotoRequest(requestId = "p1", size = PhotoSize.MEDIUM), deferred = true, glasses)
        capture.onStatus(PhotoStatusEvent(mapOf("requestId" to "p1", "status" to "captured")))
        val error = runCatching { capture.preview() }.exceptionOrNull() as BluetoothSdkException
        assertThat(error.code).isEqualTo("preview_not_requested")
    }

    @Test
    fun `the full photo comes with its thumbnail, made once`(): Unit = runBlocking {
        val made = mutableListOf<String>()
        val capture =
            PhotoCapture(PhotoRequest(requestId = "p1", size = PhotoSize.MEDIUM), deferred = true, glasses) { url ->
                made += url
                PhotoThumbnail("file:///cache/photo.thumb.jpg", 512, 384, size = 30_000)
            }
        capture.onStatus(PhotoStatusEvent(mapOf("requestId" to "p1", "status" to "captured")))
        capture.onResponse(saved("p1"))
        val photo = capture.photo()
        assertThat(photo.thumbnail?.url).isEqualTo("file:///cache/photo.thumb.jpg")
        assertThat(photo.values["thumbnail"])
            .isEqualTo(
                mapOf(
                    "fileUri" to "file:///cache/photo.thumb.jpg",
                    "width" to 512,
                    "height" to 384,
                    "mimeType" to "image/jpeg",
                    "size" to 30_000L,
                ),
            )
        assertThat(capture.photo()).isSameAs(photo)
        assertThat(made).containsExactly("file:///cache/photo.jpg")
    }

    @Test
    fun `a photo that can't be read has no thumbnail`(): Unit = runBlocking {
        val capture = PhotoCapture(PhotoRequest(requestId = "p1", size = PhotoSize.MEDIUM), deferred = true, glasses) { null }
        capture.onStatus(PhotoStatusEvent(mapOf("requestId" to "p1", "status" to "captured")))
        capture.onResponse(saved("p1"))
        assertThat(capture.photo().thumbnail).isNull()
        assertThat(capture.photo().values).doesNotContainKey("thumbnail")
    }

    @Test
    fun `a press taken with the last subscription's preview is still asked for its photo`(): Unit = runBlocking {
        val capture = capture(preview = false)
        capture.onPreview(PhotoPreview("data:image/jpeg;base64,AA==", 500, 375))
        assertThat(calls).containsExactly("fetch")
    }
}
