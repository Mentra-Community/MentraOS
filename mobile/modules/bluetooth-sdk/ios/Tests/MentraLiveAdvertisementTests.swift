import CoreBluetooth
import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class MentraLiveAdvertisementTests: XCTestCase {
    /// Manufacturer data with the secure trailer: company id, pairing flag, version 2, code 1234, `MP`.
    private func secure(pairingFlag: UInt8, capability: UInt8 = 0x01, generation: UInt8 = 5) -> [String: Any] {
        var data = Data(repeating: 0, count: 29)
        data[0] = 0x22
        data[1] = 0xB8
        data[2 + 5] = pairingFlag
        data[2 + 6] = 2
        data[2 + 7] = capability
        data[2 + 8] = 0x34
        data[2 + 9] = 0x12
        data[2 + 10] = 0x4D
        data[2 + 11] = 0x50
        data[2 + 12] = generation
        return [CBAdvertisementDataManufacturerDataKey: data]
    }

    private var legacy: [String: Any] {
        var data = Data(repeating: 0, count: 29)
        data[0] = 0x22
        data[1] = 0xB8
        return [CBAdvertisementDataManufacturerDataKey: data]
    }

    func testPairingFlags() {
        let cases: [(String, [String: Any], discoverable: Bool, flagged: Bool)] = [
            ("pairing window open", secure(pairingFlag: 1), true, true),
            ("pairing window closed", secure(pairingFlag: 0), false, true),
            ("legacy firmware", legacy, false, false),
            ("no manufacturer data", [:], false, false),
        ]
        for (label, advertisement, discoverable, flagged) in cases {
            XCTAssertEqual(MentraLiveAdvertisement.isPairingDiscoverable(advertisement), discoverable, label)
            XCTAssertEqual(MentraLiveAdvertisement.advertisesPairingFlag(advertisement), flagged, label)
            XCTAssertEqual(MentraLiveAdvertisement.pairing(advertisement) != nil, flagged, label)
        }
    }

    func testSecureTrailer() {
        let open = MentraLiveAdvertisement.secureTrailer(secure(pairingFlag: 1, capability: 0x01 | 0x04))
        XCTAssertTrue(open.pairingMode)
        XCTAssertEqual(open.pairingCode, "1234")
        XCTAssertTrue(open.secureCapable)
        XCTAssertEqual(open.pairingGeneration, 5)
        XCTAssertTrue(open.ownerChanged)

        let none = MentraLiveAdvertisement.secureTrailer(legacy)
        XCTAssertFalse(none.pairingMode)
        XCTAssertNil(none.pairingCode)
        XCTAssertFalse(none.secureCapable)
        XCTAssertNil(none.pairingGeneration)
        XCTAssertFalse(none.ownerChanged)
    }

    func testNamePrefersThePeripheralThenTheLocalName() {
        let local: [String: Any] = [CBAdvertisementDataLocalNameKey: "MentraLive2_03BE"]
        XCTAssertEqual(MentraLiveAdvertisement.name(peripheralName: "Mentra_Live_01", advertisementData: local), "Mentra_Live_01")
        XCTAssertEqual(MentraLiveAdvertisement.name(peripheralName: "", advertisementData: local), "MentraLive2_03BE")
        XCTAssertEqual(MentraLiveAdvertisement.name(peripheralName: nil, advertisementData: local), "MentraLive2_03BE")
        XCTAssertNil(MentraLiveAdvertisement.name(peripheralName: nil, advertisementData: [:]))
        XCTAssertNil(
            MentraLiveAdvertisement.name(peripheralName: "", advertisementData: [CBAdvertisementDataLocalNameKey: ""])
        )
    }
}
