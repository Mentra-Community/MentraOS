import Network
@testable import MentraBluetoothSDK
import XCTest

final class GlassesWifiSocketTests: XCTestCase {
    func testAnImmediateServerFrameDoesNotBlockOpening() throws {
        // The glasses can send data as soon as they accept the upgrade. No ping should be needed.
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = false
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        let listener = try NWListener(using: parameters)
        let ready = expectation(description: "listening")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        let queue = DispatchQueue(label: "GlassesWifiSocketTests")
        var peer: NWConnection?
        listener.newConnectionHandler = { connection in
            peer = connection
            connection.start(queue: queue)
            let context = NWConnection.ContentContext(identifier: "first", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
            connection.send(content: Data("hello".utf8), contentContext: context, isComplete: true, completion: .idempotent)
        }
        listener.start(queue: queue)
        defer { listener.cancel(); queue.sync { peer?.cancel() } }
        wait(for: [ready], timeout: 3)
        let port = try XCTUnwrap(listener.port)
        let network = GlassesWifiNetwork()
        defer { network.invalidate() }
        let opened = expectation(description: "upgrade accepted")
        let received = expectation(description: "first frame")
        network.openSocket(socketId: "test", url: "ws://127.0.0.1:\(port)/transport", timeoutMs: 2000, onMessage: {
            XCTAssertEqual($0, "hello")
            received.fulfill()
        }, onClosed: { _ in }) { result in
            if case .failure(let error) = result { XCTFail(error.message) }
            opened.fulfill()
        }
        wait(for: [opened, received], timeout: 3, enforceOrder: true)
        network.closeSocket("test")
    }
}
