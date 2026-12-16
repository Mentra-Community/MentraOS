import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class MentraLiveIncidentPolicyTests: XCTestCase {
    func testBleFileBaseKeepsFifteenCompactLowercaseCharacters() {
        let cases: [(String, Character, String)] = [
            ("rep_01M4HBVT88D-XYZ", "B", "Brep_01m4hbvt88d"),
            ("rep-1", "L", "Lrep100000000000"),
            ("", "B", "B000000000000000"),
        ]
        for (id, prefix, expected) in cases {
            let base = MentraLiveIncidentPolicy.bleFileBase(incidentId: id, prefix: prefix)
            XCTAssertEqual(base, expected, id)
            XCTAssertEqual(base.count, 16, id)
        }
        XCTAssertTrue(MentraLiveIncidentPolicy.isRelayFileName(
            MentraLiveIncidentPolicy.bleFileBase(incidentId: "rep_01m4hbvt88d", prefix: "L")
        ))
    }

    func testNormalizedCoreBase() {
        let cases: [(String?, String?)] = [
            (nil, nil),
            ("  \n", nil),
            (" https://core.example.com// ", "https://core.example.com"),
            ("https://core.example.com/api", "https://core.example.com/api"),
            ("/", ""),
        ]
        for (input, expected) in cases {
            XCTAssertEqual(MentraLiveIncidentPolicy.normalizedCoreBase(input), expected, input ?? "nil")
        }
    }

    func testCoreTokenOwnerReadsIssuerAndSubject() {
        func token(_ claims: String) -> String {
            let payload = Data(claims.utf8).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            return "header.\(payload).signature"
        }
        XCTAssertEqual(
            MentraLiveIncidentPolicy.coreTokenOwner(token("{\"iss\":\"core\",\"sub\":\"user-1\"}")),
            "core|user-1"
        )
        XCTAssertEqual(MentraLiveIncidentPolicy.coreTokenOwner(token("{\"sub\":\"u\"}")), "|u")
        XCTAssertNil(MentraLiveIncidentPolicy.coreTokenOwner("not-a-token"))
        XCTAssertNil(MentraLiveIncidentPolicy.coreTokenOwner("a.!!!.c"))
    }

    func testPermanentRejections() {
        for status in [400, 404, 409, 410, 413, 422] {
            XCTAssertTrue(MentraLiveIncidentPolicy.isPermanentRejection(status), "\(status)")
        }
        for status in [nil, 200, 401, 403, 429, 500, 503] as [Int?] {
            XCTAssertFalse(MentraLiveIncidentPolicy.isPermanentRejection(status), "\(String(describing: status))")
        }
    }

    func testHeldBesFileNameReplacesUnsafeCharacters() {
        XCTAssertEqual(MentraLiveIncidentPolicy.heldBesFileName("rep_01.a-b"), "rep_01.a-b.json")
        XCTAssertEqual(MentraLiveIncidentPolicy.heldBesFileName("../x y"), ".._x_y.json")
    }

    func testArtifactURL() {
        XCTAssertEqual(
            MentraLiveIncidentPolicy.artifactURL(apiBaseUrl: "https://core.example.com", incidentId: "rep_1")?.absoluteString,
            "https://core.example.com/api/client/reports/rep_1/artifacts"
        )
        XCTAssertEqual(
            MentraLiveIncidentPolicy.artifactURL(apiBaseUrl: "https://core.example.com/base/", incidentId: "rep_1")?.absoluteString,
            "https://core.example.com/base/api/client/reports/rep_1/artifacts"
        )
        XCTAssertNil(MentraLiveIncidentPolicy.artifactURL(apiBaseUrl: "http://[::1", incidentId: "rep_1"))
    }
}
