@testable import MentraBluetoothSDK
import XCTest

/// The iOS twin of MentraLiveBesUpdateChannelTest.kt and BesBleOtaChannelLinkTest.kt.
final class MentraLiveBesUpdateChannelTests: XCTestCase {
    /// The link's peripheral, answering each queued operation at once unless told otherwise.
    private final class FakeGatt: BesUpdateGatt, @unchecked Sendable {
        weak var channel: MentraLiveBesUpdateChannel?
        var operations: [String] = []
        var writeError: Error?
        var answer = true
        var released = false

        func queueWrite(_ frame: Data) {
            operations.append("write \(frame.count)")
            if answer { channel?.onWritten(writeError) }
        }

        func queueSubscription(_ enable: Bool) {
            operations.append("subscribe \(enable)")
            if answer { channel?.onSubscribed(nil) }
        }

        func release(_: MentraLiveBesUpdateChannel) {
            released = true
        }
    }

    private func open(_ gatt: FakeGatt = FakeGatt()) throws -> MentraLiveBesUpdateChannel {
        let channel = MentraLiveBesUpdateChannel(gatt: gatt, maxWriteSize: 509, operationTimeout: 0.2)
        gatt.channel = channel
        try channel.open()
        return channel
    }

    func testOpensBySubscribingAndClosesByHandingTheDatapathBack() throws {
        let gatt = FakeGatt()
        let channel = try open(gatt)
        try channel.write(Data(count: 100))
        channel.close()
        XCTAssertEqual(gatt.operations, ["subscribe true", "write 100", "subscribe false"])
        XCTAssertTrue(gatt.released)
    }

    func testAWriteTheBesRefusesFails() throws {
        let gatt = FakeGatt()
        let channel = try open(gatt)
        gatt.writeError = BesUpdateChannelError(message: "refused")
        XCTAssertThrowsError(try channel.write(Data(count: 10)))
    }

    func testAWriteLargerThanTheLinkCarriesIsRefusedBeforeItIsQueued() throws {
        let gatt = FakeGatt()
        let channel = try open(gatt)
        XCTAssertThrowsError(try channel.write(Data(count: 510)))
        XCTAssertEqual(gatt.operations, ["subscribe true"])
    }

    func testADroppedLinkEndsTheWriteInProgressAndTheWaitForNotifications() throws {
        let gatt = FakeGatt()
        let channel = try open(gatt)
        gatt.answer = false
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { channel.onLinkLost() }
        XCTAssertThrowsError(try channel.write(Data(count: 10)))
        XCTAssertThrowsError(try channel.nextNotification(timeout: 1))
        XCTAssertFalse(channel.isConnected)
        XCTAssertTrue(channel.awaitLinkLost(timeout: 0))
        // A dropped link has no datapath to hand back: closing only detaches.
        channel.close()
        XCTAssertEqual(gatt.operations, ["subscribe true", "write 10"])
        XCTAssertTrue(gatt.released)
    }

    func testASubscriptionThatIsNeverAnsweredTimesOut() {
        let gatt = FakeGatt()
        gatt.answer = false
        XCTAssertThrowsError(try open(gatt))
    }

    // The BES OTA protocol over the channel.

    private final class FakeChannel: BesUpdateChannel {
        let maxWriteSize: Int
        let isConnected = true
        var written: [Data] = []
        var notifications: [Data] = []
        init(maxWriteSize: Int = 509) { self.maxWriteSize = maxWriteSize }
        func write(_ frame: Data) throws { written.append(frame) }
        func nextNotification(timeout _: TimeInterval) throws -> Data? {
            notifications.isEmpty ? nil : notifications.removeFirst()
        }
        func awaitLinkLost(timeout _: TimeInterval) -> Bool { false }
        func close() {}
    }

    func testAReplySpanningNotificationsIsOneFrameAndProgressFramesAreSkipped() throws {
        let channel = FakeChannel()
        let stream = try BesBleOtaProtocol.frame(0x8B, Data([9])) + BesBleOtaProtocol.frame(0x9A, Data([0, 0, 0, 1]))
        channel.notifications = [stream.prefix(4), stream.dropFirst(4)].map { Data($0) }
        let reply = try BesBleOtaChannelLink(channel).exchange(0x99, expecting: 0x9A, Data([0, 0, 0, 1]), step: "protocol query")
        XCTAssertEqual(reply, Data([0, 0, 0, 1]))
        XCTAssertEqual(channel.written.count, 1)
        XCTAssertEqual(channel.written[0][0], 0x99)
    }

    func testAnUnexpectedReplyFails() throws {
        let channel = FakeChannel()
        channel.notifications = [try BesBleOtaProtocol.frame(0x83, Data([1]))]
        XCTAssertThrowsError(try BesBleOtaChannelLink(channel).exchange(0x82, expecting: 0x84, Data(), step: "segment"))
    }

    func testNoReplyBeforeTheDeadlineFails() throws {
        var now = Date(timeIntervalSince1970: 0)
        let link = try BesBleOtaChannelLink(FakeChannel()) {
            defer { now += 13 }
            return now
        }
        XCTAssertThrowsError(try link.exchange(0x80, expecting: 0x81, Data(), step: "start"))
    }

    func testWritesCapAtTheProtocolFrameAndALinkTooSmallForTheConfigurationIsRefused() throws {
        XCTAssertEqual(try BesBleOtaChannelLink(FakeChannel(maxWriteSize: 2045)).maxWriteSize, BesBleOtaProtocol.maxFrameSize)
        XCTAssertThrowsError(try BesBleOtaChannelLink(FakeChannel(maxWriteSize: 20)))
    }
}
