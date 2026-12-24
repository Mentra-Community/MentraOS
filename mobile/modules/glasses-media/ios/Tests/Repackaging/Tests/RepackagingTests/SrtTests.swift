import AVFoundation
import HaishinKit
@testable import Repackaging
import SRTHaishinKit
import XCTest

/// The publisher against a real SRT listener, fed the H.264 and PCM a glasses stream delivers.
final class SrtTests: XCTestCase {
    func testSendsVideoAndAudioWithTheStreamIdAndPassphraseAsWritten() async throws {
        let streamId = "#!::r=live/a%2Fb?k=v,m=publish", passphrase = "pass^word|100%"
        let listener = SRTConnection()
        try await listener.setSocketOption(SRTSocketOption(name: .passphrase, value: passphrase))
        let accepted = Task { try await listener.connect(URL(string: "srt://:18890?mode=listener")) }
        try await Task.sleep(for: .milliseconds(300))

        let glasses = try GlassesFeed(to: "srt://127.0.0.1:18890?latency=200&streamid=\(streamId)&passphrase=\(passphrase)")
        try await accepted.value
        let received = Received()
        received.video.expectedFulfillmentCount = 60
        received.audio.expectedFulfillmentCount = 60
        let player = SRTStream(connection: listener)
        await player.addOutput(received)
        await player.play()
        await fulfillment(of: [glasses.connected, received.video, received.audio], timeout: 15)

        let id = try await listener.getSocketOption(.streamid)?.stringValue
        let latency = try await listener.getSocketOption(.rcvlatency)?.intValue
        XCTAssertEqual(id, streamId)
        XCTAssertEqual(latency, 200)
        await glasses.stop()
        await listener.close()
    }

    func testSendsVideoWithoutWaitingForAudio() async throws {
        let listener = SRTConnection()
        let accepted = Task { try await listener.connect(URL(string: "srt://:18892?mode=listener")) }
        try await Task.sleep(for: .milliseconds(300))
        let glasses = try GlassesFeed(to: "srt://127.0.0.1:18892?streamid=live", audio: false)
        try await accepted.value
        let received = Received()
        let player = SRTStream(connection: listener)
        await player.addOutput(received)
        await player.play()
        await fulfillment(of: [received.video], timeout: 10)
        let latency = try await listener.getSocketOption(.rcvlatency)?.intValue
        XCTAssertEqual(latency, 500, "the default when the URL sets none")
        await glasses.stop()
        await listener.close()
    }

    func testReportsFailedWhenTheServerGoesAway() async throws {
        let listener = SRTConnection()
        let accepted = Task { try await listener.connect(URL(string: "srt://:18891?mode=listener")) }
        try await Task.sleep(for: .milliseconds(300))
        let glasses = try GlassesFeed(to: "srt://127.0.0.1:18891?streamid=live")
        try await accepted.value
        await fulfillment(of: [glasses.connected], timeout: 5)
        await listener.close()
        await fulfillment(of: [glasses.failed], timeout: 10)
        await glasses.stop()
    }
}

/// Counts what the server decodes.
private final class Received: StreamOutput, @unchecked Sendable {
    let video = XCTestExpectation(description: "video"), audio = XCTestExpectation(description: "audio")
    init() {
        video.assertForOverFulfill = false
        audio.assertForOverFulfill = false
    }

    func stream(_: some StreamConvertible, didOutput _: AVAudioBuffer, when _: AVAudioTime) {
        audio.fulfill()
    }

    func stream(_: some StreamConvertible, didOutput _: CMSampleBuffer) {
        video.fulfill()
    }
}

/// Plays one second of H.264 in a loop, at 30 fps, with a tone, into a publisher.
private final class GlassesFeed: @unchecked Sendable {
    let connected = XCTestExpectation(description: "connected"), failed = XCTestExpectation(description: "failed")
    private let publisher: RepackagingPublisher
    private var feed: Task<Void, Never>?

    init(to endpoint: String, audio: Bool = true) throws {
        let connected = connected, failed = failed
        publisher = RepackagingPublisher(endpoint: endpoint, captureAudio: true) { state, _ in
            if state == "connected" { connected.fulfill() }
            if state == "failed" { failed.fulfill() }
        }
        let h264 = try Data(contentsOf: XCTUnwrap(Bundle.module.url(forResource: "glasses", withExtension: "h264")))
        var frames: [EncodedAccessUnit] = []
        var pending = Data()
        for nal in H264.units(h264) {
            pending += Data([0, 0, 0, 1]) + nal
            guard [1, 5].contains(H264.type(nal)) else { continue }
            frames.append(EncodedAccessUnit(annexB: pending, isKeyFrame: H264.type(nal) == 5, width: 160, height: 120))
            pending = Data()
        }
        let tone = (0 ..< 1600).map { Int16(8000 * sin(Double($0) * 2 * .pi * 440 / 48000)) }.withUnsafeBytes { Data($0) }
        feed = Task { [publisher, frames] in
            let start = ContinuousClock.now
            for n in 0... {
                guard !Task.isCancelled else { return }
                publisher.onEncodedFrame(frames[n % frames.count])
                if audio { publisher.onPcm(tone, rate: 48000, channels: 1) }
                try? await Task.sleep(until: start + .milliseconds(33 * (n + 1)))
            }
        }
    }

    func stop() async {
        feed?.cancel()
        await feed?.value
        await withCheckedContinuation { done in publisher.stop { done.resume() } }
    }
}
