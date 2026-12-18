package com.mentra.glassesmedia.publisher

import android.media.MediaCodec
import android.media.MediaFormat
import com.mentra.glassesmedia.passthrough.EncodedFrameBuffer
import com.mentra.glassesmedia.passthrough.PassthroughBridge
import com.mentra.glassesmedia.trace.MediaLog as Log
import com.pedro.common.AudioCodec
import com.pedro.common.ConnectChecker
import com.pedro.common.VideoCodec
import com.pedro.encoder.Frame
import com.pedro.encoder.audio.AudioEncoder
import com.pedro.encoder.audio.GetAudioData
import com.pedro.rtmp.rtmp.RtmpClient
import com.pedro.srt.srt.SrtClient
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Sends the glasses' stream on as RTMP(S) or SRT without touching its video: each H.264 access unit
 * the receiver hands over ([EncodedFrameBuffer], Annex B) goes into FLV or MPEG-TS as it is. Only the
 * audio is encoded, PCM to AAC, because RTMP and SRT ingest do not take the glasses' Opus.
 *
 * The connection opens on the first key frame, whose SPS and PPS the muxer needs up front.
 */
class RepackagingPublisher(
  private val endpoint: String,
  private val captureAudio: Boolean,
  private val bridge: PassthroughBridge,
  private val onState: (String, String) -> Unit,
) : RelayPublisher {
  private val closed = AtomicBoolean(false)
  private val connecting = AtomicBoolean(false)
  private val startUs = System.nanoTime() / 1_000
  private val checker = object : ConnectChecker {
    override fun onConnectionStarted(url: String) {}
    override fun onConnectionSuccess() { onState("connected", "") }
    override fun onConnectionFailed(reason: String) { fail("Ingest connection failed: $reason") }
    override fun onDisconnect() { if (!closed.get()) fail("Ingest disconnected") }
    override fun onAuthError() { fail("Ingest refused the stream key") }
    override fun onAuthSuccess() {}
  }
  private val client = Client.forUrl(endpoint, checker)
  private val audio = AudioEncoder(object : GetAudioData {
    override fun getAudioData(audioBuffer: ByteBuffer, info: MediaCodec.BufferInfo) {
      if (!closed.get()) client.sendAudio(audioBuffer, info)
    }
    override fun onAudioFormat(mediaFormat: MediaFormat) {}
  })
  @Volatile private var audioRate = 0

  override fun start() {
    client.setVideoCodec(VideoCodec.H264)
    client.setAudioCodec(AudioCodec.AAC)
    if (!captureAudio) client.setOnlyVideo(true)
    bridge.wantKeyFrame("ingest connection opens on a key frame")
  }

  override fun onEncodedFrame(frame: EncodedFrameBuffer, receivedAtNs: Long) {
    if (closed.get()) return
    val units = frame.data.duplicate()
    if (connecting.compareAndSet(false, true)) {
      val config = if (frame.isKeyFrame) H264ParameterSets.find(units) else null
      if (config == null) {
        connecting.set(false)
        bridge.noteDropped()
        return
      }
      client.setVideoInfo(config.sps, config.pps, null)
      client.setVideoResolution(frame.getWidth(), frame.getHeight())
      client.connect(endpoint)
    }
    val info = MediaCodec.BufferInfo().apply {
      set(0, units.remaining(), System.nanoTime() / 1_000 - startUs, if (frame.isKeyFrame) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
    }
    client.sendVideo(units, info)
    bridge.noteOut(info.size, frame.isKeyFrame)
  }

  override fun onPcm(bytes: ByteArray, rate: Int, channels: Int) {
    if (closed.get() || !captureAudio || channels != 1) return
    if (audioRate != rate) {
      // The first buffer, or the glasses' audio changed source mid-stream: the AAC encoder follows it.
      audio.stop()
      if (!audio.prepareAudioEncoder(AUDIO_BITRATE, rate, false)) return fail("AAC encoder refused $rate Hz")
      client.setAudioInfo(rate, false)
      audio.start(startUs)
      audioRate = rate
    }
    audio.inputPCMData(Frame(bytes, 0, bytes.size, System.nanoTime() / 1_000))
  }

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    runCatching { audio.stop() }
    client.disconnect()
  }

  private fun fail(reason: String) {
    if (closed.get()) return
    Log.w(TAG, reason)
    onState("failed", reason)
  }

  /** The two RootEncoder clients share every call used here but no interface. */
  private sealed interface Client {
    fun setVideoCodec(codec: VideoCodec)
    fun setAudioCodec(codec: AudioCodec)
    fun setOnlyVideo(only: Boolean)
    fun setVideoInfo(sps: ByteBuffer, pps: ByteBuffer, vps: ByteBuffer?)
    fun setVideoResolution(width: Int, height: Int)
    fun setAudioInfo(rate: Int, stereo: Boolean)
    fun connect(url: String)
    fun sendVideo(buffer: ByteBuffer, info: MediaCodec.BufferInfo)
    fun sendAudio(buffer: ByteBuffer, info: MediaCodec.BufferInfo)
    fun disconnect()

    class Rtmp(private val c: RtmpClient) : Client {
      override fun setVideoCodec(codec: VideoCodec) = c.setVideoCodec(codec)
      override fun setAudioCodec(codec: AudioCodec) = c.setAudioCodec(codec)
      override fun setOnlyVideo(only: Boolean) = c.setOnlyVideo(only)
      override fun setVideoInfo(sps: ByteBuffer, pps: ByteBuffer, vps: ByteBuffer?) = c.setVideoInfo(sps, pps, vps)
      override fun setVideoResolution(width: Int, height: Int) = c.setVideoResolution(width, height)
      override fun setAudioInfo(rate: Int, stereo: Boolean) = c.setAudioInfo(rate, stereo)
      override fun connect(url: String) = c.connect(url)
      override fun sendVideo(buffer: ByteBuffer, info: MediaCodec.BufferInfo) = c.sendVideo(buffer, info)
      override fun sendAudio(buffer: ByteBuffer, info: MediaCodec.BufferInfo) = c.sendAudio(buffer, info)
      override fun disconnect() = c.disconnect()
    }

    class Srt(private val c: SrtClient) : Client {
      override fun setVideoCodec(codec: VideoCodec) = c.setVideoCodec(codec)
      override fun setAudioCodec(codec: AudioCodec) = c.setAudioCodec(codec)
      override fun setOnlyVideo(only: Boolean) = c.setOnlyVideo(only)
      override fun setVideoInfo(sps: ByteBuffer, pps: ByteBuffer, vps: ByteBuffer?) = c.setVideoInfo(sps, pps, vps)
      override fun setVideoResolution(width: Int, height: Int) {}
      override fun setAudioInfo(rate: Int, stereo: Boolean) = c.setAudioInfo(rate, stereo)
      override fun connect(url: String) = c.connect(url)
      override fun sendVideo(buffer: ByteBuffer, info: MediaCodec.BufferInfo) = c.sendVideo(buffer, info)
      override fun sendAudio(buffer: ByteBuffer, info: MediaCodec.BufferInfo) = c.sendAudio(buffer, info)
      override fun disconnect() = c.disconnect()
    }

    companion object {
      fun forUrl(url: String, checker: ConnectChecker): Client =
        if (url.startsWith("srt://")) Srt(SrtClient(checker)) else Rtmp(RtmpClient(checker))
    }
  }

  companion object {
    private const val TAG = "RepackagingPublisher"
    private const val AUDIO_BITRATE = 64_000
  }
}

/** SPS and PPS of an Annex B key frame, each with its 4-byte start code, as RootEncoder takes them. */
internal object H264ParameterSets {
  class Config(val sps: ByteBuffer, val pps: ByteBuffer)

  fun find(annexB: ByteBuffer): Config? {
    var sps: ByteArray? = null
    var pps: ByteArray? = null
    for (nal in units(annexB)) {
      when (nal[0].toInt() and 0x1F) {
        7 -> sps = sps ?: nal
        8 -> pps = pps ?: nal
      }
    }
    return Config(withStartCode(sps ?: return null), withStartCode(pps ?: return null))
  }

  /** The NAL units of an Annex B buffer, start codes removed. */
  fun units(annexB: ByteBuffer): List<ByteArray> {
    val b = ByteArray(annexB.remaining()).also { annexB.duplicate().get(it) }
    val starts = mutableListOf<Pair<Int, Int>>() // (start code offset, payload offset)
    var i = 0
    while (i + 3 <= b.size) {
      if (b[i].toInt() == 0 && b[i + 1].toInt() == 0) {
        if (b[i + 2].toInt() == 1) { starts += i to i + 3; i += 3; continue }
        if (i + 4 <= b.size && b[i + 2].toInt() == 0 && b[i + 3].toInt() == 1) { starts += i to i + 4; i += 4; continue }
      }
      i++
    }
    return starts.mapIndexedNotNull { n, (_, payload) ->
      val end = if (n + 1 < starts.size) starts[n + 1].first else b.size
      if (end > payload) b.copyOfRange(payload, end) else null
    }
  }

  private fun withStartCode(nal: ByteArray): ByteBuffer =
    ByteBuffer.allocate(nal.size + 4).put(byteArrayOf(0, 0, 0, 1)).put(nal).also { it.flip() }
}
