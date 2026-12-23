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

    @MainActor func testLanOnlyRequiresExplicitLabLaunchOnMac() {
        let enabled = ["MENTRA_LAB_LAN_ONLY": "1"]
        XCTAssertTrue(AppleGlassesWifiPlatform.isLanOnlyLab(isIOSAppOnMac: true, environment: enabled))
        XCTAssertFalse(AppleGlassesWifiPlatform.isLanOnlyLab(isIOSAppOnMac: false, environment: enabled))
        XCTAssertFalse(AppleGlassesWifiPlatform.isLanOnlyLab(isIOSAppOnMac: true, environment: [:]))
        XCTAssertFalse(AppleGlassesWifiPlatform.isLanOnlyLab(isIOSAppOnMac: true, environment: ["MENTRA_LAB_LAN_ONLY": "0"]))
    }

    @MainActor func testOnlyInitialAdvertisedHealthCheckUploadsOnPinnedConnection() async throws {
        let endpoint = try XCTUnwrap(GlassesLanEndpoint(status, id: "active"))
        for (measure, header) in [(false, "1048576"), (true, nil), (true, "2097152"), (true, "1048576")] {
            var methods: [String] = []
            let health = await GlassesWifiNetwork.checkLan(endpoint, mode: measure ? .selection : .renewal) { request in
                methods.append(request.httpMethod ?? "")
                XCTAssertEqual(request.url?.absoluteString, "https://192.168.7.24:8090/api/health")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + String(repeating: "a", count: 64))
                if request.httpMethod == "POST" {
                    XCTAssertEqual(request.httpBody, Data(count: 1_048_576))
                    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Length"), "1048576")
                    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")
                }
                let fields = header.map { ["X-Lan-Probe-Bytes": $0] }
                return (Data(#"{"upload_us":300000}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200,
                                                                          httpVersion: nil, headerFields: fields)!)
            }
            let measured = measure && header == "1048576"
            XCTAssertEqual(methods, measured ? ["GET", "POST"] : ["GET"])
            XCTAssertTrue(health.accepts(.selection))
        }
    }

    @MainActor func testConfirmsOnlySlowMeasurementsAndNeverRetriesForcedLab() async throws {
        let endpoint = try XCTUnwrap(GlassesLanEndpoint(status, id: "active"))
        typealias Mode = GlassesWifiNetwork.LanProbe
        // Adjacent microseconds around 20 Mbps for 917,504 timed bytes.
        for (mode, timings, accepted) in [
            (Mode.selection, ["367001"], true),
            (.selection, ["367002", "367001"], true),
            (.selection, ["367002", "500000"], false),
            (.selection, ["367002", "timeout"], false),
            (.selection, ["timeout"], false),
            (.selection, ["0"], false), (.selection, ["-1"], false), (.selection, ["true"], false),
            (.lab, ["500000"], true), (.lab, ["timeout"], true),
        ] {
            var replies = timings[...]
            var methods: [String] = []
            let result = await GlassesWifiNetwork.checkLan(endpoint, mode: mode) { request in
                methods.append(request.httpMethod ?? "")
                let duration = request.httpMethod == "POST" ? replies.popFirst() ?? "" : ""
                if request.httpMethod == "POST", duration == "timeout" { throw URLError(.timedOut) }
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                               headerFields: ["X-Lan-Probe-Bytes": "1048576"])!
                return (Data("{\"upload_us\":\(duration)}".utf8), response)
            }
            XCTAssertEqual(methods, ["GET"] + Array(repeating: "POST", count: timings.count))
            XCTAssertEqual(result.accepts(mode), accepted)
        }
        let unreachable = await GlassesWifiNetwork.checkLan(endpoint, mode: .lab) { _ in throw URLError(.timedOut) }
        XCTAssertFalse(unreachable.accepts(.lab))
    }
}
