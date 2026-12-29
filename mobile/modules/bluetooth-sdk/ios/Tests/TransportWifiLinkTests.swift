@testable import MentraBluetoothSDK
import XCTest

/// The transport's Wi-Fi link, as the Kotlin port's TransportWifiLinkTest checks it.
final class TransportWifiLinkTests: XCTestCase {
    private final class ManualClock: MessageClock {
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

    private final class FakeSocket: TransportWifiSocket {
        var sent: [String] = []
        var closed = false

        func send(_ text: String) -> Bool {
            guard !closed else { return false }
            sent.append(text)
            return true
        }

        func cancel() {
            closed = true
        }
    }

    private final class Opening {
        let url: String
        let onMessage: (String) -> Void
        let onData: (Data) -> Void
        let onClosed: (String) -> Void
        let opened: (TransportWifiSocket?) -> Void

        init(_ url: String, _ onMessage: @escaping (String) -> Void, _ onData: @escaping (Data) -> Void,
             _ onClosed: @escaping (String) -> Void, _ opened: @escaping (TransportWifiSocket?) -> Void)
        {
            self.url = url
            self.onMessage = onMessage
            self.onData = onData
            self.onClosed = onClosed
            self.opened = opened
        }
    }

    private final class FakeSockets: TransportWifiSockets {
        var openings: [Opening] = []

        func open(_ url: String, onMessage: @escaping (String) -> Void, onData: @escaping (Data) -> Void,
                  onClosed: @escaping (String) -> Void, opened: @escaping (TransportWifiSocket?) -> Void)
        {
            openings.append(Opening(url, onMessage, onData, onClosed, opened))
        }
    }

    private var clock: ManualClock!
    private var transport: GlassesTransport!
    private var link: TransportWifiLink!
    private var sockets: FakeSockets!

    override func setUp() {
        clock = ManualClock()
        transport = GlassesTransport(clock: clock)
        link = TransportWifiLink(transport: transport, clock: clock)
        transport.setLinks(Nodes.asg, [link])
        sockets = FakeSockets()
        link.attach(sockets)
    }

    func testLocalRtcOffersUseTheRegisteredReceiverAndReplyOnWifi() throws {
        final class Replies: TransportFileLink, @unchecked Sendable {
            let name = "wifi"
            var replies = [String: String]()
            func isUp() -> Bool { true }
            func carries(_ file: TransportOutgoingFile) -> Bool { file.needsFastLink }
            func sendFile(_ to: String, _ file: TransportOutgoingFile,
                          progress: @escaping @Sendable (Int64, Int64) -> Void,
                          done: @escaping @Sendable (String?) -> Void) {
                replies[file.name] = try? String(contentsOfFile: file.path, encoding: .utf8)
                done(nil)
            }
        }
        let replies = Replies()
        transport.setFileLinks(Nodes.asg, [replies])
        let receiver = LocalRtcSignaling { _, offer, reply in reply(.success("answer " + offer)) }
        defer { receiver.close() }
        let id = try XCTUnwrap(URL(string: receiver.url)?.lastPathComponent)
        let nonce = UUID().uuidString.lowercased()
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(nonce)
        defer { try? FileManager.default.removeItem(at: path) }
        let offer = String(repeating: "x", count: 4096)
        try Data(offer.utf8).write(to: path)
        func receive(_ nonce: String) -> Bool {
            LocalRtcSignaling.receive("rtc-offer-\(id)-\(nonce).sdp", file: path, transport: transport)
        }
        XCTAssertFalse(receive("invalid"))
        XCTAssertTrue(receive(nonce))
        XCTAssertEqual(replies.replies, ["rtc-answer-\(id)-\(nonce).sdp": "answer " + offer])
        receiver.close()
        try Data(offer.utf8).write(to: path)
        XCTAssertFalse(receive(nonce))
    }

    func testBinaryFramesCompleteAFileTheGlassesAnnounced() throws {
        var files: [(String, Data)] = []
        transport.incomingFiles.onFile = { name, file, _ in
            files.append((name, (try? Data(contentsOf: file)) ?? Data()))
            return true
        }
        link.linkChanged("192.168.43.1")
        let socket = FakeSocket()
        sockets.openings[0].opened(socket)
        let data = Data((0 ..< 100).map { UInt8($0) })
        let header = FileRecords.header(id: "f1", name: "I1.jpg", size: 100, sha256: IncomingFiles.sha256Hex(data))
        sockets.openings[0].onData(header)
        sockets.openings[0].onData(FileRecords.record(FileRecords.data, data.prefix(60)))
        sockets.openings[0].onData(FileRecords.record(FileRecords.data, data.suffix(40)))
        XCTAssertEqual(files.map(\.0), ["I1.jpg"])
        XCTAssertEqual(files.first?.1, data)
        let answers = socket.sent.compactMap { Envelope.decode($0) }
        let result = answers.first { $0.type == MessageType.fileResult.rawValue }
        XCTAssertEqual(result?.body?["id"] as? String, "f1")
        XCTAssertNil(result?.body?["code"])
    }

    private final class BluetoothLink: MessageLink {
        let name = GlassesTransport.bluetooth
        var sent: [Envelope] = []

        func isUp() -> Bool {
            true
        }

        func send(_ frame: String) -> Bool {
            sent += [Envelope.decode(frame)].compactMap { $0 }
            return true
        }
    }

    func testAFilesResultGoesBackOnItsLinkAheadOfTheMessagesOnBluetoothOrOverBluetoothOnceItClosed() {
        let bluetooth = BluetoothLink()
        transport.setLinks(Nodes.asg, [bluetooth, link])
        transport.incomingFiles.onFile = { _, _, _ in true }
        link.linkChanged("192.168.43.1")
        let socket = FakeSocket()
        sockets.openings[0].opened(socket)
        let data = Data([1, 2, 3])
        let sha256 = IncomingFiles.sha256Hex(data)
        sockets.openings[0].onData(FileRecords.header(id: "f1", name: "I1.jpg", size: 3, sha256: sha256))
        sockets.openings[0].onData(FileRecords.record(FileRecords.data, data))
        XCTAssertEqual(socket.sent.map { Envelope.decode($0)?.type }, [MessageType.fileResult.rawValue])
        XCTAssertTrue(bluetooth.sent.isEmpty)

        sockets.openings[0].onData(FileRecords.header(id: "f2", name: "I2.jpg", size: 3, sha256: sha256))
        link.linkChanged(nil)
        clock.advance(IncomingFiles.stallMs)
        // The glasses hear which socket is dead, then the result it never acknowledged, and the lost file's.
        XCTAssertEqual(bluetooth.sent.map(\.type), [MessageType.wifiLinkLost.rawValue, MessageType.fileResult.rawValue, MessageType.fileResult.rawValue])
        XCTAssertEqual("ws://192.168.43.1:8089/transport?socket=\(bluetooth.sent[0].body?["socket"] as? String ?? "")", sockets.openings[0].url)
    }

    func testTheSocketOpensToTheGlassesWhileTheLinkIsUpAndClosesWithIt() {
        XCTAssertTrue(sockets.openings.isEmpty)
        link.linkChanged("192.168.43.1")
        XCTAssertEqual(sockets.openings.map { $0.url.components(separatedBy: "?socket=")[0] }, ["ws://192.168.43.1:8089/transport"])
        XCTAssertFalse(link.isUp())
        let socket = FakeSocket()
        sockets.openings[0].opened(socket)
        XCTAssertTrue(link.isUp())

        link.linkChanged(nil)
        XCTAssertFalse(link.isUp())
        XCTAssertTrue(socket.closed)
        clock.advance(120_000)
        XCTAssertEqual(sockets.openings.count, 1)
    }

    func testAMessageWaitingForALinkGoesOutWhenTheSocketOpensAndItsFramesReachTheTransport() throws {
        var acked: MessageNode.Result?
        transport.send(Nodes.asg, "x", [:]) { acked = $0 }
        link.linkChanged("10.0.0.1")
        let socket = FakeSocket()
        sockets.openings[0].opened(socket)

        XCTAssertEqual(socket.sent.count, 1)
        let sent = try XCTUnwrap(Envelope.decode(socket.sent[0]))
        sockets.openings[0].onMessage(sent.ack(ses: 7).encode())
        XCTAssertEqual(acked?.acked, true)
        XCTAssertEqual(acked?.link, GlassesTransport.wifi)
    }

    func testASocketThatClosesWhileTheLinkStaysUpOpensAgainLater() {
        link.linkChanged("10.0.0.1")
        sockets.openings[0].opened(FakeSocket())
        sockets.openings[0].onClosed("gone")
        XCTAssertFalse(link.isUp())
        clock.advance(TransportWifiLink.retryMs - 1)
        XCTAssertEqual(sockets.openings.count, 1)
        clock.advance(1)
        XCTAssertEqual(sockets.openings.count, 2)

        // One that doesn't open waits twice as long.
        sockets.openings[1].opened(nil)
        clock.advance(TransportWifiLink.retryMs * 2 - 1)
        XCTAssertEqual(sockets.openings.count, 2)
        clock.advance(1)
        XCTAssertEqual(sockets.openings.count, 3)
    }

    func testASocketOpenedForAnEarlierLinkIsClosedNotKept() {
        link.linkChanged("10.0.0.1")
        link.linkChanged(nil)
        link.linkChanged("10.0.0.2")
        let stale = FakeSocket()
        sockets.openings[0].opened(stale)
        XCTAssertTrue(stale.closed)
        XCTAssertFalse(link.isUp())
        XCTAssertEqual(sockets.openings[1].url.components(separatedBy: "?socket=")[0], "ws://10.0.0.2:8089/transport")
    }
}
