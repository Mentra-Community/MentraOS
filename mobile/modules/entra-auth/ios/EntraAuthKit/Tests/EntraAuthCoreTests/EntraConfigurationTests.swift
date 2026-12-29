@testable import EntraAuthCore
import XCTest

final class EntraConfigurationTests: XCTestCase {
    func testAConfigurationNeedsBothItsParts() {
        XCTAssertNil(EntraConfiguration(["clientId": "client"]))
        XCTAssertNil(EntraConfiguration(["clientId": "", "authorityUrl": "https://login.example.test/t"]))
        XCTAssertEqual(
            EntraConfiguration(["clientId": "client", "authorityUrl": "https://login.example.test/t"]),
            EntraConfiguration(clientId: "client", authorityUrl: "https://login.example.test/t")
        )
    }
}
