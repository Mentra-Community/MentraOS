import CryptoKit
@testable import MentraBluetoothSDK
import XCTest

final class OtaIndexResolveTests: XCTestCase {
    private let live = #"{"releaseVersion":"3.6.0","apps":{"com.mentra.asg_client":{"versionCode":40}}}"#
    private let live2 = #"{"product":"mentra-live-2","sw5100_full_ota":{},"apps":{}}"#

    private func sha(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func index(_ sha256: String) -> String {
        #"{"mentra_live":{"url":"https://cdn/live.json","sha256":"\#(sha256)"},"#
            + #""mentra_live_2":{"url":"https://cdn/live2.json","sha256":"\#(sha(live2))"}}"#
    }

    private func resolve(_ files: [String: String]) async throws -> (url: String, manifest: OtaManifest)? {
        try await OtaManifestChecker.resolve("https://cdn/pin.json") { Data(files[$0]!.utf8) }
    }

    func testAnIndexResolvesToMentraLivesVerifiedManifest() async throws {
        let resolved = try await resolve(["https://cdn/pin.json": index(sha(live)), "https://cdn/live.json": live])
        XCTAssertEqual(resolved?.url, "https://cdn/live.json")
        XCTAssertEqual(resolved?.manifest.apps?[OtaManifestChecker.asgClientPackage]?.versionCode, 40)
    }

    func testAReleaseBeforeTheIndexWithItsLive2PointerIsMentraLivesManifest() async throws {
        let pointer = #""mentra_live_2":{"url":"https://cdn/live2.json","sha256":"\#(sha(live2))"}"#
        let combined = String(live.dropLast()) + "," + pointer + "}"
        let resolved = try await resolve(["https://cdn/pin.json": combined])
        XCTAssertEqual(resolved?.url, "https://cdn/pin.json")
        XCTAssertEqual(resolved?.manifest.apps?[OtaManifestChecker.asgClientPackage]?.versionCode, 40)
    }

    func testAnIndexNamingOnlyMentraLive2OffersNoUpdate() async throws {
        let only2 = #"{"releaseVersion":"pr-1-a","mentra_live_2":{"url":"https://cdn/live2.json","sha256":"\#(sha(live2))"}}"#
        let resolved = try await resolve(["https://cdn/pin.json": only2])
        XCTAssertNil(resolved)
    }

    func testAShaMismatchIsAnInvalidManifest() async throws {
        do {
            _ = try await resolve(["https://cdn/pin.json": index(String(repeating: "0", count: 64)), "https://cdn/live.json": live])
            XCTFail("expected invalid_ota_manifest")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "invalid_ota_manifest")
        }
    }

    func testAPlainManifestIsUsedAsItIsForItsModel() async throws {
        let plain = try await resolve(["https://cdn/pin.json": live])
        XCTAssertEqual(plain?.url, "https://cdn/pin.json")
        let other = try await resolve(["https://cdn/pin.json": live2])
        XCTAssertNil(other)
    }
}
