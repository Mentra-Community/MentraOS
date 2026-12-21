import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class GlassesLanTests: XCTestCase {
    private let status: [String: Any] = [
        "request_id": "active", "state": "ready", "address": "192.168.7.24", "port": 8090,
        "token": String(repeating: "a", count: 64),
        "certificate_sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    ]

    @MainActor func testCapabilityWaitsForVersionAndResetsBetweenLinks() async throws {
        let capability = GlassesLanCapability()
        let first = Task { try await capability.supported() }
        await Task.yield()
        capability.report(true)
        let initial = try await first.value
        XCTAssertTrue(initial)
        capability.reset()
        let unknown = try await capability.supported(timeoutNs: 1)
        XCTAssertFalse(unknown)
        capability.report(true)
        let late = try await capability.supported()
        XCTAssertTrue(late)
        capability.reset()
        capability.report(false)
        let unsupported = try await capability.supported()
        XCTAssertFalse(unsupported)
    }

    func testRejectsStaleRepliesAndUnsafePeers() {
        XCTAssertNil(GlassesLanEndpoint(status, id: "other"))
        for (field, value) in [("address", "1.1.1.1"), ("address", "10.1.2.03"), ("address", "localhost"),
                               ("token", "invalid"), ("certificate_sha256", ""), ("state", "error"), ("port", "8089")] {
            var reply = status
            reply[field] = value
            XCTAssertNil(GlassesLanEndpoint(reply, id: "active"))
        }
    }

    func testPinsCertificateAndSecuresBothTransports() throws {
        let endpoint = try XCTUnwrap(GlassesLanEndpoint(status, id: "active"))
        XCTAssertTrue(endpoint.matches(Data("abc".utf8)))
        XCTAssertFalse(endpoint.matches(Data("other".utf8)))
        for (scheme, secure) in [("http", "https"), ("ws", "wss")] {
            var request = URLRequest(url: try XCTUnwrap(URL(string: "\(scheme)://\(endpoint.gateway):8089/api/a%20b?x=%2F")))
            XCTAssertTrue(endpoint.authorize(&request))
            XCTAssertEqual(request.url?.absoluteString, "\(secure)://192.168.7.24:8090/api/a%20b?x=%2F")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + String(repeating: "a", count: 64))
        }
    }

    func testNeverAddsCredentialsForAnotherTarget() throws {
        let endpoint = try XCTUnwrap(GlassesLanEndpoint(status, id: "active"))
        for target in ["mentra-old.invalid:8089", "192.168.7.24:8089", "host.example:8089",
                       "\(endpoint.gateway):8090", "user@\(endpoint.gateway):8089"] {
            var request = URLRequest(url: try XCTUnwrap(URL(string: "http://\(target)/api/health")))
            XCTAssertFalse(endpoint.authorize(&request))
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        }
        var expired = URLRequest(url: try XCTUnwrap(URL(string: "http://\(endpoint.gateway):8089/")))
        XCTAssertFalse(GlassesSessionDelegate(endpoint: nil).authorize(&expired))
    }
}
