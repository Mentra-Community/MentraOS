@testable import MentraBluetoothSDK
import XCTest

final class GlassesWakeRuleTests: XCTestCase {
    func testServiceAppCommandsWakeTheGlassesPeriodicAndBesOnlyMessagesNeverDo() {
        XCTAssertTrue(GlassesWakeRule.wakes(["type": "request_version"]))
        XCTAssertTrue(GlassesWakeRule.wakes(["type": "take_photo", "requestId": "p1"]))
        XCTAssertFalse(GlassesWakeRule.wakes(["type": "ping"]))
        XCTAssertFalse(GlassesWakeRule.wakes(["type": "msg_ack", "mId": 7]))
        XCTAssertFalse(GlassesWakeRule.wakes(["type": "pair_select"]))
        XCTAssertFalse(GlassesWakeRule.wakes(["C": "cs_batv", "V": 1, "B": ""]))
    }
}
