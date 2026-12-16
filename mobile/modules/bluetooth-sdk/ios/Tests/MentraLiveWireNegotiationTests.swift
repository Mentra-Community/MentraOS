@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveWireNegotiationTests: XCTestCase {
    private let scheduler = FakeMentraLiveScheduler()
    private lazy var wire = MentraLiveWireNegotiation(scheduler: scheduler)
    private var unanswered: [String] = []

    /// Sends the handshake the way the manager does, retrying when allowed. Returns whether it went.
    @discardableResult
    private func maybeSend() -> Bool {
        guard wire.shouldSendHandshake(isNewVersion: true) else { return false }
        wire.handshakeSent { [unowned self] attempt, mayRetry in
            unanswered.append("\(attempt)/\(mayRetry)")
            if mayRetry { maybeSend() }
        }
        return true
    }

    func testHandshakesOnlyWithNewGlassesThatAdvertiseBinary() {
        XCTAssertFalse(wire.shouldSendHandshake(isNewVersion: true))
        wire.peerAdvertisedBinary(true)
        XCTAssertFalse(wire.shouldSendHandshake(isNewVersion: false))
        XCTAssertTrue(wire.shouldSendHandshake(isNewVersion: true))
        wire.peerAdvertisedBinary(false)
        XCTAssertFalse(wire.shouldSendHandshake(isNewVersion: true))
    }

    func testAnUnansweredHandshakeIsRetriedEveryFiveSecondsThreeTimesInAll() {
        wire.peerAdvertisedBinary(true)
        XCTAssertTrue(maybeSend())
        XCTAssertFalse(maybeSend(), "one handshake at a time")

        scheduler.advance(by: 4.9)
        XCTAssertEqual(unanswered, [])
        scheduler.advance(by: 0.1)
        XCTAssertEqual(unanswered, ["1/true"])
        scheduler.advance(by: 30)
        XCTAssertEqual(unanswered, ["1/true", "2/true", "3/false"])
        XCTAssertFalse(wire.binaryActive)
        // A later trigger (caps or version) may still try once more.
        XCTAssertTrue(wire.shouldSendHandshake(isNewVersion: true))
    }

    func testTheAnswerBringsV2UpAndStopsTheRetry() {
        wire.peerAdvertisedBinary(true)
        maybeSend()
        XCTAssertTrue(wire.answersCurrentHandshake())
        wire.activate()

        XCTAssertTrue(wire.binaryActive)
        XCTAssertTrue(wire.k900Le)
        XCTAssertFalse(wire.shouldSendHandshake(isNewVersion: true))
        scheduler.advance(by: 10)
        XCTAssertEqual(unanswered, [])
    }

    func testANewEpochForgetsTheNegotiationAndSilencesTheOldTimer() {
        wire.peerAdvertisedBinary(true)
        XCTAssertTrue(wire.peerAdvertisedK900Le())
        maybeSend()
        let before = wire.generation

        wire.reset()
        XCTAssertEqual(wire.generation, before + 1)
        XCTAssertFalse(wire.answersCurrentHandshake(), "an answer to the old epoch's handshake")
        XCTAssertFalse(wire.k900Le)
        XCTAssertFalse(wire.shouldSendHandshake(isNewVersion: true), "binary must be advertised again")
        scheduler.advance(by: 10)
        XCTAssertEqual(unanswered, [])

        wire.peerAdvertisedBinary(true)
        XCTAssertTrue(maybeSend(), "attempts count again per epoch")
    }

    func testAnswerOnlyCountsForAHandshakeSentThisEpoch() {
        XCTAssertFalse(wire.answersCurrentHandshake())
        wire.peerAdvertisedBinary(true)
        maybeSend()
        XCTAssertTrue(wire.answersCurrentHandshake())
    }

    func testK900EndiannessIsNewsOnceAndFollowsTheFrames() {
        XCTAssertTrue(wire.peerAdvertisedK900Le())
        XCTAssertFalse(wire.peerAdvertisedK900Le())
        wire.detectedK900Endianness(isLe: false)
        XCTAssertFalse(wire.k900Le)
        wire.detectedK900Endianness(isLe: true)
        XCTAssertTrue(wire.k900Le)
    }
}
