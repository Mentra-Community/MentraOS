import AVFoundation
import Foundation
import GlassesMedia

/// Observes the uplink's raw input: an optional 30 s WAV dump and a once-a-second level line.
/// Resampling and framing live in `PcmUplinkChain` and `UplinkPacer`, shared with the managed relay.
final class PcmBridge {
  /// Mean-abs below which the level line says SILENCE. Android's threshold, so the lines compare.
  private static let silenceMeanAbs = 50
  private let lock = NSLock()
  private var dump = Data()
  private var dumpRate = 0
  private var dumpChannels = 0
  private var dumped = false
  private let dumpWav: Bool
  private var lastRmsLog = Date.distantPast
  private var meanAbs = -1

  init(dumpWav: Bool) {
    self.dumpWav = dumpWav
  }

  /// Latest 16-bit mean-abs of the input, -1 before any. Read by the sender's 1 Hz log line.
  var lastMeanAbs: Int {
    lock.lock()
    defer { lock.unlock() }
    return meanAbs
  }

  func observe(pcm16Le: Data, sampleRate: Int, channels: Int) {
    lock.lock()
    defer { lock.unlock() }
    if dumpWav, !dumped {
      dump.append(pcm16Le)
      dumpRate = sampleRate
      dumpChannels = channels
      if dump.count >= 30 * sampleRate * channels * 2 {
        finishDumpLocked()
      }
    }
    meanAbs = AvSyncProbe.meanAbs16(pcm16Le)
    let now = Date()
    guard now.timeIntervalSince(lastRmsLog) >= 1 else { return }
    lastRmsLog = now
    let verdict = meanAbs < Self.silenceMeanAbs ? "SILENCE" : "voice"
    MediaLog.log("ACS-SPIKE P4 pcm rate=\(sampleRate) ch=\(channels) meanAbs=\(meanAbs) bytes=\(pcm16Le.count) \(verdict)")
  }

  func finishDump() {
    lock.lock()
    defer { lock.unlock() }
    finishDumpLocked()
  }

  private func finishDumpLocked() {
    guard dumpWav, !dumped else { return }
    dumped = true
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("acs-whep-p4.wav")
    try? Self.wav(pcm: dump, sampleRate: dumpRate, channels: dumpChannels).write(to: url)
    MediaLog.log("ACS-SPIKE P4 wrote \(url.path) bytes=\(dump.count) rate=\(dumpRate) ch=\(dumpChannels)")
    dump.removeAll()
  }

  static func pcm16Data(from buffer: AVAudioPCMBuffer) -> Data? {
    let frames = Int(buffer.frameLength)
    let channels = Int(buffer.format.channelCount)
    guard frames > 0, channels > 0 else { return nil }

    var output = [Int16](repeating: 0, count: frames * channels)
    if let sources = buffer.int16ChannelData {
      for frame in 0 ..< frames {
        for channel in 0 ..< channels {
          output[frame * channels + channel] = sources[channel][frame]
        }
      }
    } else if let sources = buffer.floatChannelData {
      for frame in 0 ..< frames {
        for channel in 0 ..< channels {
          let clipped = max(-1.0, min(1.0, sources[channel][frame]))
          output[frame * channels + channel] = Int16(clipped * Float(Int16.max))
        }
      }
    } else {
      return nil
    }
    return output.withUnsafeBufferPointer { Data(buffer: $0) }
  }

  static func wav(pcm: Data, sampleRate: Int, channels: Int) -> Data {
    var header = Data()
    func put(_ value: UInt32) {
      var le = value.littleEndian
      header.append(Data(bytes: &le, count: 4))
    }
    func put16(_ value: UInt16) {
      var le = value.littleEndian
      header.append(Data(bytes: &le, count: 2))
    }
    header.append(contentsOf: [UInt8]("RIFF".utf8))
    put(UInt32(36 + pcm.count))
    header.append(contentsOf: [UInt8]("WAVE".utf8))
    header.append(contentsOf: [UInt8]("fmt ".utf8))
    put(16)
    put16(1)
    put16(UInt16(channels))
    put(UInt32(sampleRate))
    put(UInt32(sampleRate * channels * 2))
    put16(UInt16(channels * 2))
    put16(16)
    header.append(contentsOf: [UInt8]("data".utf8))
    put(UInt32(pcm.count))
    return header + pcm
  }
}
