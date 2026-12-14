@testable import MentraBluetoothSDK
import XCTest

/// The transport's Wi-Fi link, as the Kotlin port's TransportWifiLinkTest checks it.
final class TransportWifiLinkTests: XCTestCase {
    private final class ManualClock: TransportClock {
        var time: Int64 = 0
        private var work: [(id: Int, at: Int64, run: () -> Void)] = []
        private var nextId = 0

        func now() -> Int64 { time }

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

        func close() { closed = true }
    }

    private final class Opening {
        let url: String
        let onMessage: (String) -> Void
        let onClosed: (String) -> Void
        let opened: (TransportWifiSocket?) -> Void

        init(_ url: String, _ onMessage: @escaping (String) -> Void, _ onClosed: @escaping (String) -> Void,
             _ opened: @escaping (TransportWifiSocket?) -> Void)
        {
            self.url = url
            self.onMessage = onMessage
            self.onClosed = onClosed
            self.opened = opened
        }
    }

    private final class FakeSockets: TransportWifiSockets {
        var openings: [Opening] = []

        func open(_ url: String, onMessage: @escaping (String) -> Void, onClosed: @escaping (String) -> Void,
                  opened: @escaping (TransportWifiSocket?) -> Void)
        {
            openings.append(Opening(url, onMessage, onClosed, opened))
        }
    }

    private var clock: ManualClock!
    private var transport: GlassesTransport!
    private var allowed = true
    private var link: TransportWifiLink!
    private var sockets: FakeSockets!

    override func setUp() {
        clock = ManualClock()
        transport = GlassesTransport(clock: clock)
        transport.served = { true }
        allowed = true
        link = TransportWifiLink(transport: transport, clock: clock) { [unowned self] in self.allowed }
        transport.setLinks(GlassesTransport.asg, [link])
        sockets = FakeSockets()
        link.attach(sockets)
    }

    func testTheSocketOpensToTheGlassesWhileTheLinkIsUpAndClosesWithIt() {
        XCTAssertTrue(sockets.openings.isEmpty)
        link.linkChanged("192.168.43.1")
        XCTAssertEqual(sockets.openings.map(\.url), ["ws://192.168.43.1:8089/transport"])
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
        var acked: GlassesTransport.Result?
        transport.send(GlassesTransport.asg, ["type": "x"]) { acked = $0 }
        link.linkChanged("10.0.0.1")
        let socket = FakeSocket()
        sockets.openings[0].opened(socket)

        XCTAssertEqual(socket.sent.count, 1)
        let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(socket.sent[0].utf8)) as? [String: Any])
        let ack: [String: Any] = ["type": "transport_ack", "v": 1, "endpoint": "asg",
                                  "session": frame["session"] as Any, "seq": frame["seq"] as Any]
        let text = String(decoding: try JSONSerialization.data(withJSONObject: ack), as: UTF8.self)
        sockets.openings[0].onMessage(text)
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

    func testNoSocketToGlassesThatDontServeTheTransportUntilTheyDo() {
        allowed = false
        link.linkChanged("10.0.0.1")
        XCTAssertTrue(sockets.openings.isEmpty)
        allowed = true
        link.refresh()
        XCTAssertEqual(sockets.openings.count, 1)
    }

    func testBluetoothDroppingLeavesTheGlassesServedOverWifi() {
        // Mentra Live 2 that reported transport version 1, then lost Bluetooth.
        XCTAssertTrue(GlassesTransport.glassesServe(liveTwoConnected: true, transportVersion: nil))
        XCTAssertTrue(GlassesTransport.glassesServe(liveTwoConnected: false, transportVersion: 1))
        XCTAssertFalse(GlassesTransport.glassesServe(liveTwoConnected: false, transportVersion: 0))
        XCTAssertFalse(GlassesTransport.glassesServe(liveTwoConnected: false, transportVersion: nil))

        var bluetoothUp = true
        transport.served = { GlassesTransport.glassesServe(liveTwoConnected: bluetoothUp, transportVersion: 1) }
        link.linkChanged("10.0.0.1")
        let socket = FakeSocket()
        sockets.openings[0].opened(socket)
        bluetoothUp = false
        var result: GlassesTransport.Result?
        transport.send(GlassesTransport.asg, ["type": "x"]) { result = $0 }
        XCTAssertEqual(socket.sent.count, 1)
        XCTAssertNil(result)
    }

    func testASocketOpenedForAnEarlierLinkIsClosedNotKept() {
        link.linkChanged("10.0.0.1")
        link.linkChanged(nil)
        link.linkChanged("10.0.0.2")
        let stale = FakeSocket()
        sockets.openings[0].opened(stale)
        XCTAssertTrue(stale.closed)
        XCTAssertFalse(link.isUp())
        XCTAssertEqual(sockets.openings[1].url, "ws://10.0.0.2:8089/transport")
    }
}
