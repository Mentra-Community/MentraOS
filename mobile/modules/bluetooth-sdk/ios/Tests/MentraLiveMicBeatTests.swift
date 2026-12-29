@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveMicBeatTests: XCTestCase {
    private let scheduler = FakeMentraLiveScheduler()
    private lazy var micBeat = MentraLiveMicBeat(scheduler: scheduler)

    func testBeatsEveryThirtyMinutesUntilStopped() {
        var beats: [TimeInterval] = []
        micBeat.start { [unowned self] in beats.append(scheduler.now) }

        scheduler.advance(by: 3 * 1800 + 1)
        XCTAssertEqual(beats, [1800, 3600, 5400])
        micBeat.stop()
        scheduler.advance(by: 3600)
        XCTAssertEqual(beats.count, 3)
        XCTAssertEqual(scheduler.pendingCount, 0)
    }

    func testRestartingReplacesTheRunningMicBeat() {
        var beats: [String] = []
        micBeat.start { beats.append("old") }
        scheduler.advance(by: 1000)
        micBeat.start { beats.append("new") }

        scheduler.advance(by: 1799)
        XCTAssertEqual(beats, [])
        scheduler.advance(by: 1)
        XCTAssertEqual(beats, ["new"])
    }
}
