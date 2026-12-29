import Foundation

enum K900Codec {
    // Protocol constants
    static let CMD_START_CODE: [UInt8] = [0x23, 0x23] // ##
    static let CMD_END_CODE: [UInt8] = [0x24, 0x24] // $$
    static let CMD_TYPE_STRING: UInt8 = 0x30 // String/JSON type
    static let CMD_TYPE_BINARY_MSG: UInt8 = 0x40

    // JSON Field constants
    static let FIELD_C = "C" // Command/Content field
    static let FIELD_V = "V" // Version field
    static let FIELD_B = "B" // Body field

    // Command types
    static let CMD_TYPE_PHOTO: UInt8 = 0x31
    static let CMD_TYPE_VIDEO: UInt8 = 0x32
    static let CMD_TYPE_MUSIC: UInt8 = 0x33
    static let CMD_TYPE_AUDIO: UInt8 = 0x34
    static let CMD_TYPE_DATA: UInt8 = 0x35

    // File transfer constants
    // Negotiated file protocol ceiling. Legacy/GATT transfers remain smaller; 800-byte frames are
    // accepted only after file_payload_v2 negotiation and an open CoC channel.
    static let FILE_PACK_SIZE = 800
    static let LENGTH_FILE_START = 2
    static let LENGTH_FILE_TYPE = 1
    static let LENGTH_FILE_PACKSIZE = 2
    static let LENGTH_FILE_PACKINDEX = 2
    static let LENGTH_FILE_SIZE = 4
    static let LENGTH_FILE_NAME = 16
    static let LENGTH_FILE_FLAG = 2
    static let LENGTH_FILE_VERIFY = 1
    static let LENGTH_FILE_END = 2

    struct FilePacketInfo {
        var fileType: UInt8 = 0
        var packSize: UInt16 = 0
        var packIndex: UInt16 = 0
        var fileSize: UInt32 = 0
        var fileName: String = ""
        var flags: UInt16 = 0
        var data: Data = .init()
        var verifyCode: UInt8 = 0
        var isValid: Bool = false
    }

    static func extractFilePacket(_ protocolData: Data) -> FilePacketInfo? {
        guard protocolData.count >= 31 else {
            return nil
        }

        var info = FilePacketInfo()
        var pos = LENGTH_FILE_START // Skip start code

        // File type
        info.fileType = protocolData[pos]
        pos += LENGTH_FILE_TYPE

        // Pack size (big-endian)
        info.packSize = (UInt16(protocolData[pos]) << 8) | UInt16(protocolData[pos + 1])
        pos += LENGTH_FILE_PACKSIZE

        // Pack index (big-endian)
        info.packIndex = (UInt16(protocolData[pos]) << 8) | UInt16(protocolData[pos + 1])
        pos += LENGTH_FILE_PACKINDEX

        // File size (big-endian)
        info.fileSize =
            (UInt32(protocolData[pos]) << 24) | (UInt32(protocolData[pos + 1]) << 16)
                | (UInt32(protocolData[pos + 2]) << 8) | UInt32(protocolData[pos + 3])
        pos += LENGTH_FILE_SIZE

        // File name
        let nameBytes = protocolData.subdata(in: pos ..< (pos + LENGTH_FILE_NAME))

        // Find null terminator
        var nameLen = 0
        for i in 0 ..< LENGTH_FILE_NAME {
            if nameBytes[i] == 0 { break }
            nameLen += 1
        }

        if let fileName = String(data: nameBytes.subdata(in: 0 ..< nameLen), encoding: .utf8) {
            info.fileName = fileName
        }
        pos += LENGTH_FILE_NAME

        // Flags (big-endian)
        info.flags = (UInt16(protocolData[pos]) << 8) | UInt16(protocolData[pos + 1])
        pos += LENGTH_FILE_FLAG

        // Verify packet has enough data
        let requiredLength = pos + Int(info.packSize) + LENGTH_FILE_VERIFY + LENGTH_FILE_END
        if protocolData.count < requiredLength {
            Bridge.log(
                "K900Codec: File packet too short for data. Need: \(requiredLength), Have: \(protocolData.count), packSize=\(info.packSize), pos=\(pos)"
            )
            return nil
        }

        // Data
        info.data = protocolData.subdata(in: pos ..< (pos + Int(info.packSize)))
        pos += Int(info.packSize)

        // Verify code
        info.verifyCode = protocolData[pos]
        pos += LENGTH_FILE_VERIFY

        // Check end code
        if protocolData[pos] != CMD_END_CODE[0] || protocolData[pos + 1] != CMD_END_CODE[1] {
            return nil
        }

        // Calculate and verify checksum
        var checkSum = 0
        for byte in info.data {
            checkSum += Int(byte)
        }
        let calculatedVerify = UInt8(checkSum & 0xFF)

        info.isValid = (calculatedVerify == info.verifyCode)

        if !info.isValid {
            Bridge.log(
                "K900Codec: File packet checksum failed. Expected: \(String(format: "%02X", info.verifyCode)), Calculated: \(String(format: "%02X", calculatedVerify))"
            )
        } else if shouldLogFilePacket(info) {
            Bridge.log(
                "K900Codec: File packet extracted successfully: index=\(info.packIndex), size=\(info.packSize), fileName=\(info.fileName)"
            )
        }

        return info
    }

    static func shouldLogFilePacket(_ info: FilePacketInfo) -> Bool {
        let totalPackets =
            (Int(info.fileSize) + FILE_PACK_SIZE - 1) / FILE_PACK_SIZE
        return info.packIndex == 0
            || info.packIndex % 32 == 0
            || Int(info.packIndex) >= max(totalPackets - 1, 0)
    }

    /**
     * Heuristically detect the K900 STRING length field's endianness for a received frame. Mirrors
     * the firmware and Android codec: a length is plausible when it is non-zero, within the 512-byte
     * cap, and the full framed command fits inside the buffer; when both fit, prefer the one landing
     * on the trailing `$$`, then the smaller. Returns (length, isLittleEndian) or nil.
     */
    static func detectStringLength(_ bytes: [UInt8]) -> (length: Int, isLe: Bool)? {
        guard bytes.count >= 7 else { return nil }
        let leLen = Int(bytes[3]) | (Int(bytes[4]) << 8)
        let beLen = (Int(bytes[3]) << 8) | Int(bytes[4])

        let leOk = leLen > 0 && leLen <= 512 && leLen + 7 <= bytes.count
        let beOk = beLen > 0 && beLen <= 512 && beLen + 7 <= bytes.count

        func endsWithEndCode(_ end: Int) -> Bool {
            end + 1 < bytes.count && bytes[end] == 0x24 && bytes[end + 1] == 0x24
        }

        if leOk, beOk {
            if endsWithEndCode(5 + leLen) { return (leLen, true) }
            if endsWithEndCode(5 + beLen) { return (beLen, false) }
            return leLen <= beLen ? (leLen, true) : (beLen, false)
        }
        if leOk { return (leLen, true) }
        if beOk { return (beLen, false) }
        return nil
    }

    /**
     * Pack raw byte data with K900 BES2700 protocol format for phone-to-device communication
     * Format: ## + command_type + length(2bytes) + data + $$
     * The length field uses the peer's negotiated endianness.
     */
    static func pack(_ data: Data, cmdType: UInt8, littleEndian: Bool) -> Data {
        let dataLength = data.count

        // Command structure: ## + type + length(2 bytes) + data + $$
        var result = Data(capacity: dataLength + 7) // 2(start) + 1(type) + 2(length) + data + 2(end)

        // Start code ##
        result.append(contentsOf: CMD_START_CODE)

        // Command type
        result.append(cmdType)

        // Length (2 bytes, negotiated endianness)
        if littleEndian {
            result.append(UInt8(dataLength & 0xFF)) // LSB first
            result.append(UInt8((dataLength >> 8) & 0xFF)) // MSB second
        } else {
            result.append(UInt8((dataLength >> 8) & 0xFF)) // MSB first
            result.append(UInt8(dataLength & 0xFF)) // LSB second
        }

        // Copy the data
        result.append(data)

        // End code $$
        result.append(contentsOf: CMD_END_CODE)

        return result
    }

    /**
     * Pack a JSON string for phone-to-K900 device communication
     * 1. Wrap with C-field: {"C": jsonData}, plus "W": 1 to wake the glasses
     * 2. Then pack with BES2700 protocol: ## + type + length + {"C": jsonData} + $$
     */
    static func packJson(_ jsonData: String, wakeUp: Bool, littleEndian: Bool) -> Data? {
        var wrapper: [String: Any] = [FIELD_C: jsonData]
        if wakeUp {
            wrapper["W"] = 1
        }
        guard let wrapped = try? JSONSerialization.data(withJSONObject: wrapper) else { return nil }
        return pack(wrapped, cmdType: CMD_TYPE_STRING, littleEndian: littleEndian)
    }

    /// An integer field of a K900 message, sent as an Int or an NSNumber.
    static func jsonInt(_ json: [String: Any], _ key: String) -> Int? {
        if let v = json[key] as? Int { return v }
        if let n = json[key] as? NSNumber { return n.intValue }
        return nil
    }

    /// Parse K900 `B` field as dictionary or JSON string.
    static func parseBody(_ body: Any?) -> [String: Any]? {
        if let d = body as? [String: Any] { return d }
        if let s = body as? String,
           let data = s.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        {
            return obj
        }
        return nil
    }

    /// The touch_event gesture name of a K900 touchpad gesture type.
    static func gestureName(_ type: Int) -> String? {
        switch type {
        case 0: return "single_tap"
        case 1: return "double_tap"
        case 2: return "triple_tap"
        case 3: return "long_press"
        case 4: return "forward_swipe"
        case 5: return "backward_swipe"
        case 6: return "up_swipe"
        case 7: return "down_swipe"
        default: return nil
        }
    }
}
