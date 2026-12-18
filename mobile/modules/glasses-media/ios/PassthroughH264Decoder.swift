import Foundation
import WebRTC

/// One H.264 access unit as the glasses sent it: Annex B, never decoded on the phone.
struct EncodedAccessUnit {
    let annexB: Data
    let isKeyFrame: Bool
    let width: Int32
    let height: Int32
}

/// A decoder that does not decode: it hands each H.264 access unit to [onFrame] as it came off
/// the wire, for a publisher that repackages it (RTMP, SRT). The same rules as Android's
/// `PassthroughH264Decoder` keep the forwarded stream decodable downstream: a delta frame after
/// a loss, or before the first key frame, is refused, which makes libwebrtc ask the glasses
/// for a key frame.
final class PassthroughH264Decoder: NSObject, RTCVideoDecoder {
    private let onFrame: (EncodedAccessUnit) -> Void
    private var waitingForKeyFrame = true

    init(onFrame: @escaping (EncodedAccessUnit) -> Void) {
        self.onFrame = onFrame
    }

    func setCallback(_: @escaping RTCVideoDecoderCallback) {}

    func startDecode(withNumberOfCores _: Int32) -> Int {
        0
    }

    func release() -> Int {
        0
    }

    func decode(_ image: RTCEncodedImage, missingFrames: Bool, codecSpecificInfo _: RTCCodecSpecificInfo?,
                renderTimeMs _: Int64) -> Int
    {
        let key = image.frameType == .videoFrameKey
        if !key, missingFrames || waitingForKeyFrame {
            waitingForKeyFrame = true
            return -1 // WEBRTC_VIDEO_CODEC_ERROR: libwebrtc asks the sender for a key frame.
        }
        if key { waitingForKeyFrame = false }
        onFrame(EncodedAccessUnit(annexB: image.buffer, isKeyFrame: key,
                                  width: image.encodedWidth, height: image.encodedHeight))
        return 0
    }

    func implementationName() -> String {
        "MentraH264Passthrough"
    }
}

/// H.264 through [PassthroughH264Decoder]; anything else, which a glasses stream does not contain,
/// through the default factory, whose supported list the receiver keeps offering in its SDP.
final class PassthroughDecoderFactory: NSObject, RTCVideoDecoderFactory {
    private let wrapped = RTCDefaultVideoDecoderFactory()
    private let onFrame: (EncodedAccessUnit) -> Void

    init(onFrame: @escaping (EncodedAccessUnit) -> Void) {
        self.onFrame = onFrame
    }

    func createDecoder(_ info: RTCVideoCodecInfo) -> RTCVideoDecoder? {
        info.name.caseInsensitiveCompare("H264") == .orderedSame
            ? PassthroughH264Decoder(onFrame: onFrame) : wrapped.createDecoder(info)
    }

    func supportedCodecs() -> [RTCVideoCodecInfo] {
        wrapped.supportedCodecs()
    }
}
