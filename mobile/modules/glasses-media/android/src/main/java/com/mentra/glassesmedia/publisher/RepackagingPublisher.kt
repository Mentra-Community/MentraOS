package com.mentra.glassesmedia.publisher

import android.media.MediaCodec
import android.media.MediaFormat
import com.mentra.glassesmedia.passthrough.EncodedFrameBuffer
import com.mentra.glassesmedia.passthrough.PassthroughBridge
import com.mentra.glassesmedia.trace.MediaLog as Log
import com.pedro.encoder.Frame
import com.pedro.encoder.audio.AudioEncoder
import com.pedro.encoder.audio.GetAudioData
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Sends the glasses' stream on as RTMP(S) or SRT without touching its video: each H.264 access unit
 * the receiver hands over ([EncodedFrameBuffer], Annex B) goes to the [RootEncoderIngest] as it is.
 * Only the audio is encoded, PCM to AAC, because RTMP and SRT ingest do not take the glasses' Opus.
 */
class RepackagingPublisher(
  endpoint: String,
  private val captureAudio: Boolean,
  private val bridge: PassthroughBridge,
  private val onState: (String, String) -> Unit,
) : RelayPublisher {
  private val closed = AtomicBoolean(false)
  private val startUs = System.nanoTime() / 1_000
  private var lastVideoUs = 0L
  private val ingest = RootEncoderIngest(endpoint, captureAudio, object : RootEncoderIngest.Listener {
    override fun onConnected() { onState("connected", "") }
    override fun onKeyFrameNeeded() { bridge.wantKeyFrame("ingest starts on a key frame") }
    override fun onFailed(reason: String) { fail(reason) }
  })
  private val audio = AudioEncoder(object : GetAudioData {
    override fun getAudioData(audioBuffer: ByteBuffer, info: MediaCodec.BufferInfo) {
      if (!closed.get()) ingest.sendAudio(audioBuffer, info)
    }
    override fun onAudioFormat(mediaFormat: MediaFormat) {}
  })
  @Volatile private var audioRate = 0

  override fun start() {
    bridge.wantKeyFrame("ingest connection opens on a key frame")
  }

  override fun onEncodedFrame(frame: EncodedFrameBuffer, receivedAtNs: Long) {
    if (closed.get()) return
    // Frames can arrive together after a stall, and RTMP counts in milliseconds.
    lastVideoUs = maxOf(System.nanoTime() / 1_000 - startUs, lastVideoUs + 1_000)
    if (ingest.sendVideo(frame, lastVideoUs)) bridge.noteOut(frame.sizeBytes, frame.isKeyFrame)
    else bridge.noteDropped()
  }

  override fun onPcm(bytes: ByteArray, rate: Int, channels: Int) {
    if (closed.get() || !captureAudio || channels != 1) return
    if (audioRate != rate) {
      // The first buffer, or the glasses' audio changed source mid-stream: the AAC encoder follows it.
      audio.stop()
      if (!audio.prepareAudioEncoder(AUDIO_BITRATE, rate, false)) return fail("AAC encoder refused $rate Hz")
      ingest.setAudioRate(rate)
      audio.start(startUs)
      audioRate = rate
    }
    audio.inputPCMData(Frame(bytes, 0, bytes.size, System.nanoTime() / 1_000))
  }

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    runCatching { audio.stop() }
    ingest.close()
  }

  private fun fail(reason: String) {
    if (closed.get()) return
    Log.w(TAG, reason)
    onState("failed", reason)
  }

  companion object {
    private const val TAG = "RepackagingPublisher"
    private const val AUDIO_BITRATE = 64_000
  }
}
