@testable import MentraBluetoothSDK
import XCTest

/// Runs test-cases/glasses-transport.json, the cases the Kotlin port runs too.
final class GlassesTransportCasesTests: XCTestCase {
    private final class ManualClock: TransportClock {
        var time: Int64 = 0
        private var work: [(id: Int, at: Int64, run: () -> Void)] = []
        private var nextId = 0

        func now() -> Int64 {
            time
        }

        func schedule(_ delayMs: Int64, _ work: @escaping () -> Void) -> () -> Void {
            nextId += 1
            let id = nextId
            self.work.append((id, time + delayMs, work))
            return { [weak self] in self?.work.removeAll { $0.id == id } }
        }

        func advance(_ ms: Int64) {
            let end = time + ms
            while let next = work.filter({ $0.at <= end }).min(by: { $0.at < $1.at || ($0.at == $1.at && $0.id < $1.id) }) {
                work.removeAll { $0.id == next.id }
                time = next.at
                next.run()
            }
            time = end
        }
    }

    private final class FakeLink: TransportMessageLink {
        let name: String
        var up = true
        var sent: [String] = []

        init(_ name: String) {
            self.name = name
        }

        func isUp() -> Bool {
            up
        }

        func send(_ frame: String) -> Bool {
            guard up else { return false }
            sent.append(frame)
            return true
        }
    }

    private func summary(_ text: String) -> String {
        let frame = TransportFrame.decode(text)!
        return frame.ack ? "ack \(frame.session)#\(frame.seq)" : "msg \(frame.message!["type"] as! String) #\(frame.seq)"
    }

    func testTheSharedCases() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("test-cases/glasses-transport.json")
        let root = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        for case let item as [String: Any] in try XCTUnwrap(root["cases"] as? [Any]) {
            try run(item)
        }
    }

    private func run(_ item: [String: Any]) throws {
        let name = item["name"] as! String
        let clock = ManualClock()
        let transport = GlassesTransport(clock: clock, ackMs: 100, giveUpMs: 600, session: "p")
        let links = ["bluetooth": FakeLink("bluetooth"), "wifi": FakeLink("wifi")]
        transport.setLinks(GlassesTransport.asg, [links["bluetooth"]!, links["wifi"]!])
        var served = true
        transport.served = { served }
        var ownLink = false
        transport.ownLinkReady = { ownLink }
        var delivered: [String] = []
        var results: [String] = []
        transport.setListener { _, message, link in delivered.append("\(message["type"] as! String) via \(link)") }

        for (index, step) in (item["steps"] as! [[String: Any]]).enumerated() {
            let place = "\(name), step \(index + 1)"
            if let type = step["send"] as? String {
                transport.send(GlassesTransport.asg, ["type": type]) { result in
                    results.append(result.acked ? "\(type) acked over \(result.link!)" : "\(type) failed: \(result.reason!)")
                }
            } else if let link = step["link"] as? String {
                links[link]!.up = step["up"] as! Bool
                transport.linkChanged()
            } else if let value = step["served"] as? Bool {
                served = value
            } else if let value = step["ownLink"] as? Bool {
                ownLink = value
            } else if step.keys.contains("peer") {
                transport.peer(step["peer"] as? String)
            } else if let ms = step["advance"] as? NSNumber {
                clock.advance(ms.int64Value)
            } else if let seq = step["ack"] as? NSNumber {
                transport.receive(
                    TransportFrame(ack: true, endpoint: GlassesTransport.asg, session: "p", seq: seq.int64Value, message: nil),
                    on: links[step["on"] as! String]!
                )
            } else if let r = step["receive"] as? [String: Any] {
                let frame = TransportFrame.message(
                    GlassesTransport.asg,
                    session: r["session"] as! String,
                    seq: (r["seq"] as! NSNumber).int64Value,
                    message: ["type": r["type"] as! String]
                )
                transport.receive(frame.encode(), on: links[step["on"] as! String]!)
            } else if let text = step["receiveText"] as? String {
                XCTAssertEqual(transport.receive(text, on: links[step["on"] as! String]!), step["frame"] as! Bool, place)
            } else if let expect = step["expect"] as? [String: Any] {
                if let sent = expect["sent"] as? [String: [String]] {
                    for (link, frames) in sent {
                        XCTAssertEqual(links[link]!.sent.map(summary), frames, "\(place): \(link) sent")
                    }
                }
                if let want = expect["reachable"] as? Bool { XCTAssertEqual(transport.reachable(), want, "\(place): reachable") }
                if let want = expect["delivered"] as? [String] { XCTAssertEqual(delivered, want, "\(place): delivered") }
                if let want = expect["results"] as? [String] { XCTAssertEqual(results, want, "\(place): results") }
                links.values.forEach { $0.sent.removeAll() }
                delivered.removeAll()
                results.removeAll()
            } else {
                XCTFail("\(place): unknown step \(step)")
            }
        }
    }

    private final class FakeFileLink: TransportFileLink, @unchecked Sendable {
        let name: String
        let fast: Bool
        var up = true
        var started: [String] = []
        var inFlight: [(String?) -> Void] = []

        init(_ name: String, fast: Bool) {
            self.name = name
            self.fast = fast
        }

        func isUp() -> Bool {
            up
        }

        func carries(_ file: TransportOutgoingFile) -> Bool {
            fast || !file.needsFastLink
        }

        func sendFile(_: String, _ file: TransportOutgoingFile,
                      progress _: @escaping (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
        {
            started.append(file.name)
            inFlight.append(done)
        }
    }

    func testTheSharedFileCases() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("test-cases/glasses-transport.json")
        let root = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        for case let item as [String: Any] in try XCTUnwrap(root["fileCases"] as? [Any]) {
            runFiles(item)
        }
    }

    private func runFiles(_ item: [String: Any]) {
        let name = item["name"] as! String
        let clock = ManualClock()
        let transport = GlassesTransport(clock: clock, ackMs: 100, giveUpMs: 600, session: "p", fileWaitMs: 600)
        let links = ["wifi": FakeFileLink("wifi", fast: true), "bluetooth": FakeFileLink("bluetooth", fast: false)]
        transport.setFileLinks(GlassesTransport.asg, [links["wifi"]!, links["bluetooth"]!])
        var served = true
        transport.served = { served }
        var results: [String] = []

        for (index, step) in (item["steps"] as! [[String: Any]]).enumerated() {
            let place = "\(name), step \(index + 1)"
            if let file = step["sendFile"] as? String {
                let outgoing = TransportOutgoingFile(path: "/tmp/\(file)", name: file, size: 10, sha256: "00",
                                                     needsFastLink: step["fast"] as? Bool ?? false)
                transport.sendFile(step["endpoint"] as? String ?? GlassesTransport.asg, outgoing, progress: { _, _ in }) { result in
                    results.append(result.acked ? "\(file) sent over \(result.link!)" : "\(file) failed: \(result.reason!)")
                }
            } else if let link = step["link"] as? String {
                links[link]!.up = step["up"] as! Bool
                if !(step["silent"] as? Bool ?? false) { transport.linkChanged() }
            } else if let value = step["served"] as? Bool {
                served = value
            } else if step.keys.contains("peer") {
                transport.peer(step["peer"] as? String)
            } else if let ms = step["advance"] as? NSNumber {
                clock.advance(ms.int64Value)
            } else if let link = step["finish"] as? String {
                let done = links[link]!.inFlight.removeFirst()
                done(step["error"] as? String)
            } else if let expect = step["expect"] as? [String: Any] {
                if let started = expect["started"] as? [String: [String]] {
                    for (link, names) in started {
                        XCTAssertEqual(links[link]!.started, names, "\(place): \(link) started")
                    }
                }
                if let expected = expect["results"] as? [String] {
                    XCTAssertEqual(results, expected, "\(place): results")
                }
                links.values.forEach { $0.started.removeAll() }
                results.removeAll()
            } else {
                XCTFail("\(place): unknown step \(step)")
            }
        }
    }
}
