@testable import MentraBluetoothSDK
import XCTest

/// A peer that restarts loses what waited on it, but not what its listeners ask the new session.
final class MessageNodeRestartTests: XCTestCase {
    private final class Clock: MessageClock {
        func now() -> Int64 { 0 }
        func schedule(_: Int64, _: @escaping () -> Void) -> () -> Void { {} }
    }

    private final class Link: MessageLink {
        let name = "uart"
        let window = Int.max
        func isUp() -> Bool { true }
        func send(_: String) -> Bool { true }
    }

    private func battery(_ ses: Int64) -> String {
        "{\"to\":\"asg\",\"from\":\"bes\",\"ses\":\(ses),\"seq\":1,\"kind\":\"evt\",\"type\":\"battery\",\"pri\":1,\"body\":{}}"
    }

    func testARequestMadeOnHearingTheRestartIsNotLostWithTheOldSession() {
        let node = MessageNode(self: "asg", clock: Clock(), ses: 100)
        let link = Link()
        node.setRoutes("bes", [link])
        var results: [String] = []
        _ = node.receive(battery(1), on: link)
        node.request("bes", "version", [:]) { results.append("old " + ($0.code ?? "ok")) }
        _ = node.addSessionListener { _ in
            node.request("bes", "version", [:]) { results.append("new " + ($0.code ?? "ok")) }
        }

        _ = node.receive(battery(2), on: link)

        XCTAssertEqual(results, ["old peer_restarted"])
    }
}
