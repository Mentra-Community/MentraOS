package com.mentra.glassesmedia.publisher

import com.mentra.glassesmedia.passthrough.EncodedFrameBuffer
import com.mentra.glassesmedia.source.I420Planes

/** The relay's outbound leg: sends the glasses' stream on to its destination. */
interface RelayPublisher {
  fun start()
  fun onPcm(bytes: ByteArray, rate: Int, channels: Int)
  fun onEncodedFrame(frame: EncodedFrameBuffer, receivedAtNs: Long)
  /** Decoded frames; only a re-encoding WHIP publisher takes them. */
  fun onVideoFrame(planes: I420Planes) {}
  fun close()

  companion object {
    /** RTMP(S) and SRT repackage the glasses' H.264; an http(s) URL is WHIP. */
    fun repackages(endpoint: String): Boolean =
      endpoint.startsWith("rtmp://") || endpoint.startsWith("rtmps://") || endpoint.startsWith("srt://")
  }
}
