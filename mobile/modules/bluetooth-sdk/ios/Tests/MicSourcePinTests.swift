@testable import MentraBluetoothSDK
import XCTest

/// Mirrors Android's `MicSourcePinTest.kt`.
final class MicSourcePinTests: XCTestCase {
    private let auto = MicMap.map["auto"]!

    func testNoPinLeavesTheRankingAlone() {
        XCTAssertEqual(MicSourcePin.selectionOrder(auto, pin: nil), auto)
    }

    /// The whole point of the pin: with the glasses microphone unavailable, an unpinned selection
    /// walks on to the phone. That fallback is right for captions and wrong for a call, so a pin
    /// has to remove the other sources rather than merely prefer the glasses.
    func testAPinRemovesTheFallbacksRatherThanReorderingThem() {
        let order = MicSourcePin.selectionOrder(auto, pin: MicTypes.GLASSES_CUSTOM)

        XCTAssertEqual(order, [MicTypes.GLASSES_CUSTOM])
        for fallback in [MicTypes.PHONE_INTERNAL, MicTypes.BLUETOOTH, MicTypes.BLUETOOTH_CLASSIC] {
            XCTAssertFalse(order.contains(fallback))
        }
    }

    func testAPinOutranksAPhoneFirstPreference() throws {
        // `preferred_mic = phone` is an STT preference. It must not decide who a Teams call hears.
        XCTAssertEqual(try MicSourcePin.selectionOrder(XCTUnwrap(MicMap.map["phone"]), pin: MicTypes.GLASSES_CUSTOM), [MicTypes.GLASSES_CUSTOM])
    }

    func testReleasingRestoresEveryOtherConsumersPreference() throws {
        let phoneFirst = try XCTUnwrap(MicMap.map["phone"])
        XCTAssertEqual(try MicSourcePin.selectionOrder(phoneFirst, pin: MicSourcePin.normalize(nil)), phoneFirst)
    }

    func testBlankAndNilBothMeanUnpinned() throws {
        XCTAssertNil(try MicSourcePin.normalize(nil))
        XCTAssertNil(try MicSourcePin.normalize(""))
        XCTAssertNil(try MicSourcePin.normalize("   "))
    }

    func testTheGlassesSourceIsAcceptedAndTrimmed() throws {
        XCTAssertEqual(try MicSourcePin.normalize(MicTypes.GLASSES_CUSTOM), MicTypes.GLASSES_CUSTOM)
        XCTAssertEqual(try MicSourcePin.normalize(" glasses "), MicTypes.GLASSES_CUSTOM)
    }

    /// Pinning any other source would strand selection on a microphone no consumer asked for, and
    /// failing loudly beats a call that silently pins the phone: the exact outcome the pin exists
    /// to prevent.
    func testEveryOtherSourceIsRejected() {
        for source in [MicTypes.PHONE_INTERNAL, MicTypes.BLUETOOTH, MicTypes.BLUETOOTH_CLASSIC, "auto"] {
            XCTAssertThrowsError(try MicSourcePin.normalize(source)) { error in
                XCTAssertTrue(error.localizedDescription.contains(source), "\(error.localizedDescription) names \(source)")
            }
        }
    }
}
