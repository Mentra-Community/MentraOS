@testable import MentraBluetoothSDK
import XCTest

final class HotspotReapplyPolicyTests: XCTestCase {
    func testAMissedRequestIsMadeAgainAfterEightSeconds() {
        let policy = HotspotReapplyPolicy()
        XCTAssertFalse(policy.shouldReapply(applies: 1, pollsSinceApply: 15))
        XCTAssertTrue(policy.shouldReapply(applies: 1, pollsSinceApply: 16))
        XCTAssertTrue(policy.shouldReapply(applies: 2, pollsSinceApply: 16))
    }

    func testRequestsStopAtTheLimit() {
        let policy = HotspotReapplyPolicy()
        XCTAssertFalse(policy.shouldReapply(applies: 3, pollsSinceApply: 16))
        XCTAssertFalse(policy.shouldReapply(applies: 3, pollsSinceApply: 1_000))
        XCTAssertFalse(HotspotReapplyPolicy(maxApplies: 1).shouldReapply(applies: 1, pollsSinceApply: 16))
    }
}

final class HotspotAssociationWatchTests: XCTestCase {
    func testPathUpdatesWakeOneCheckWithoutAdvancingRetryTime() {
        let watch = HotspotAssociationWatch(started: 100, budget: 30)
        let policy = HotspotReapplyPolicy()
        var checks = 0
        for _ in 0 ..< 50 {
            watch.wait(on: .main) { checks += 1 }
            watch.wake()
            watch.wake() // The same change reached both path monitors.
        }
        XCTAssertEqual(checks, 50)
        XCTAssertFalse(watch.shouldReapply(at: 107.99, matches: false, applies: 1, policy: policy))
        XCTAssertTrue(watch.shouldReapply(at: 108, matches: false, applies: 1, policy: policy))
        XCTAssertFalse(watch.shouldReapply(at: 109, matches: true, applies: 1, policy: policy))
        XCTAssertEqual(watch.remaining(at: 109), 21)
    }

    func testLaterApplyUsesOnlyRemainingTime() {
        let watch = HotspotAssociationWatch(started: 200, budget: 8)
        XCTAssertFalse(watch.shouldReapply(at: 208, matches: false, applies: 2, policy: HotspotReapplyPolicy()))
        XCTAssertEqual(watch.remaining(at: 209), 0)
    }

    func testFallbackPollSurvivesWithoutPathChangesAndStopsOnLeave() {
        let checked = expectation(description: "Poll when no path changed")
        let watch = HotspotAssociationWatch(started: 0, budget: 30)
        var abandoned: HotspotAssociationWatch? = HotspotAssociationWatch(started: 0, budget: 30)
        abandoned?.wait(on: .main) { XCTFail("Leave must cancel the pending check") }
        abandoned = nil
        watch.wait(on: .main) { checked.fulfill() }
        withExtendedLifetime(watch) { wait(for: [checked], timeout: 3) }
    }
}
