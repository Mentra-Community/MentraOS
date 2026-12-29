import Foundation
@testable import GlassesMediaCore
import XCTest

final class WhipTests: XCTestCase {
    private let offer = "v=0\r\na=candidate:1 1 udp 1 192.168.43.1 4000 typ host\r\n"

    func testBridgeAcceptsSoftApAndRequiresConcreteLocalAddress() throws {
        let config = try SourceConfig.fromBridge(["type": "softap", "bindAddress": "192.168.43.2"], legacyWhepUrl: "")
        XCTAssertEqual(config.kind, .softap)
        XCTAssertEqual(config.bindAddress, "192.168.43.2")
        XCTAssertThrowsError(try SourceConfig.fromBridge(["type": "softap"], legacyWhepUrl: "https://legacy/whep"))
        XCTAssertThrowsError(try SourceConfig.fromBridge(["type": "softap", "bindAddress": "0.0.0.0"], legacyWhepUrl: nil))
    }

    func testBridgePreservesLegacyWhepAndExplicitSource() throws {
        XCTAssertEqual(try SourceConfig.fromBridge(nil, legacyWhepUrl: "https://legacy/whep").url, "https://legacy/whep")
        XCTAssertEqual(try SourceConfig.fromBridge(["type": "whep"], legacyWhepUrl: "https://legacy/whep").url, "https://legacy/whep")
        XCTAssertEqual(try SourceConfig.fromBridge(["type": "whep", "url": "https://new/whep"], legacyWhepUrl: "https://legacy/whep").url, "https://new/whep")
    }

    func testBridgeRejectsUnsupportedOrMissingSource() {
        XCTAssertThrowsError(try SourceConfig.fromBridge(nil, legacyWhepUrl: " "))
        XCTAssertThrowsError(try SourceConfig.fromBridge(["type": "unknown"], legacyWhepUrl: "https://legacy/whep"))
    }

    func testSharedLanMatchesOnlyThePairedPeerEvenAcrossSubnetOctets() throws {
        let mixed = offer + "a=candidate:2 1 udp 1 192.168.44.3 4001 typ host\r\n"
        let local = try LocalMediaPolicy.localSdp(mixed, address: "192.168.43.2", answer: false, peer: "192.168.44.3")
        XCTAssertFalse(local.contains("192.168.43.1"))
        XCTAssertTrue(local.contains("192.168.44.3"))
        XCTAssertThrowsError(try LocalMediaPolicy.localSdp(offer, address: "192.168.43.2", answer: false, peer: "192.168.44.3"))
    }

    func testSdpUsesRealHotspotCandidatesOnly() throws {
        let candidates = offer + "a=candidate:2 1 udp 1 10.20.30.40 4001 typ host\r\na=candidate:3 1 udp 1 192.168.43.2 4002 typ host\r\na=candidate:4 1 udp 1 1.2.3.4 4003 typ srflx\r\n"
        let answer = try LocalMediaPolicy.localSdp(candidates, address: "192.168.43.2", answer: true)
        XCTAssertTrue(answer.contains("192.168.43.2"))
        XCTAssertFalse(answer.contains("192.168.43.1"))
        XCTAssertFalse(answer.contains("10.20.30.40"))
        XCTAssertFalse(answer.contains("srflx"))
        XCTAssertThrowsError(try LocalMediaPolicy.localSdp(offer, address: "192.168.43.2", answer: true))
        XCTAssertNoThrow(try LocalMediaPolicy.localSdp(offer, address: "192.168.43.2", answer: false))
        XCTAssertThrowsError(try LocalMediaPolicy.localSdp(offer, address: "8.8.8.8", answer: false))
    }

    func testSubnetNeverAcceptsMalformedOrUnrelatedAddresses() {
        XCTAssertTrue(LocalMediaPolicy.sameSubnet("192.168.43.1", "192.168.43.55"))
        for ip in ["192.168.44.1", "192.168.43.256", "192.168..43.1", "fe80::1", "host.local"] {
            XCTAssertFalse(LocalMediaPolicy.sameSubnet("192.168.43.1", ip))
        }
    }
}
