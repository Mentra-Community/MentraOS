@testable import MentraBluetoothSDK
import XCTest

final class MessageDeliveryFailedEventTests: XCTestCase {
    func testAFailedDeliveryNamesTheMessageTheReasonAndItsMIdWhenItHadOne() {
        let event = MessageDeliveryFailedEvent(values: ["commandType": "take_photo", "reason": "no_ack", "mId": 42])
        XCTAssertEqual(event.commandType, "take_photo")
        XCTAssertEqual(event.messageId, 42)
        XCTAssertEqual(event.values["mId"] as? Int64, 42)
        XCTAssertNil(MessageDeliveryFailedEvent(values: ["commandType": "request_version", "reason": "no_version_info"]).messageId)
    }
}
