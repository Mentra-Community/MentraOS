@testable import MentraBluetoothSDK
import XCTest

/// The iOS twin of the framing tests in MentraLiveL2capChannelTest.kt: Mentra Live 2's message
/// channel carries `[length u16 LE][type][payload]` in a byte stream, the same on both platforms.
final class MentraLiveMessageChannelTests: XCTestCase {
    func testAMessageIsItsLittleEndianLengthThenTypeAndPayload() throws {
        let bytes = try XCTUnwrap(MessageFraming.encode(type: 0x30, payload: Data(repeating: 7, count: 300), maxMessage: 2032))
        XCTAssertEqual(bytes.count, 303)
        XCTAssertEqual(bytes[0], 0x2D) // 301 = 0x012D
        XCTAssertEqual(bytes[1], 0x01)
        XCTAssertEqual(bytes[2], 0x30)
        XCTAssertNil(MessageFraming.encode(type: 0x30, payload: Data(count: 2032), maxMessage: 2032))
        XCTAssertEqual(MessageFraming.encode(type: 0x30, payload: Data(count: 2031), maxMessage: 2032)?.count, 2034)
    }

    func testMessagesAreReadWhereverTheStreamSplitsThem() throws {
        var got: [(UInt8, Data)] = []
        let reader = MessageReader(maxMessage: 2032) { got.append(($0, $1)) }
        let one = try XCTUnwrap(MessageFraming.encode(type: 0x50, payload: Data([1, 2]), maxMessage: 2032))
        let two = try XCTUnwrap(MessageFraming.encode(type: 0x30, payload: Data(repeating: 3, count: 500), maxMessage: 2032))
        let stream = [UInt8](one + two)
        XCTAssertTrue(reader.add(Array(stream[0 ..< 1])))
        XCTAssertTrue(reader.add(Array(stream[1 ..< 100])))
        XCTAssertEqual(got.count, 1)
        XCTAssertTrue(reader.add(Array(stream[100...])))
        XCTAssertEqual(got.count, 2)
        XCTAssertEqual(got[0].0, 0x50)
        XCTAssertEqual(got[0].1, Data([1, 2]))
        XCTAssertEqual(got[1].1, Data(repeating: 3, count: 500))
    }

    func testEachEnvelopeGoesBareToWhereItsCommandIsHandled() throws {
        let typed: Set<String> = ["phone_hello", "pair_select", "unpair"]
        func route(_ json: String) -> (UInt8, String)? {
            MessageFraming.fromEnvelope(Data(json.utf8), besTypedCommands: typed)
                .map { ($0.type, String(decoding: $0.payload, as: UTF8.self)) }
        }
        let hrt = try XCTUnwrap(route(#"{"C":"cs_hrt","B":"{}","W":1}"#))
        XCTAssertEqual(hrt.0, MessageFraming.typeBes)
        let hrtJson = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(hrt.1.utf8)) as? [String: Any])
        XCTAssertEqual(hrtJson["C"] as? String, "cs_hrt")
        XCTAssertNil(hrtJson["W"])
        XCTAssertEqual(route(#"{"C":"enable_custom_audio_tx","B":true}"#)?.0, MessageFraming.typeBes)
        XCTAssertEqual(route(#"{"C":"android_control_led","B":"{}"}"#)?.0, MessageFraming.typeBes)
        let hello = try XCTUnwrap(route(#"{"C":"{\"type\":\"phone_hello\"}"}"#))
        XCTAssertEqual(hello.0, MessageFraming.typeBes)
        XCTAssertEqual(hello.1, #"{"type":"phone_hello"}"#)
        let photo = try XCTUnwrap(route(#"{"C":"{\"type\":\"take_photo\"}","W":1}"#))
        XCTAssertEqual(photo.0, MessageFraming.typeAsg)
        XCTAssertEqual(photo.1, #"{"type":"take_photo"}"#)
        XCTAssertNil(route(#"{"C":"{\"type\":\"chunked_msg\",\"chunk\":0}"}"#))
        XCTAssertNil(route(#"{"B":1}"#))
        XCTAssertNil(route("not json"))
    }

    func testTheBesBootstrapGoesOnGattUntilTheChannelIsUp() {
        let hello = Data(#"{"type":"phone_hello"}"#.utf8)
        let hrt = Data(#"{"C":"cs_hrt","B":"{}"}"#.utf8)
        let ready = Data(#"{"type":"phone_ready"}"#.utf8)
        let photo = Data(#"{"type":"take_photo"}"#.utf8)
        XCTAssertTrue(MessageFraming.isGattBootstrap(type: MessageFraming.typeBes, payload: hello, channelUp: false))
        XCTAssertTrue(MessageFraming.isGattBootstrap(type: MessageFraming.typeBes, payload: hrt, channelUp: false))
        XCTAssertTrue(MessageFraming.isGattBootstrap(type: MessageFraming.typeAsg, payload: ready, channelUp: false))
        XCTAssertFalse(MessageFraming.isGattBootstrap(type: MessageFraming.typeAsg, payload: photo, channelUp: false))
        for payload in [hello, hrt, ready] {
            XCTAssertFalse(MessageFraming.isGattBootstrap(type: MessageFraming.typeBes, payload: payload, channelUp: true))
            XCTAssertFalse(MessageFraming.isGattBootstrap(type: MessageFraming.typeAsg, payload: payload, channelUp: true))
        }
    }

    func testALengthOutOfRangeLosesTheStream() {
        let reader = MessageReader(maxMessage: 2032) { _, _ in }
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

    func testAChannelTheGlassesCloseOpensAgainEvenIfTheirOfferCameFirst() {
        var reopen = MessageChannelReopen()
        // Nothing offered yet: a close doesn't reopen.
        XCTAssertNil(reopen.closed())

        let caps: [String: Any] = ["msg_coc": 2032]
        reopen.offered(caps)
        reopen.opened()
        // The BES closes the channel and offers it again on GATT before the phone saw the close:
        // the offer finds the old channel and does nothing, so the close brings it back.
        reopen.offered(caps)
        XCTAssertEqual(reopen.closed(), MessageChannelReopen.firstDelayMs)
        XCTAssertNotNil(reopen.offer)

        // Failing again waits longer, up to the most; opening resets it.
        XCTAssertEqual(reopen.closed(), 2000)
        for _ in 0 ..< 10 { _ = reopen.closed() }
        XCTAssertEqual(reopen.closed(), MessageChannelReopen.maxDelayMs)
        reopen.opened()
        XCTAssertEqual(reopen.closed(), MessageChannelReopen.firstDelayMs)

        // The link going down forgets the offer: the next connection's BES offers anew.
        reopen.reset()
        XCTAssertNil(reopen.closed())
    }
}
