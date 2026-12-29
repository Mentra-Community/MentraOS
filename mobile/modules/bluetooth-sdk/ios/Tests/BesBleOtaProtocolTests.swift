@testable import MentraBluetoothSDK
import XCTest

/// The iOS twin of BesBleOtaProtocolTest.kt.
final class BesBleOtaProtocolTests: XCTestCase {
    func testEncodesProtocolQuery() throws {
        XCTAssertEqual(try BesBleOtaProtocol.frame(0x99, Data([0, 0, 0, 1])), Data([0x99, 4, 0, 0, 0, 0, 0, 0, 1]))
    }

    func testAcceptsAWellFormedImageAndRejectsCorruptOnes() throws {
        // Python lzma FORMAT_ALONE for the text "Vela format fixture".
        let block = try XCTUnwrap(Data(base64Encoded: "XQAAgAD//////////wArGUmGISU2rCSCm11Y8ogYFa0bMoa3LD/+8ywA"))
        XCTAssertNoThrow(try BesBleOtaImage.validate(container(block)))

        var badCrc = container(block)
        badCrc[21] ^= 1
        var badProperties = block
        badProperties[0] = 0xFF
        var badSize = block
        badSize.replaceSubrange(5 ..< 9, with: [0, 0, 0x10, 0])
        let invalid = [Data(), Data(count: 64), badCrc, container(block, blockSize: block.count + 1), container(badProperties),
                       container(badSize)]
        for data in invalid {
            XCTAssertThrowsError(try BesBleOtaImage.validate(data))
        }
    }

    private func container(_ block: Data, blockSize: Int? = nil) -> Data {
        let size = UInt32(blockSize ?? block.count)
        var prefix = Data([0xFF, 0xFF, 0xFF, 0xFF])
        prefix += Data([UInt8(size >> 24), UInt8(size >> 16 & 0xFF), UInt8(size >> 8 & 0xFF), UInt8(size & 0xFF)])
        prefix += block + Data("CRC32_OF_IMAGE=0x".utf8)
        return prefix + Data(String(format: "%08X\n", BesBleOtaProtocol.crc(prefix)).utf8)
    }

    func testSendsTwoSegmentsWithoutCheckingVersionAndKeepsApplySeparate() throws {
        let link = TestLink()
        let session = BesBleOtaSession(link: link)
        let image = Data((0 ..< BesBleOtaProtocol.segmentSize + 13).map { UInt8($0 % 251) })
        var confirmed: [Int] = []
        try session.transfer(image) { sent, _ in confirmed.append(sent) }
        XCTAssertEqual(confirmed, [BesBleOtaProtocol.segmentSize, image.count])
        XCTAssertEqual(link.sent, image)
        XCTAssertFalse(link.commands.contains(0x92))
        try session.apply()
        XCTAssertEqual(link.commands, [0x99, 0x97, 0x8E, 0x90, 0x8C, 0x80, 0x86, 0x82, 0x82, 0x88, 0x92])
        XCTAssertNil(link.failure)
    }

    func testStopsWhenTheBesRejectsASegmentCrc() {
        let link = TestLink()
        link.rejectSegment = true
        let session = BesBleOtaSession(link: link)
        XCTAssertThrowsError(try session.transfer(Data(count: 200)) { _, _ in
            XCTFail("Rejected bytes must never count as verified")
        })
        XCTAssertEqual(link.commands.last, 0x82)
    }
}

private final class TestLink: BesBleOtaLink {
    let maxWriteSize = 244
    var sent = Data()
    var commands: [UInt8] = []
    var rejectSegment = false
    var failure: String?
    private var segmentStart = 0

    func writeData(_ payload: Data) throws {
        if payload.count + BesBleOtaProtocol.headerSize > maxWriteSize { failure = "a write is too large" }
        sent += payload
    }

    func exchange(_ command: UInt8, expecting _: UInt8, _ payload: Data, step _: String) throws -> Data {
        commands.append(command)
        switch command {
        case 0x99: return Data([0, 0, 0, 1])
        // Deliberately no version number: only command completion matters.
        case 0x8E: return Data()
        case 0x8C:
            let reply = Data(count: 36)
            return reply + BesBleOtaProtocol.ints(BesBleOtaProtocol.crc(reply))
        case 0x80: return BesBleOtaProtocol.magic() + Data([1, 0, 1, 0, 0xF7, 0])
        case 0x86:
            let ok = payload.count == 92 && BesBleOtaProtocol.leInt(payload) == 88 &&
                payload.subdata(in: 4 ..< 88) == Data(count: 84) &&
                BesBleOtaProtocol.crc(payload, 0 ..< 88) == BesBleOtaProtocol.leInt(payload, 88)
            if !ok { failure = "configuration payload" }
            return Data([1])
        case 0x82:
            if BesBleOtaProtocol.crc(sent, segmentStart ..< sent.count) != BesBleOtaProtocol.leInt(payload, 4) {
                failure = "segment CRC"
            }
            segmentStart = sent.count
            return Data([rejectSegment ? 0 : 1])
        default: return Data([1])
        }
    }
}
