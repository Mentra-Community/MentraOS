package com.mentra.glassesmedia.publisher

import android.media.MediaCodec
import com.mentra.glassesmedia.passthrough.EncodedFrameBuffer
import com.pedro.common.AudioCodec
import com.pedro.common.ConnectChecker
import com.pedro.common.StreamingStatsReport
import com.pedro.common.Throughput
import com.pedro.common.VideoCodec
import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Test

class RootEncoderIngestTest {
  /** In order: what RootEncoder was given, and the key frame asked for. */
  private val calls = mutableListOf<String>()
  private lateinit var checker: ConnectChecker
  private val ingest = RootEncoderIngest("srt://host:1", false, object : RootEncoderIngest.Listener {
    override fun onConnected() {}
    override fun onKeyFrameNeeded() { calls += "key frame needed" }
    override fun onFailed(reason: String) {}
  }) { checker = it; FakeClient() }

  @Test
  fun theStreamStartsOnAKeyFrameSentAfterTheConnectionTakesFrames() {
    ingest.sendVideo(key(1), 0)
    ingest.sendVideo(delta(2), 0)
    checker.onConnectionSuccess()
    ingest.sendVideo(key(3), 0)
    takeFrames()
    ingest.sendVideo(delta(4), 0)
    ingest.sendVideo(key(5), 0)
    ingest.sendVideo(delta(6), 0)
    assertEquals(listOf("sps 1", "connect", "key frame needed", "frame 5", "frame 6"), calls)
  }

  @Test
  fun aKeyFrameOfAnotherSizeBringsItsOwnParameterSets() {
    ingest.sendVideo(key(1), 0)
    takeFrames()
    ingest.sendVideo(key(2), 0)
    ingest.sendVideo(key(3, sps = 2), 0)
    ingest.sendVideo(key(4, sps = 2), 0)
    assertEquals(listOf("sps 1", "connect", "key frame needed", "frame 2", "sps 2", "frame 3", "frame 4"), calls)
  }

  private fun takeFrames() = checker.onStreamingStats(StreamingStatsReport(0, 0, 0, 0f, Throughput.UNKNOWN, 0, 0))

  /** The last byte tells one frame from another. */
  private fun key(id: Int, sps: Int = 1) = frame(byteArrayOf(0, 0, 0, 1, 0x67, sps.toByte(), 0, 0, 0, 1, 0x68, 1, 0, 0, 0, 1, 0x65, id.toByte()), true)
  private fun delta(id: Int) = frame(byteArrayOf(0, 0, 0, 1, 0x41, id.toByte()), false)
  private fun frame(bytes: ByteArray, key: Boolean) = EncodedFrameBuffer(ByteBuffer.wrap(bytes), 1280, 720, key)

  private inner class FakeClient : RootEncoderIngest.Client {
    override fun setVideoCodec(codec: VideoCodec) {}
    override fun setAudioCodec(codec: AudioCodec) {}
    override fun setOnlyVideo(only: Boolean) {}
    override fun setVideoInfo(sps: ByteBuffer, pps: ByteBuffer, vps: ByteBuffer?) { calls += "sps ${last(sps)}" }
    override fun setVideoResolution(width: Int, height: Int) {}
    override fun setAudioInfo(rate: Int, stereo: Boolean) {}
    override fun connect(url: String) { calls += "connect" }
    override fun sendVideo(buffer: ByteBuffer, info: MediaCodec.BufferInfo) { calls += "frame ${last(buffer)}" }
    override fun sendAudio(buffer: ByteBuffer, info: MediaCodec.BufferInfo) {}
    override fun disconnect() {}
    private fun last(buffer: ByteBuffer): Int = buffer.get(buffer.limit() - 1).toInt()
  }
}
