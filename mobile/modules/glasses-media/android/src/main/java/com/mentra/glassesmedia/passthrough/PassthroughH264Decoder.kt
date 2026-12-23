package com.mentra.glassesmedia.passthrough

import java.nio.ByteBuffer
import org.webrtc.EncodedImage
import org.webrtc.VideoCodecInfo
import org.webrtc.VideoCodecStatus
import org.webrtc.VideoDecoder
import org.webrtc.VideoDecoderFactory
import org.webrtc.VideoFrame

/**
 * A decoder that does not decode. It copies the H.264 bytes libwebrtc hands it into an
 * [EncodedFrameBuffer] and gives that to [onFrame], the phone's uplink, untouched.
 *
 * libwebrtc gets the same buffer as the decoded frame, but only so that it sees a stream it decodes:
 * its render queue drops pictures that are late or due together, as after a stall on the hotspot leg.
 * That is right for pictures and wrong here, where every delta frame needs the ones before it.
 *
 * Two rules keep the forwarded stream decodable downstream:
 *
 * - A frame that follows a loss is dropped. [VideoDecoder.DecodeInfo.isMissingFrames] says the
 *   glasses' frames did not all arrive, and a delta frame after a gap references something that never
 *   made it. Returning [VideoCodecStatus.ERROR] is how libwebrtc is told to stop feeding delta
 *   frames and ask the glasses for a key frame, which is exactly the repair needed.
 * - Frames wait for a key frame while the bridge says so, for the same reason.
 */
class PassthroughH264Decoder(
  private val bridge: PassthroughBridge,
  private val onFrame: EncodedFrameListener,
) : VideoDecoder {
  @Volatile private var callback: VideoDecoder.Callback? = null

  override fun initDecode(settings: VideoDecoder.Settings, decodeCallback: VideoDecoder.Callback): VideoCodecStatus {
    callback = decodeCallback
    return VideoCodecStatus.OK
  }

  override fun release(): VideoCodecStatus {
    callback = null
    return VideoCodecStatus.OK
  }

  // `info` is nullable on purpose: libwebrtc can hand this callback a null DecodeInfo over JNI, and a
  // non-null Kotlin parameter turns that into an NPE inside the native thread, which aborts the app.
  override fun decode(image: EncodedImage, info: VideoDecoder.DecodeInfo?): VideoCodecStatus {
    val deliver = callback ?: return VideoCodecStatus.UNINITIALIZED
    bridge.noteIn()
    val key = image.frameType == EncodedImage.FrameType.VideoFrameKey
    if (!key) {
      if (info?.isMissingFrames == true) bridge.wantKeyFrame("frames lost on the glasses hotspot leg")
      if (bridge.isWaitingForKeyFrame()) {
        bridge.noteDropped()
        return VideoCodecStatus.ERROR
      }
    }
    val bytes = image.buffer.duplicate()
    val copy = ByteBuffer.allocateDirect(bytes.remaining())
    copy.put(bytes)
    copy.flip()
    // Opened by the key frame itself, here, rather than when it leaves the encoder: the delta frames
    // right behind it arrive before the encoder thread has run, and must not be dropped for waiting.
    if (key) bridge.keyFrameForwarded()
    // Stamped here, before libwebrtc's sender-side bitrate dropper can discard it unannounced, so the
    // encoder sees a gap in the order and can withhold the deltas that depend on what went missing.
    val buffer = EncodedFrameBuffer(copy, image.encodedWidth, image.encodedHeight, key, bridge.nextSequence())
    val frame = VideoFrame(buffer, image.rotation, image.captureTimeNs)
    try {
      onFrame.onEncodedFrame(buffer, image.captureTimeNs)
      deliver.onDecodedFrame(frame, null, null)
    } finally {
      buffer.release()
    }
    return VideoCodecStatus.OK
  }

  override fun getImplementationName(): String = IMPLEMENTATION_NAME

  companion object {
    const val IMPLEMENTATION_NAME = "MentraH264Passthrough"
  }
}

/** Receives each encoded frame, in order and without gaps, on libwebrtc's decode thread. */
fun interface EncodedFrameListener {
  fun onEncodedFrame(frame: EncodedFrameBuffer, timestampNs: Long)
}

/**
 * Advertise only H.264 profiles supported by the platform. The passthrough publisher
 * forwards the encoded frames from [PassthroughH264Decoder] and requires H.264 input.
 */
class PassthroughDecoderFactory(
  private val wrapped: VideoDecoderFactory,
  private val bridge: PassthroughBridge,
  private val onFrame: EncodedFrameListener,
) : VideoDecoderFactory {
  override fun createDecoder(info: VideoCodecInfo): VideoDecoder? =
    if (info.name.equals("H264", ignoreCase = true)) PassthroughH264Decoder(bridge, onFrame) else wrapped.createDecoder(info)

  override fun getSupportedCodecs(): Array<VideoCodecInfo> =
    wrapped.supportedCodecs.filter { it.name.equals("H264", ignoreCase = true) }.toTypedArray()
}
