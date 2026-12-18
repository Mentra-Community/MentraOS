package com.mentra.qc.videosound

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.nio.ByteOrder

/**
 * A video's sound track as the file holds it, decoded to PCM. QC measures the microphone from it: a player's
 * visualizer gives a normalized waveform, whatever the microphone heard.
 */
class VideoSoundModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("VideoSound")
    AsyncFunction("decodeAudio") { uri: String -> decodeAudio(Uri.parse(uri).path ?: uri) }
  }
}

private const val TIMEOUT_US = 10_000L

/** Every channel interleaved, -1 to 1; null when the file has no sound track. */
fun decodeAudio(path: String): FloatArray? {
  val extractor = MediaExtractor()
  try {
    extractor.setDataSource(path)
    val track = (0 until extractor.trackCount).firstOrNull {
      extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
    } ?: return null
    extractor.selectTrack(track)
    val format = extractor.getTrackFormat(track)
    val codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME)!!)
    try {
      codec.configure(format, null, null, 0)
      codec.start()
      return drain(extractor, codec)
    } finally {
      codec.release()
    }
  } finally {
    extractor.release()
  }
}

private fun drain(extractor: MediaExtractor, codec: MediaCodec): FloatArray {
  val samples = ArrayList<Float>()
  val info = MediaCodec.BufferInfo()
  var inputDone = false
  while (true) {
    if (!inputDone) {
      val index = codec.dequeueInputBuffer(TIMEOUT_US)
      if (index >= 0) {
        val size = extractor.readSampleData(codec.getInputBuffer(index)!!, 0)
        if (size < 0) {
          codec.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
          inputDone = true
        } else {
          codec.queueInputBuffer(index, 0, size, extractor.sampleTime, 0)
          extractor.advance()
        }
      }
    }
    val index = codec.dequeueOutputBuffer(info, TIMEOUT_US)
    if (index < 0) continue
    val buffer = codec.getOutputBuffer(index)!!.order(ByteOrder.nativeOrder())
    buffer.position(info.offset)
    buffer.limit(info.offset + info.size)
    val float = codec.outputFormat.let {
      it.containsKey(MediaFormat.KEY_PCM_ENCODING) && it.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
    }
    if (float) {
      val pcm = buffer.asFloatBuffer()
      while (pcm.hasRemaining()) samples.add(pcm.get())
    } else {
      val pcm = buffer.asShortBuffer()
      while (pcm.hasRemaining()) samples.add(pcm.get() / 32768f)
    }
    codec.releaseOutputBuffer(index, false)
    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return samples.toFloatArray()
  }
}
