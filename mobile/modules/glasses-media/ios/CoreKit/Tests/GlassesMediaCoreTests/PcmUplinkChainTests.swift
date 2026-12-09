@testable import GlassesMediaCore
import XCTest

/// Mirrors Android's `AudioUplinkChainTest.kt`.
final class PcmUplinkChainTests: XCTestCase {
    private func pcm(rate: Int, ms: Int, value: Int16 = 0x2020) -> Data {
        [Int16](repeating: value, count: rate * ms / 1000).withUnsafeBytes { Data($0) }
    }

    func testSixteenKilohertzLc3BecomesFortyEightKilohertzOfTheSameDuration() {
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer)
        for _ in 0 ..< 100 {
            chain.ingest(pcm(rate: 16000, ms: 10), sampleRate: 16000, channels: 1)
        }
        XCTAssertTrue((980 ... 1000).contains(pacer.depthMs), "\(pacer.depthMs)")
    }

    func testMutedIngestNeverEntersAnyStage() {
        var seen = 0
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 100, onIngest: { _, _, _ in seen += 1 })
        chain.mute()
        chain.ingest(pcm(rate: 16000, ms: 20), sampleRate: 16000, channels: 1)
        XCTAssertEqual(seen, 0)
        XCTAssertEqual(chain.delayedBytes, 0)
        XCTAssertEqual(pacer.depthMs, 0)
    }

    func testMuteClearsTheDelayLineResamplerAndPacer() {
        var now: Int64 = 0
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 100, clock: { now })
        chain.ingest(pcm(rate: 16000, ms: 20), sampleRate: 16000, channels: 1)
        now += 150_000_000
        chain.ingest(pcm(rate: 16000, ms: 20), sampleRate: 16000, channels: 1)
        XCTAssertGreaterThan(chain.delayedBytes, 0)
        XCTAssertGreaterThan(pacer.depthMs, 0)

        chain.mute()
        XCTAssertTrue(chain.isMuted)
        XCTAssertEqual(chain.delayedBytes, 0)
        XCTAssertEqual(pacer.depthMs, 0)
        XCTAssertEqual(pacer.currentState, .prerolling)
    }

    func testUnmuteAcceptsAudioAgain() {
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer)
        chain.mute()
        chain.unmute()
        XCTAssertFalse(chain.isMuted)
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        XCTAssertEqual(pacer.depthMs, 20)
    }

    func testResetDropsAudioButKeepsTheMuteState() {
        var now: Int64 = 0
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 50, clock: { now })
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        now += 60_000_000
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        chain.reset()
        XCTAssertFalse(chain.isMuted)
        XCTAssertEqual(chain.delayedBytes, 0)
        XCTAssertEqual(pacer.depthMs, 0)
    }

    /// A mute that lands between two ingests on another thread must leave nothing behind: every
    /// stage is cleared under the same lock the producer holds.
    func testMuteRacingIngestNeverLeavesAudioBehind() {
        for _ in 0 ..< 200 {
            let pacer = UplinkPacer()
            let chain = PcmUplinkChain(pacer: pacer)
            let started = DispatchSemaphore(value: 0)
            let done = DispatchSemaphore(value: 0)
            DispatchQueue.global().async {
                started.signal()
                for _ in 0 ..< 20 {
                    chain.ingest(self.pcm(rate: 16000, ms: 10), sampleRate: 16000, channels: 1)
                }
                done.signal()
            }
            started.wait()
            chain.mute()
            done.wait()
            XCTAssertEqual(pacer.depthMs, 0)
            XCTAssertEqual(chain.delayedBytes, 0)
        }
    }

    func testZeroDelayPassesStraightThrough() {
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 0)
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        XCTAssertEqual(chain.delayedBytes, 0)
        XCTAssertEqual(pacer.depthMs, 20)
    }

    func testDelayHoldsInputUntilItIsOldEnough() {
        var now: Int64 = 0
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 120, clock: { now })
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        now += 100_000_000
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        XCTAssertEqual(pacer.depthMs, 0)
        XCTAssertEqual(chain.delayedBytes, 2 * 48000 * 2 / 50)

        now += 20_000_000
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        XCTAssertEqual(pacer.depthMs, 20)
    }

    func testDelayIsClampedToHalfASecond() {
        var now: Int64 = 0
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 5000, clock: { now })
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        now += Int64(PcmUplinkChain.maxDelayMs) * 1_000_000
        chain.ingest(pcm(rate: 48000, ms: 20), sampleRate: 48000, channels: 1)
        XCTAssertEqual(pacer.depthMs, 20)
    }

    /// A clock that never advances must not turn the delay line into an unbounded buffer.
    func testAStoppedClockStillBoundsTheDelayLine() {
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 100, clock: { 0 })
        for _ in 0 ..< 500 {
            chain.ingest(pcm(rate: 48000, ms: 20, value: 1), sampleRate: 48000, channels: 2)
        }
        XCTAssertLessThanOrEqual(chain.delayedBytes, 100 * PcmUplinkChain.DelayLine.maxBytesPerMs)
    }

    func testOnIngestSeesRawInputBeforeTheDelay() {
        var seen: [(Int, Int, Int)] = []
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer, delayMs: 200, clock: { 0 }, onIngest: { pcm, rate, channels in
            seen.append((pcm.count, rate, channels))
        })
        chain.ingest(pcm(rate: 16000, ms: 10), sampleRate: 16000, channels: 1)
        XCTAssertEqual(seen.count, 1)
        XCTAssertEqual(seen[0].0, 320)
        XCTAssertEqual(seen[0].1, 16000)
        XCTAssertEqual(seen[0].2, 1)
        XCTAssertEqual(pacer.depthMs, 0)
    }

    func testFormatsItCannotDescribeAreIgnored() {
        let pacer = UplinkPacer()
        let chain = PcmUplinkChain(pacer: pacer)
        chain.ingest(pcm(rate: 16000, ms: 10), sampleRate: 0, channels: 1)
        chain.ingest(pcm(rate: 16000, ms: 10), sampleRate: 16000, channels: 0)
        chain.ingest(Data(), sampleRate: 16000, channels: 1)
        XCTAssertEqual(pacer.depthMs, 0)
    }
}
