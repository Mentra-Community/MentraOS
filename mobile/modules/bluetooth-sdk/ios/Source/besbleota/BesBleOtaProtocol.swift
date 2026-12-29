import Foundation
import zlib

/// A failed Mentra Live 2 BES update over BLE; `message` is what the app shows.
struct BesBleOtaError: Error, LocalizedError, Sendable {
    let message: String
    var errorDescription: String? { message }
}

@inline(__always)
func besCheck(_ condition: Bool, _ message: @autoclosure () -> String) throws {
    if !condition { throw BesBleOtaError(message: message()) }
}

/// Codec for the BES OTA TLV protocol (mentra_live_2/bes services/ota/bes_ota), as spoken over
/// the BES OTA GATT characteristic. Frames are `[command][little-endian length][payload]`.
/// The iOS twin of the Android SDK's BesBleOtaProtocol.kt: keep the two in step.
enum BesBleOtaProtocol {
    static let headerSize = 5
    static let segmentSize = 16 * 1024
    static let maxFrameSize = 509
    private static let magicValue: UInt32 = 0x4B39_3030

    static func crc(_ data: Data, _ range: Range<Int>? = nil) -> UInt32 {
        let slice = range.map { data.subdata(in: $0) } ?? data
        return slice.withUnsafeBytes { raw -> UInt32 in
            guard let base = raw.bindMemory(to: Bytef.self).baseAddress, !raw.isEmpty else { return 0 }
            return UInt32(zlib.crc32(0, base, uInt(raw.count)))
        }
    }

    static func ints(_ values: UInt32...) -> Data { ints(values) }

    static func ints(_ values: [UInt32]) -> Data {
        var out = Data(capacity: values.count * 4)
        for value in values {
            withUnsafeBytes(of: value.littleEndian) { out.append(contentsOf: $0) }
        }
        return out
    }

    static func leInt(_ bytes: Data, _ offset: Int = 0) -> UInt32 {
        let start = bytes.startIndex + offset
        return (0 ..< 4).reduce(UInt32(0)) { value, index in value | UInt32(bytes[start + index]) << (8 * index) }
    }

    static func frame(_ command: UInt8, _ payload: Data) throws -> Data {
        try besCheck(payload.count <= maxFrameSize - headerSize, "OTA frame payload is too large")
        return Data([command]) + ints(UInt32(payload.count)) + payload
    }

    static func magic() -> Data { ints(magicValue) }
    static func segment(_ image: Data, _ range: Range<Int>) -> Data { ints(magicValue, crc(image, range)) }
    static func start(_ image: Data) -> Data { ints(magicValue, UInt32(image.count), crc(image)) }

    /// A zero resume token asks for a fresh transfer of this image.
    static func freshTransfer() -> Data {
        let tokenAndSize = Data(count: 32) + ints(UInt32(segmentSize))
        return magic() + tokenAndSize + ints(crc(tokenAndSize))
    }

    static func confirmFresh(_ response: Data) throws {
        try besCheck(
            response.count == 40 && leInt(response, 36) == crc(Data(response), 0 ..< 36),
            "Resume reply CRC does not match"
        )
        try besCheck(leInt(response) == 0, "BES did not agree to start from zero; transfer stopped")
    }

    /// No user-data erase, no name or address change, no custom flash destination.
    static func config() -> Data {
        var payload = Data(count: 88)
        payload.replaceSubrange(0 ..< 4, with: ints(88))
        return payload + ints(crc(payload))
    }
}

/// Checks a Mentra Live 2 (Vela, BES2700) `update_ota.bin` before any byte goes to the glasses.
///
/// The container is `0xFFFFFFFF`, then chunks of `[big-endian length][LZMA-alone stream]`, each
/// expanding to 128 KiB (the last one to less), then `CRC32_OF_IMAGE=0x%08X\n` over everything
/// before the hex. The phone checks the framing, every chunk's LZMA header and the trailing CRC.
/// The BES checks every 16 KiB segment's CRC and the whole image before it applies anything.
enum BesBleOtaImage {
    /// 8 MiB Vela flash: the app starts at 0x20000 and the OTA staging area at 0x400000.
    static let maxImageSize = 0x400000 - 0x20000
    private static let chunkSize: UInt64 = 128 * 1024
    private static let lzmaHeaderSize = 13
    private static let crcMarker = Data("CRC32_OF_IMAGE=0x".utf8)

    static func read(_ path: String) throws -> Data {
        let url = path.hasPrefix("file://") ? URL(string: path) ?? URL(fileURLWithPath: path) : URL(fileURLWithPath: path)
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        try besCheck(attributes != nil, "BES OTA file not found: \(url.path)")
        let size = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        try besCheck(size < maxImageSize, "BES OTA file is larger than the firmware partition")
        let data = try Data(contentsOf: url)
        try validate(data)
        return data
    }

    static func validate(_ input: Data) throws {
        let data = Data(input) // zero-based indices
        let hexOffset = data.count - 9
        let markerOffset = hexOffset - crcMarker.count
        try besCheck(
            markerOffset > 4 &&
                data.prefix(4) == Data([0xFF, 0xFF, 0xFF, 0xFF]) &&
                data.subdata(in: markerOffset ..< hexOffset) == crcMarker &&
                data.last == UInt8(ascii: "\n"),
            "Not a Vela BES OTA image (expected update_ota.bin)"
        )
        let hex = String(data: data.subdata(in: hexOffset ..< hexOffset + 8), encoding: .ascii) ?? ""
        let stored = hex.range(of: "^[0-9A-Fa-f]{8}$", options: .regularExpression) != nil ? UInt32(hex, radix: 16) : nil
        try besCheck(stored != nil && stored == BesBleOtaProtocol.crc(data, 0 ..< hexOffset), "BES OTA image CRC32 does not match")

        var position = 4
        var chunks: UInt64 = 0
        while position < markerOffset {
            try besCheck(markerOffset - position >= 4, "BES OTA chunk length is truncated")
            let length = Int(data[position ..< position + 4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
            let start = position + 4
            try besCheck(length > lzmaHeaderSize && length <= markerOffset - start, "BES OTA chunk length is invalid")
            let properties = data[start]
            // Bytes 1-4: dictionary size, any value accepted (a chunk only references itself).
            let declaredSize = (0 ..< 8).reduce(UInt64(0)) { $0 | UInt64(data[start + 5 + $1]) << (8 * UInt64($1)) }
            try besCheck(properties < 9 * 5 * 5, "BES OTA chunk has an invalid LZMA header")
            try besCheck(
                declaredSize == UInt64.max || (1 ... chunkSize).contains(declaredSize),
                "BES OTA chunk has an invalid LZMA size"
            )
            position = start + length
            chunks += 1
            try besCheck(chunks * chunkSize < UInt64(maxImageSize) + chunkSize, "BES OTA image has too many chunks")
        }
    }
}

/// The GATT side of an update: one framed request, one framed reply.
protocol BesBleOtaLink: AnyObject {
    var maxWriteSize: Int { get }
    func exchange(_ command: UInt8, expecting expected: UInt8, _ payload: Data, step: String) throws -> Data
    func writeData(_ payload: Data) throws
}

/// Sends an already validated image. Apply is separate and follows the BES's whole-image check.
final class BesBleOtaSession {
    private let link: BesBleOtaLink

    init(link: BesBleOtaLink) {
        self.link = link
    }

    func transfer(_ input: Data, progress: (_ sent: Int, _ total: Int) -> Void) throws {
        let image = Data(input)
        let protocolVersion = try link.exchange(0x99, expecting: 0x9A, Data([0, 0, 0, 1]), step: "protocol query")
        try besCheck(protocolVersion == Data([0, 0, 0, 1]), "BES OTA protocol version does not match")
        try confirm(0x97, 0x98, Data([1]), "select firmware upgrade")
        // Older firmware lifts NOR flash protection while it handles 0x8e. Its reply carries a
        // version that is deliberately not inspected.
        _ = try link.exchange(0x8E, expecting: 0x8F, BesBleOtaProtocol.magic(), step: "prepare flash")
        try confirm(0x90, 0x91, Data(), "select this side")
        try BesBleOtaProtocol.confirmFresh(
            link.exchange(0x8C, expecting: 0x8D, BesBleOtaProtocol.freshTransfer(), step: "resume point")
        )
        let start = Data(try link.exchange(0x80, expecting: 0x81, BesBleOtaProtocol.start(image), step: "start"))
        try besCheck(start.count == 10 && start.prefix(4) == BesBleOtaProtocol.magic(), "Start reply has an unexpected format")
        let besPacketSize = Int(start[8]) | Int(start[9]) << 8
        let payloadSize = min(240, link.maxWriteSize - BesBleOtaProtocol.headerSize, besPacketSize)
        try besCheck(payloadSize >= 16, "BES OTA packet limit is invalid: \(besPacketSize)")
        try confirm(0x86, 0x87, BesBleOtaProtocol.config(), "configuration")
        var sent = 0
        while sent < image.count {
            let segmentStart = sent
            let end = min(sent + BesBleOtaProtocol.segmentSize, image.count)
            while sent < end {
                let next = min(sent + payloadSize, end)
                try link.writeData(image.subdata(in: sent ..< next))
                sent = next
            }
            try confirm(0x82, 0x83, BesBleOtaProtocol.segment(image, segmentStart ..< sent), "segment CRC at \(sent)")
            progress(sent, image.count)
        }
        try confirm(0x88, 0x84, Data(), "whole-image check")
    }

    func apply() throws {
        try confirm(0x92, 0x93, BesBleOtaProtocol.magic(), "apply")
    }

    private func confirm(_ command: UInt8, _ expected: UInt8, _ data: Data, _ step: String) throws {
        let response = try link.exchange(command, expecting: expected, data, step: step)
        try besCheck(
            response == Data([1]),
            "BES rejected \(step) (\(response.first.map { String($0) } ?? "empty reply"))"
        )
    }
}
