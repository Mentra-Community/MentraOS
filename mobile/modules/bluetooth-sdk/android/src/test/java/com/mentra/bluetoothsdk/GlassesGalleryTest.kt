package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.glasses.messages.MessageClock
import com.mentra.glasses.messages.MessageNode
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class GlassesGalleryTest {
    private val clock = object : MessageClock {
        override fun now() = 0L

        override fun schedule(delayMs: Long, work: () -> Unit): () -> Unit = {}
    }
    private val transport = GlassesTransport(clock)
    private val asked = mutableListOf<Pair<String, String>>()

    private fun received(name: String, content: String): GlassesTransport.AppFile {
        val file = File.createTempFile("gallery", null).apply { writeText(content) }
        return GlassesTransport.AppFile("gallery/$name", file.length(), file.length(), file.path, "AB12")
    }

    @Test
    fun listsTheCapturesAndFetchesAFileOverTheTransport() = runTest {
        val gallery = GlassesGallery(transport) { type, body, _ ->
            asked += type to body.toString()
            when (type) {
                "gallery_list" -> MessageNode.Answer(
                    JSONObject().put(
                        "captures",
                        JSONArray().put(
                            JSONObject()
                                .put("capture_id", "photo-1_IMG_1").put("type", "photo").put("timestamp", 5).put("total_size", 3)
                                .put("request_id", "photo-1")
                                .put("files", JSONArray().put(JSONObject().put("name", "IMG_1.jpg").put("size", 3).put("role", "primary"))),
                        ),
                    ),
                    null,
                    null,
                )
                "gallery_fetch" -> {
                    transport.appFiles!!(received("IMG_1.jpg", "jpg"))
                    MessageNode.Answer(JSONObject(), null, null)
                }
                else -> MessageNode.Answer(JSONObject(), null, null)
            }
        }

        val capture = gallery.listCaptures().single()
        assertEquals("photo-1", capture.requestId)
        assertEquals(GlassesGallery.CaptureFile("IMG_1.jpg", 3, "primary"), capture.files.single())

        val destination = File.createTempFile("destination", ".jpg")
        val sha = gallery.fetchFile("IMG_1.jpg", 3, destination)
        assertEquals("ab12", sha)
        assertEquals("jpg", destination.readText())

        gallery.acknowledgeCapture("photo-1_IMG_1", "ack-1")
        assertEquals(
            listOf("gallery_list", "gallery_fetch", "gallery_ack"),
            asked.map { it.first },
        )
    }

    @Test
    fun deletesAFileThatArrivesAfterItsFetchWasCancelled() = runTest {
        val answer = CompletableDeferred<MessageNode.Answer>()
        val gallery = GlassesGallery(transport) { _, _, _ -> answer.await() }

        val fetching = async { gallery.fetchFile("VID_1.mp4", 3, File.createTempFile("destination", ".mp4")) }
        yield()
        fetching.cancelAndJoin()
        val late = received("VID_1.mp4", "mp4")
        transport.appFiles!!(late)

        assertFalse(File(late.path!!).exists())
        assertTrue(fetching.isCancelled)
    }
}
