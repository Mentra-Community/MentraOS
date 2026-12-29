package com.mentra.glassesmedia.publisher

import android.media.MediaCodec
import com.mentra.glassesmedia.passthrough.EncodedFrameBuffer
import com.pedro.common.AudioCodec
import com.pedro.common.ConnectChecker
import com.pedro.common.StreamingStatsReport
import com.pedro.common.VideoCodec
import com.pedro.rtmp.rtmp.RtmpClient
import com.pedro.srt.srt.SrtClient
import java.nio.ByteBuffer

/**
 * One RTMP(S) or SRT connection through RootEncoder, and everything particular to that library: it
 * needs the video's parameter sets before it connects, writes the ones it was last given rather than a
 * frame's own, and discards every frame until its sender runs. Callers only send frames.
 */
internal class RootEncoderIngest(
  private val endpoint: String,
  withAudio: Boolean,
  private val listener: Listener,
  createClient: (ConnectChecker) -> Client = { Client.forUrl(endpoint, it) },
) {
  interface Listener {
    fun onConnected()
    /** The connection takes frames, and the stream starts on the next key frame. */
    fun onKeyFrameNeeded()
    fun onFailed(reason: String)
  }

  private enum class Stage { IDLE, CONNECTING, READY, STREAMING }

  @Volatile private var stage = Stage.IDLE
  private var parameterSets: H264ParameterSets.Config? = null
  private val client = createClient(object : ConnectChecker {
    override fun onConnectionStarted(url: String) {}
    override fun onConnectionSuccess() = listener.onConnected()
    override fun onConnectionFailed(reason: String) = listener.onFailed("Ingest connection failed: $reason")
    override fun onDisconnect() = listener.onFailed("Ingest disconnected")
    override fun onAuthError() = listener.onFailed("Ingest refused the stream key")
    override fun onAuthSuccess() {}
    // RootEncoder reports as soon as its sender runs, and nothing else says so: onConnectionSuccess
    // comes before, while frames are still discarded.
    override fun onStreamingStats(report: StreamingStatsReport) {
      if (stage != Stage.CONNECTING) return
      stage = Stage.READY
      listener.onKeyFrameNeeded()
    }
  })

  init {
    client.setVideoCodec(VideoCodec.H264)
    client.setAudioCodec(AudioCodec.AAC)
    if (!withAudio) client.setOnlyVideo(true)
  }

  /** The first key frame opens the connection. False when the frame is not part of the stream. */
  fun sendVideo(frame: EncodedFrameBuffer, timestampUs: Long): Boolean {
    val units = frame.data.duplicate()
    val sets = if (frame.isKeyFrame) H264ParameterSets.find(units) else null
    if (sets != null && sets != parameterSets) {
      client.setVideoInfo(sets.sps.duplicate(), sets.pps.duplicate(), null)
      parameterSets = sets
    }
    if (sets != null && stage == Stage.IDLE) {
      stage = Stage.CONNECTING
      client.setVideoResolution(frame.getWidth(), frame.getHeight())
      client.connect(endpoint)
    }
    if (sets != null && stage == Stage.READY) stage = Stage.STREAMING
    if (stage != Stage.STREAMING) return false
    val info = MediaCodec.BufferInfo().apply {
      set(0, units.remaining(), timestampUs, if (frame.isKeyFrame) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
    }
    client.sendVideo(units, info)
    return true
  }

  fun setAudioRate(rate: Int) = client.setAudioInfo(rate, false)

  fun sendAudio(buffer: ByteBuffer, info: MediaCodec.BufferInfo) = client.sendAudio(buffer, info)

  fun close() = client.disconnect()

  /** The two RootEncoder clients share every call used here but no interface. */
  interface Client {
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
      /**
       * SRT runs over UDP, where sending to a server that is gone still succeeds. A server that is there
       * sends something every second, even with nothing to acknowledge. 5 s is libsrt's own limit.
       */
      private const val SRT_SERVER_SILENCE_MS = 5_000L

      /**
       * How long the server holds the video, so that a lost packet can be sent again in time. The
       * library's 120 ms is too short for a server 100 ms away. `latency=` in the URL overrides it.
       */
      private const val SRT_LATENCY_MS = 500

      fun forUrl(url: String, checker: ConnectChecker): Client =
        if (url.startsWith("srt://")) {
          Srt(SrtClient(checker).apply {
            setServerSilenceTimeout(SRT_SERVER_SILENCE_MS)
            setLatency(SRT_LATENCY_MS)
          })
        } else {
          Rtmp(RtmpClient(checker))
        }
    }
  }
}

/** SPS and PPS of an Annex B key frame, each with its 4-byte start code, as RootEncoder takes them. */
internal object H264ParameterSets {
  data class Config(val sps: ByteBuffer, val pps: ByteBuffer)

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
