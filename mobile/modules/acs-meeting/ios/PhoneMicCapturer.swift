import AVFoundation
import Foundation
import GlassesMedia
import MentraBluetoothSDK

/// Phone-mic uplink for ACS virtual outgoing. Taps the hardware input at whatever rate the
/// session runs (the uplink resamples), and never sets the session itself: its category, mode and
/// activation belong to the Bluetooth SDK's `AudioSessionOwner`, which the SDK's own phone mic
/// (Mentra AI's wake word) shares. The call asks for the phone's own mic, the same
/// `.playAndRecord` / `.default` that mic records in: A2DP allowed and no hands-free Bluetooth or
/// voice-chat mode, so the call's audio stays on the glasses' A2DP. Either mic stopping leaves the
/// other its input; when the call's stops and nothing else records, the owner deactivates the
/// session and gives the app's playback its category back.
final class PhoneMicCapturer {
  private let engine = AVAudioEngine()
  private var running = false
  var onPcm: ((Data, Int, Int) -> Void)?

  func setEnabled(_ enabled: Bool) {
    if enabled { start() } else { stop() }
  }

  private func start() {
    guard !running else { return }
    do {
      try AudioSessionOwner.shared.startRecording(.phoneInternal, for: .call)
      let input = engine.inputNode
      let hwFormat = input.inputFormat(forBus: 0)
      input.removeTap(onBus: 0)
      input.installTap(onBus: 0, bufferSize: 960, format: hwFormat) { [weak self] buffer, _ in
        guard let self, let data = Self.pcm16(from: buffer) else { return }
        self.onPcm?(data, Int(buffer.format.sampleRate), Int(buffer.format.channelCount))
      }
      try engine.start()
      running = true
      MediaLog.log("ACS-SPIKE PhoneMicCapturer started")
    } catch {
      MediaLog.log("ACS-SPIKE PhoneMicCapturer start failed: \(error)")
      stop()
    }
  }

  private func stop() {
    engine.inputNode.removeTap(onBus: 0)
    if engine.isRunning { engine.stop() }
    AudioSessionOwner.shared.stopRecording(for: .call)
    running = false
    MediaLog.log("ACS-SPIKE PhoneMicCapturer stopped")
  }

  private static func pcm16(from buffer: AVAudioPCMBuffer) -> Data? {
    let frames = Int(buffer.frameLength)
    guard frames > 0 else { return nil }
    let channels = Int(buffer.format.channelCount)
    if let int16 = buffer.int16ChannelData {
      return Data(bytes: int16[0], count: frames * channels * 2)
    }
    guard let floats = buffer.floatChannelData else { return nil }
    var out = [Int16](repeating: 0, count: frames * channels)
    for ch in 0..<channels {
      let src = floats[ch]
      for i in 0..<frames {
        let clipped = max(-1.0, min(1.0, src[i]))
        out[i * channels + ch] = Int16(clipped * Float(Int16.max))
      }
    }
    return out.withUnsafeBytes { Data($0) }
  }
}
