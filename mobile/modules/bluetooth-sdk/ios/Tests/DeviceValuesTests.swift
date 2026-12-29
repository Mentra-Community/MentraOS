@testable import MentraBluetoothSDK
import XCTest

/// The app hands a picked device to the SDK as values; the model it names picks the manager.
final class DeviceValuesTests: XCTestCase {
    func testMentraLive2KeepsItsModelForTheManager() throws {
        let device = try XCTUnwrap(Device(values: ["model": DeviceTypes.LIVE_2, "name": "MentraLive2_A334", "id": "x"]))
        XCTAssertEqual(device.model, .mentraLive)
        XCTAssertEqual(device.productName, DeviceTypes.LIVE_2)
    }

    func testMentraLiveKeepsItsModel() throws {
        let device = try XCTUnwrap(Device(values: ["model": DeviceTypes.LIVE, "name": "Mentra_Live_0770", "id": "y"]))
        XCTAssertEqual(device.productName, DeviceTypes.LIVE)
    }

    func testValuesWithoutModelOrNameAreNoDevice() {
        XCTAssertNil(Device(values: ["name": "MentraLive2_A334"]))
        XCTAssertNil(Device(values: ["model": DeviceTypes.LIVE_2]))
    }
}
