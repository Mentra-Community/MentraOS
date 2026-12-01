@testable import MentraBluetoothSDK
import XCTest

final class OtaManifestTests: XCTestCase {
    private func manifest(_ full: [String: Any]? = nil, patches: [[String: String]] = []) throws -> OtaManifest {
        var json: [String: Any] = ["mtk_patches": patches, "versionCode": 38]
        if let full { json["mtk_full_ota"] = full }
        return try JSONDecoder().decode(OtaManifest.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private var full: [String: Any] {
        ["end_firmware": "MentraLive_20260908.10", "url": "https://cdn/full.zip",
         "sha256": String(repeating: "a", count: 64), "size": 640_341_205]
    }

    private func hasUpdate(_ manifest: OtaManifest, _ current: String) throws -> Bool {
        try OtaManifestChecker.hasUpdate(currentBuildNumber: "38", currentMtkVersion: current,
                                         currentBesVersion: "", manifest: manifest)
    }

    func testAnyOtherMtkIsAnUpdateInEitherDirection() throws {
        let value = try manifest(full)
        XCTAssertTrue(OtaManifestChecker.hasMtkPatches(value))
        for current in ["20260709", "MentraLive_20260908.9", "20260908.11", "MentraLive_20261001.1"] {
            XCTAssertTrue(try hasUpdate(value, current), current)
        }
        for current in ["", "unknown", "20260908.10", "MentraLive_20260908.10"] {
            XCTAssertFalse(try hasUpdate(value, current), current)
        }
    }

    func testTheTargetIsTheFullOtasOrTheOneEveryPatchEndsAt() throws {
        var numericTarget = full
        numericTarget["end_firmware"] = 20_260_908
        XCTAssertThrowsError(try manifest(numericTarget))
        let delta = try manifest(patches: [["start_firmware": "20260709", "end_firmware": "20260908.10"]])
        XCTAssertTrue(try hasUpdate(delta, "MentraLive_20260801"))
        XCTAssertFalse(try hasUpdate(delta, "20260908.10"))
        XCTAssertFalse(try hasUpdate(manifest(), "20260709"))
    }
}
