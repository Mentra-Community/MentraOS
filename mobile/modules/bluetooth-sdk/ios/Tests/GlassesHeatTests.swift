@testable import MentraBluetoothSDK
import XCTest

final class GlassesHeatTests: XCTestCase {
    func testConnectedGlassesReportTheHeatStateAndAnUnknownOneReadsAsOk() {
        let hot = GlassesRuntimeState(status: GlassesStatus(values: ["connected": true, "heat": "hot"]))
        let unknown = GlassesRuntimeState(status: GlassesStatus(values: ["connected": true, "heat": "warm"]))

        XCTAssertEqual(hot.heat, .hot)
        XCTAssertEqual(unknown.heat, .ok)
        XCTAssertEqual(GlassesRuntimeState(status: GlassesStatus(values: [:])).heat, .ok)
    }
}
