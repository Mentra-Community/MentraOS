@testable import MentraBluetoothSDK
import XCTest

final class PhotoRequestRoutingTests: XCTestCase {
    private let everyField: [String: Any] = [
        "requestId": "photo-1",
        "size": "high",
        "mode": "text",
        "transferMethod": "direct",
        "webhookUrl": "https://example.com/upload",
        "authToken": "token",
        "compress": "medium",
        "save": true,
        "sound": false,
        "exposureTimeNs": 8_000_000.0,
        "iso": 400,
        "aeExposureDivisor": 4,
        "isoCap": 800,
        "noiseReduction": true,
        "edgeEnhancement": false,
        "mfnr": true,
        "zsl": false,
        "ispDigitalGain": 2,
        "ispAnalogGain": "4x",
        "preview": true,
    ]

    private func assertSameCapture(_ routed: PhotoRequest, _ request: PhotoRequest, line: UInt = #line) {
        XCTAssertEqual(routed.size, request.size, line: line)
        XCTAssertEqual(routed.mode, request.mode, line: line)
        XCTAssertEqual(routed.transferMethod, request.transferMethod, line: line)
        XCTAssertEqual(routed.webhookUrl, request.webhookUrl, line: line)
        XCTAssertEqual(routed.authToken, request.authToken, line: line)
        XCTAssertEqual(routed.compress, request.compress, line: line)
        XCTAssertEqual(routed.save, request.save, line: line)
        XCTAssertEqual(routed.sound, request.sound, line: line)
        XCTAssertEqual(routed.aeExposureDivisor, request.aeExposureDivisor, line: line)
        XCTAssertEqual(routed.isoCap, request.isoCap, line: line)
        XCTAssertEqual(routed.noiseReduction, request.noiseReduction, line: line)
        XCTAssertEqual(routed.edgeEnhancement, request.edgeEnhancement, line: line)
        XCTAssertEqual(routed.mfnr, request.mfnr, line: line)
        XCTAssertEqual(routed.zsl, request.zsl, line: line)
        XCTAssertEqual(routed.ispDigitalGain, request.ispDigitalGain, line: line)
        XCTAssertEqual(routed.ispAnalogGain, request.ispAnalogGain, line: line)
        XCTAssertEqual(routed.preview, request.preview, line: line)
    }

    func testCopiesKeepEveryField() throws {
        let request = try PhotoRequest.from(params: everyField)
        XCTAssertEqual(request.aeExposureDivisor, 4)
        XCTAssertTrue(request.preview)
        XCTAssertFalse(request.withPreview(false).preview)
        XCTAssertFalse(try PhotoRequest.from(params: [:]).preview)

        let routed = request.possibleOnMentraLive()
        XCTAssertEqual(routed.requestId, "photo-1")
        XCTAssertEqual(routed.exposureTimeNs, 8_000_000.0)
        XCTAssertEqual(routed.iso, 400)
        assertSameCapture(routed, request)

        let renamed = request.withRequestId("photo-2")
        XCTAssertEqual(renamed.requestId, "photo-2")
        XCTAssertEqual(renamed.exposureTimeNs, request.exposureTimeNs)
        XCTAssertEqual(renamed.iso, request.iso)
        assertSameCapture(renamed, request)
    }

    func testSizeDefaultsToAutoAndKeepsANamedSize() throws {
        XCTAssertEqual(PhotoRequest(sound: true).size, .auto)
        XCTAssertEqual(try PhotoRequest.from(params: [:]).size, .auto)
        XCTAssertEqual(try PhotoRequest.from(params: ["size": "auto"]).size, .auto)
        XCTAssertEqual(try PhotoRequest.from(params: ["size": "high"]).size, .high)
    }

    func testAGivenValueIsKeptForTheGlassesToAnswerAndMentraLiveDropsWhatMeansNothing() throws {
        let given = try PhotoRequest.from(params: ["exposureTimeNs": 0, "iso": -1, "aeExposureDivisor": 0, "isoCap": 0])
        XCTAssertEqual(given.exposureTimeNs, 0)
        XCTAssertEqual(given.iso, -1)
        XCTAssertEqual(given.aeExposureDivisor, 0)
        XCTAssertEqual(given.isoCap, 0)

        let dropped = given.possibleOnMentraLive()
        XCTAssertNil(dropped.exposureTimeNs)
        XCTAssertNil(dropped.iso)
        XCTAssertNil(dropped.aeExposureDivisor)
        XCTAssertNil(dropped.isoCap)

        let auto = PhotoRequest(size: .medium, sound: true, exposureTimeNs: nil, iso: 400).possibleOnMentraLive()
        XCTAssertNil(auto.iso)
    }
}
