import AVFoundation
import CoreMedia
import Foundation
import HaishinKit
import RTMPHaishinKit

// Its C library, libsrt, is on this pod's search path only: pods that import GlassesMedia must not look for it.
@_implementationOnly import SRTHaishinKit

/// Sends the glasses' stream on as RTMP(S) or SRT without touching its video: each H.264 access unit
/// goes into FLV or MPEG-TS as the glasses encoded it. Only the audio is encoded, PCM to AAC, because
/// RTMP and SRT ingest do not take the glasses' Opus.
///
/// The connection opens on the first key frame, whose SPS and PPS describe the video.
final class RepackagingPublisher {
    private let endpoint: String
    private let captureAudio: Bool
    private let onState: (String, String) -> Void
    /// Every HaishinKit call, in order: they are actor calls, and frames must not overtake each other.
    private var chain: Task<Void, Never>?
    private var output: IngestOutput?
    /// Waits for the connection to drop after it opened, so a lost ingest rebuilds the relay as a failed start does.
    private var watch: Task<Void, Never>?
    private var format: CMVideoFormatDescription?
    private var connecting = false
    private var closed = false
    private let clock = CMClockGetHostTimeClock()

    init(endpoint: String, captureAudio: Bool, onState: @escaping (String, String) -> Void) {
        self.endpoint = endpoint
        self.captureAudio = captureAudio
        self.onState = onState
    }

    /// Serial use only: the relay's queue calls it.
    func onEncodedFrame(_ unit: EncodedAccessUnit) {
        guard !closed else { return }
        let nals = H264.units(unit.annexB)
        if unit.isKeyFrame, let sps = nals.first(where: { H264.type($0) == 7 }), let pps = nals.first(where: { H264.type($0) == 8 }) {
            format = H264.format(sps: sps, pps: pps) ?? format
        }
        guard let format else { return }
        if !connecting {
            connecting = true
            enqueue { [self] in await self.connect() }
        }
        let now = CMClockGetTime(clock)
        guard let sample = H264.sample(nals.filter { ![7, 8, 9].contains(H264.type($0)) }, format: format,
                                       key: unit.isKeyFrame, time: now)
        else { return }
        enqueue { [self] in await self.output?.append(sample) }
    }

    func onPcm(_ data: Data, rate: Int, channels: Int) {
        guard !closed, captureAudio, connecting, channels == 1,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(rate), channels: 1, interleaved: true),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(data.count / 2))
        else { return }
        buffer.frameLength = buffer.frameCapacity
        data.withUnsafeBytes { raw in
            buffer.int16ChannelData![0].update(from: raw.bindMemory(to: Int16.self).baseAddress!, count: Int(buffer.frameLength))
        }
        let when = AVAudioTime(hostTime: mach_absolute_time())
        enqueue { [self] in await self.output?.append(buffer, when: when) }
    }

    func stop(completion: @escaping () -> Void) {
        closed = true
        watch?.cancel()
        enqueue { [self] in
            await self.output?.close()
            self.output = nil
        }
        let last = chain
        Task {
            await last?.value
            completion()
        }
    }

    private func enqueue(_ work: @escaping @Sendable () async -> Void) {
        let previous = chain
        chain = Task {
            await previous?.value
            await work()
        }
    }

    private func connect() async {
        do {
            let opened: IngestOutput = endpoint.hasPrefix("srt://")
                ? try await SrtOutput.open(endpoint, captureAudio: captureAudio)
                : try await RtmpOutput.open(endpoint)
            output = opened
            onState("connected", "")
            watch = Task { [onState] in
                await opened.dropped()
                if !Task.isCancelled { onState("failed", "Ingest disconnected") }
            }
        } catch let SRTConnection.Error.failedToConnect(reason) {
            onState("failed", "Ingest connection failed: \(reason)")
        } catch {
            onState("failed", "Ingest connection failed: \(error.localizedDescription)")
        }
    }
}

/// An open connection to the destination.
private protocol IngestOutput: Sendable {
    /// Returns once the connection is down.
    func dropped() async
    func append(_ sample: CMSampleBuffer) async
    func append(_ buffer: AVAudioPCMBuffer, when: AVAudioTime) async
    func close() async
}

private struct RtmpOutput: IngestOutput {
    let connection: RTMPConnection
    let stream: RTMPStream

    /// rtmp(s)://host/app/streamKey: the connection takes the app, the stream the key.
    static func open(_ endpoint: String) async throws -> RtmpOutput {
        guard let url = URL(string: endpoint) else { throw URLError(.badURL) }
        let key = url.lastPathComponent
        let app = url.deletingLastPathComponent().absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let connection = RTMPConnection()
        let stream = RTMPStream(connection: connection)
        _ = try await connection.connect(app)
        _ = try await stream.publish(key)
        return RtmpOutput(connection: connection, stream: stream)
    }

    /// HaishinKit clears `connected` when the socket closes.
    func dropped() async {
        for await up in await connection.$connected.values where !up {
            return
        }
    }

    func append(_ sample: CMSampleBuffer) async {
        await stream.append(sample)
    }

    func append(_ buffer: AVAudioPCMBuffer, when: AVAudioTime) async {
        await stream.append(buffer, when: when)
    }

    func close() async {
        _ = try? await stream.close()
        try? await connection.close()
    }
}

private struct SrtOutput: IngestOutput {
    /// How long the server holds the video, in milliseconds, so that a lost packet can be sent again in
    /// time. The library's 120 is too short for a server 100 ms away. `latency=` in the URL overrides it.
    private static let latency = "500"

    let connection: SRTConnection
    let stream: SRTStream

    /// srt://host:port?streamid=…&passphrase=…&latency=…: the stream ID and the passphrase go to the
    /// server exactly as written, as on Android, so they never pass through URL, which escapes some
    /// characters. HaishinKit reads the other options from the URL.
    static func open(_ endpoint: String, captureAudio: Bool) async throws -> SrtOutput {
        let connection = SRTConnection()
        try await connection.setSocketOption(SRTSocketOption(name: .latency, value: latency))
        let parts = endpoint.split(separator: "?", maxSplits: 1)
        var options: [Substring] = []
        for option in parts.dropFirst().first?.split(separator: "&") ?? [] {
            let pair = option.split(separator: "=", maxSplits: 1)
            switch (pair.first, pair.last) {
            case let ("streamid", value?):
                try await connection.setSocketOption(SRTSocketOption(name: .streamid, value: String(value)))
            case let ("passphrase", value?):
                try await connection.setSocketOption(SRTSocketOption(name: .passphrase, value: String(value)))
            default:
                options.append(option)
            }
        }
        // HaishinKit crashes on a bare "?".
        let query = options.isEmpty ? "" : "?" + options.joined(separator: "&")
        try await connection.connect(URL(string: parts[0] + query))
        let stream = SRTStream(connection: connection)
        // The track list goes out with the first key frame, and some servers read only that one, so it
        // must already have the audio: HaishinKit learns a track from its first buffer. This one is empty.
        await stream.setExpectedMedias(captureAudio ? [.video, .audio] : [.video])
        if captureAudio {
            var aac = AudioStreamBasicDescription(
                mSampleRate: 48000, mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: 0, mBytesPerPacket: 0,
                mFramesPerPacket: 1024, mBytesPerFrame: 0, mChannelsPerFrame: 1, mBitsPerChannel: 0, mReserved: 0
            )
            if let format = AVAudioFormat(streamDescription: &aac) {
                await stream.append(AVAudioCompressedBuffer(format: format, packetCapacity: 1, maximumPacketSize: 1),
                                    when: AVAudioTime(hostTime: mach_absolute_time()))
            }
        }
        await stream.publish()
        return SrtOutput(connection: connection, stream: stream)
    }

    /// HaishinKit clears `connected` on the first send after the socket breaks.
    func dropped() async {
        for await up in await connection.$connected.values where !up {
            return
        }
    }

    func append(_ sample: CMSampleBuffer) async {
        await stream.append(sample)
    }

    func append(_ buffer: AVAudioPCMBuffer, when: AVAudioTime) async {
        await stream.append(buffer, when: when)
    }

    func close() async {
        await stream.close()
        await connection.close()
    }
}

/// Annex B to the length-prefixed samples Core Media carries, without decoding anything.
enum H264 {
    static func type(_ nal: Data) -> UInt8 {
        nal.first.map { $0 & 0x1F } ?? 0
    }

    /// The NAL units of an Annex B buffer, start codes removed.
    static func units(_ annexB: Data) -> [Data] {
        let b = [UInt8](annexB)
        var starts: [(code: Int, payload: Int)] = []
        var i = 0
        while i + 3 <= b.count {
            if b[i] == 0, b[i + 1] == 0 {
                if b[i + 2] == 1 { starts.append((i, i + 3)); i += 3; continue }
                if i + 4 <= b.count, b[i + 2] == 0, b[i + 3] == 1 { starts.append((i, i + 4)); i += 4; continue }
            }
            i += 1
        }
        return starts.enumerated().compactMap { n, start in
            let end = n + 1 < starts.count ? starts[n + 1].code : b.count
            return end > start.payload ? Data(b[start.payload ..< end]) : nil
        }
    }

    static func format(sps: Data, pps: Data) -> CMVideoFormatDescription? {
        var format: CMVideoFormatDescription?
        let status = sps.withUnsafeBytes { s in
            pps.withUnsafeBytes { p in
                let pointers = [s.bindMemory(to: UInt8.self).baseAddress!, p.bindMemory(to: UInt8.self).baseAddress!]
                let sizes = [sps.count, pps.count]
                return CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    allocator: kCFAllocatorDefault, parameterSetCount: 2, parameterSetPointers: pointers,
                    parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &format
                )
            }
        }
        return status == noErr ? format : nil
    }

    static func sample(_ nals: [Data], format: CMVideoFormatDescription, key: Bool, time: CMTime) -> CMSampleBuffer? {
        guard !nals.isEmpty else { return nil }
        var avcc = Data()
        for nal in nals {
            var length = UInt32(nal.count).bigEndian
            avcc.append(Data(bytes: &length, count: 4))
            avcc.append(nal)
        }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: avcc.count,
                                                 blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0,
                                                 dataLength: avcc.count, flags: 0, blockBufferOut: &block) == noErr,
            let block,
            avcc.withUnsafeBytes({ CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0,
                                                                 dataLength: avcc.count) }) == noErr
        else { return nil }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: time, decodeTimeStamp: time)
        var size = avcc.count
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format,
                                        sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
                                        sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr,
            let sample
        else { return nil }
        if !key, let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
           CFArrayGetCount(attachments) > 0
        {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(dict, Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque(),
                                 Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        return sample
    }
}
