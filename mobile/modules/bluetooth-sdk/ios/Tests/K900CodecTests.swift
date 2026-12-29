import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class K900CodecTests: XCTestCase {
    private func frame(_ payload: [UInt8], lengthBytes: (UInt8, UInt8), trailing: [UInt8] = []) -> [UInt8] {
        [0x23, 0x23, 0x30, lengthBytes.0, lengthBytes.1] + payload + [0x24, 0x24] + trailing
    }

    func testDetectStringLength() {
        let payload = [UInt8](repeating: 0x41, count: 3)
        // Big-endian 3 = 00 03 reads as 768 little-endian, which does not fit.
        XCTAssertTrue(K900Codec.detectStringLength(frame(payload, lengthBytes: (0x00, 0x03)))! == (3, false))
        // Little-endian 3 = 03 00 reads as 768 big-endian, which does not fit.
        XCTAssertTrue(K900Codec.detectStringLength(frame(payload, lengthBytes: (0x03, 0x00)))! == (3, true))
        // Too short to hold a frame.
        XCTAssertNil(K900Codec.detectStringLength([0x23, 0x23, 0x30, 0x00, 0x01, 0x24]))
        // Zero length in both readings.
        XCTAssertNil(K900Codec.detectStringLength(frame([], lengthBytes: (0x00, 0x00))))
    }

    func testDetectStringLengthPrefersTheReadingThatLandsOnTheEndCode() {
        // 01 01 is 257 either way, and lands on the end code: little-endian is checked first.
        let payload = [UInt8](repeating: 0x41, count: 257)
        XCTAssertTrue(K900Codec.detectStringLength(frame(payload, lengthBytes: (0x01, 0x01)))! == (257, true))
        // 02 01: LE 258, BE 513 (over the cap): only LE fits.
        let lePayload = [UInt8](repeating: 0x41, count: 258)
        XCTAssertTrue(K900Codec.detectStringLength(frame(lePayload, lengthBytes: (0x02, 0x01)))! == (258, true))
        // 01 02: LE 513 (over the cap), BE 258.
        XCTAssertTrue(K900Codec.detectStringLength(frame(lePayload, lengthBytes: (0x01, 0x02)))! == (258, false))
        // 01 00: LE 1 and BE 256 both fit; only BE lands on the end code.
        let bePayload = [UInt8](repeating: 0x41, count: 256)
        XCTAssertTrue(K900Codec.detectStringLength(frame(bePayload, lengthBytes: (0x01, 0x00)))! == (256, false))
    }

    func testPackUsesTheNegotiatedEndianness() {
        let data = Data([0x7B, 0x7D])
        XCTAssertEqual(
            [UInt8](K900Codec.pack(data, cmdType: K900Codec.CMD_TYPE_STRING, littleEndian: false)),
            [0x23, 0x23, 0x30, 0x00, 0x02, 0x7B, 0x7D, 0x24, 0x24]
        )
        XCTAssertEqual(
            [UInt8](K900Codec.pack(data, cmdType: K900Codec.CMD_TYPE_STRING, littleEndian: true)),
            [0x23, 0x23, 0x30, 0x02, 0x00, 0x7B, 0x7D, 0x24, 0x24]
        )
    }

    func testPackJsonWrapsInCAndAddsWOnlyForWakeUp() throws {
        for wakeUp in [false, true] {
            let packed = try XCTUnwrap(K900Codec.packJson("{\"type\":\"x\"}", wakeUp: wakeUp, littleEndian: true))
            let bytes = [UInt8](packed)
            XCTAssertEqual(Array(bytes.prefix(3)), [0x23, 0x23, 0x30])
            XCTAssertEqual(Array(bytes.suffix(2)), [0x24, 0x24])
            let length = Int(bytes[3]) | (Int(bytes[4]) << 8)
            XCTAssertEqual(length, bytes.count - 7)
            let body = try XCTUnwrap(
                JSONSerialization.jsonObject(with: Data(bytes[5 ..< 5 + length])) as? [String: Any]
            )
            XCTAssertEqual(body["C"] as? String, "{\"type\":\"x\"}")
            XCTAssertEqual(body["W"] as? Int, wakeUp ? 1 : nil)
        }
    }

    func testJsonInt() {
        let json: [String: Any] = ["a": 3, "b": NSNumber(value: 4.0), "c": "5"]
        XCTAssertEqual(K900Codec.jsonInt(json, "a"), 3)
        XCTAssertEqual(K900Codec.jsonInt(json, "b"), 4)
        XCTAssertNil(K900Codec.jsonInt(json, "c"))
        XCTAssertNil(K900Codec.jsonInt(json, "missing"))
    }

    func testParseBody() {
        XCTAssertEqual(K900Codec.parseBody(["v": 1])?["v"] as? Int, 1)
        XCTAssertEqual(K900Codec.parseBody("{\"v\":2}")?["v"] as? Int, 2)
        XCTAssertNil(K900Codec.parseBody("not json"))
        XCTAssertNil(K900Codec.parseBody(nil))
        XCTAssertNil(K900Codec.parseBody(7))
    }

    func testGestureName() {
        let expected: [Int: String?] = [
            0: "single_tap", 1: "double_tap", 2: "triple_tap", 3: "long_press",
            4: "forward_swipe", 5: "backward_swipe", 6: "up_swipe", 7: "down_swipe",
            8: nil, -1: nil,
        ]
        for (type, name) in expected {
            XCTAssertEqual(K900Codec.gestureName(type), name, "type \(type)")
        }
    }
}
