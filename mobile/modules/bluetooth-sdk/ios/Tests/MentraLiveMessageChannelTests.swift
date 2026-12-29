@testable import MentraBluetoothSDK
import XCTest

/// The iOS twin of the framing tests in MentraLiveL2capChannelTest.kt: Mentra Live 2's message
/// channel carries `[length u16 LE][envelope]` in a byte stream, the same on both platforms.
final class MentraLiveMessageChannelTests: XCTestCase {
    func testAMessageIsItsLittleEndianLengthThenTheEnvelope() throws {
        let bytes = try XCTUnwrap(MessageFraming.encode(Data(repeating: 7, count: 300), maxMessage: 2032))
        XCTAssertEqual(bytes.count, 302)
        XCTAssertEqual(bytes[0], 0x2C) // 300 = 0x012C
        XCTAssertEqual(bytes[1], 0x01)
        XCTAssertEqual(bytes[2], 7)
        XCTAssertNil(MessageFraming.encode(Data(count: 2033), maxMessage: 2032))
        XCTAssertEqual(MessageFraming.encode(Data(count: 2032), maxMessage: 2032)?.count, 2034)
    }

    func testMessagesAreReadWhereverTheStreamSplitsThem() throws {
        var got: [Data] = []
        let reader = MessageReader(maxMessage: 2032) { got.append($0) }
        let one = try XCTUnwrap(MessageFraming.encode(Data([1, 2]), maxMessage: 2032))
        let two = try XCTUnwrap(MessageFraming.encode(Data(repeating: 3, count: 500), maxMessage: 2032))
        let stream = [UInt8](one + two)
        XCTAssertTrue(reader.add(Array(stream[0 ..< 1])))
        XCTAssertTrue(reader.add(Array(stream[1 ..< 100])))
        XCTAssertEqual(got.count, 1)
        XCTAssertTrue(reader.add(Array(stream[100...])))
        XCTAssertEqual(got, [Data([1, 2]), Data(repeating: 3, count: 500)])
    }

    func testALengthOutOfRangeLosesTheStream() {
        let reader = MessageReader(maxMessage: 2032) { _ in }
        XCTAssertFalse(reader.add([0, 0, 0x30]))
        XCTAssertFalse(reader.add([0xF1, 0x07, 0x30])) // 2033
    }

    func testFileFramesArePutBackTogetherAcrossReads() {
        var frames: [Data] = []
        let assembler = K900FileFrameAssembler { frames.append($0) }
        var frame = [UInt8](repeating: 0, count: 32 + 4)
        frame[0] = 0x23; frame[1] = 0x23; frame[2] = 0x31; frame[4] = 4
        frame[frame.count - 2] = 0x24; frame[frame.count - 1] = 0x24
        assembler.add(Array(frame[0 ..< 10]))
        XCTAssertTrue(frames.isEmpty)
        assembler.add(Array(frame[10...]) + frame)
        XCTAssertEqual(frames.count, 2)
        XCTAssertEqual(frames[0], Data(frame))
    }

    func testAClosedChannelOpensAgainAfterADoublingDelay() {
        var reopen = MessageChannelReopen()
        XCTAssertEqual(reopen.closed().delayMs, MessageChannelReopen.firstDelayMs)
        // Failing again waits longer, up to the most; opening resets it.
        XCTAssertEqual(reopen.closed().delayMs, 2000)
        for _ in 0 ..< 10 {
            _ = reopen.closed()
        }
        XCTAssertEqual(reopen.closed().delayMs, MessageChannelReopen.maxDelayMs)
        reopen.opened()
        XCTAssertEqual(reopen.closed().delayMs, MessageChannelReopen.firstDelayMs)
        // The link going down starts over too.
        _ = reopen.closed()
        reopen.reset()
        XCTAssertEqual(reopen.closed().delayMs, MessageChannelReopen.firstDelayMs)
    }

    /// The BES closes the channel just before its restart drops the link: the reopen planned then
    /// must not run once the link is down, nor on the next link, whose GATT readiness opens it.
    func testAReopenPlannedOnALinkIsNotDueAfterItGoesDown() {
        var reopen = MessageChannelReopen()
        let planned = reopen.closed()
        XCTAssertTrue(reopen.isDue(planned))
        reopen.reset()
        XCTAssertFalse(reopen.isDue(planned))
        // A reopen planned on the next link is due on it.
        let next = reopen.closed()
        XCTAssertTrue(reopen.isDue(next))
        XCTAssertFalse(reopen.isDue(planned))
    }
}
