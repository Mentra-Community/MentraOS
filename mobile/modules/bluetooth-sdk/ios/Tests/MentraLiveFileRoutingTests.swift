import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class MentraLiveFileRoutingTests: XCTestCase {
    typealias Routing = MentraLiveFileRouting

    func testTheThreeIdRulesAgreeOnGlassesNames() {
        for name in ["I123456789.avif", "Brep_01m4hbvt88d.log", "Lrep_01m4hbvt88d", "photo.jpg"] {
            let id = Routing.idBeforeFirstDot(name)
            XCTAssertEqual(Routing.idBeforeLastDot(name), id, name)
            XCTAssertEqual(Routing.idWithoutPathExtension(name), id, name)
        }
    }

    func testTheIdRulesDifferOnOtherNames() {
        // name, before first dot, before last dot, without path extension
        let cases: [(String, String, String, String)] = [
            ("a.b.c", "a", "a.b", "a.b"),
            (".jpg", "jpg", "", ".jpg"),
            ("", "", "", ""),
            ("dir/a.jpg", "dir/a", "dir/a", "dir/a"),
        ]
        for (name, first, last, path) in cases {
            XCTAssertEqual(Routing.idBeforeFirstDot(name), first, name)
            XCTAssertEqual(Routing.idBeforeLastDot(name), last, name)
            XCTAssertEqual(Routing.idWithoutPathExtension(name), path, name)
        }
    }

    func testPacketOutcome() {
        // 3 packets of 800 bytes.
        func session(_ indices: [Int]) -> (MentraLiveFileTransferSession, Bool) {
            var session = MentraLiveFileTransferSession(fileName: "x.jpg", fileSize: 2_400, announcedPackets: 3)
            var added = false
            for index in indices {
                added = session.addPacket(index, data: Data(repeating: 1, count: 800))
            }
            return (session, added)
        }
        let first = session([0])
        XCTAssertEqual(Routing.packetOutcome(first.0, added: first.1, packIndex: 0), .inProgress)
        let duplicate = session([0, 0])
        XCTAssertEqual(Routing.packetOutcome(duplicate.0, added: duplicate.1, packIndex: 0), .notAdded)
        let all = session([0, 1, 2])
        XCTAssertEqual(Routing.packetOutcome(all.0, added: all.1, packIndex: 2), .complete)
        let gap = session([0, 2])
        XCTAssertEqual(Routing.packetOutcome(gap.0, added: gap.1, packIndex: 2), .incomplete(missing: [1]))
        // The same session is still in progress when the packet that just came is not the last.
        XCTAssertEqual(Routing.packetOutcome(gap.0, added: true, packIndex: 0), .inProgress)
    }
}
