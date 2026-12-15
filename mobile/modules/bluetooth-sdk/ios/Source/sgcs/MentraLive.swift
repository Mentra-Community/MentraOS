//
//  MentraLive.swift
//  AOS
//
//  Created by Matthew Fosse on 7/3/25.
//

//
// MentraLiveManager.swift
// MentraOS_Manager
//
// Converted from MentraLiveSGC.java
//

import Combine
import CoreBluetooth
import Foundation
import ImageIO
import os

// MARK: - Supporting Types

struct MentraLiveDevice {
    let name: String
    let address: String
}

enum MentraLivePendingPairingTarget {
    static func matches(
        connectedName: String,
        connectedIdentifier: String,
        pendingName: String,
        pendingIdentifier: String
    ) -> Bool {
        if !pendingIdentifier.isEmpty {
            return connectedIdentifier.caseInsensitiveCompare(pendingIdentifier) == .orderedSame
        }
        return !pendingName.isEmpty && connectedName == pendingName
    }

    static func shouldRecover(
        isConnected: Bool,
        connectedName: String,
        connectedIdentifier: String,
        pendingName: String,
        pendingIdentifier: String
    ) -> Bool {
        isConnected && matches(
            connectedName: connectedName,
            connectedIdentifier: connectedIdentifier,
            pendingName: pendingName,
            pendingIdentifier: pendingIdentifier
        )
    }
}

// MARK: - BlePhotoUploadService

class BlePhotoUploadService {
    static let TAG = "BlePhotoUploadService"

    /// Callback protocol
    protocol UploadCallback {
        func onSuccess(requestId: String)
        func onError(requestId: String, error: String)
    }

    enum PhotoUploadError: LocalizedError {
        case decodingFailed
        case avifNotSupported
        case uploadFailed(String)
        case invalidData

        var errorDescription: String? {
            switch self {
            case .decodingFailed:
                return "Failed to decode image data"
            case .avifNotSupported:
                return "AVIF format not supported on this iOS version"
            case let .uploadFailed(message):
                return "Upload failed: \(message)"
            case .invalidData:
                return "Invalid image data"
            }
        }
    }

    /**
     * Process image data and upload to webhook
     * - Parameters:
     *   - imageData: Raw image data (AVIF or JPEG)
     *   - requestId: Original request ID for tracking
     *   - webhookUrl: Destination webhook URL
     *   - authToken: Optional authentication token for upload
     *   - callback: Callback for success/error
     */
    static func processAndUploadPhoto(
        imageData: Data,
        requestId: String,
        webhookUrl: String,
        authToken: String?,
        onSuccess: ((String, String) -> Void)? = nil,
        onError: ((String, String) -> Void)? = nil
    ) {
        Task {
            do {
                Bridge.log(
                    "\(TAG): Processing BLE photo for upload. Image size: \(imageData.count) bytes"
                )

                let jpegData = try convertToJpegPreservingExif(imageData: imageData)
                Bridge.log("\(TAG): Converted to JPEG for upload. Size: \(jpegData.count) bytes")

                // Upload to webhook
                let responseBody = try await uploadToWebhook(
                    jpegData: jpegData,
                    requestId: requestId,
                    webhookUrl: webhookUrl,
                    authToken: authToken
                )

                Bridge.log("\(TAG): Photo uploaded successfully for requestId: \(requestId)")
                onSuccess?(requestId, responseBody)

            } catch {
                Bridge.log(
                    "\(TAG): Error processing BLE photo for requestId: \(requestId), error: \(error)"
                )
                onError?(requestId, error.localizedDescription)
            }
        }
    }

    /**
     * Process image data and keep it on the phone as a JPEG file in `directory`.
     * Nothing is uploaded; the caller owns the file from then on.
     * - Parameters:
     *   - imageData: Raw image data (AVIF or JPEG)
     *   - requestId: Original request ID for tracking
     *   - directory: Where the file goes; created when missing
     */
    static func processAndSavePhoto(
        imageData: Data,
        requestId: String,
        directory: URL,
        onSaved: @escaping (String, URL, Int) -> Void,
        onError: @escaping (String, String) -> Void
    ) {
        Task {
            do {
                let jpegData = try convertToJpegPreservingExif(imageData: imageData)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let file = directory.appendingPathComponent("photo_\(UUID().uuidString).jpg")
                try jpegData.write(to: file, options: .atomic)
                Bridge.log(
                    "\(TAG): Saved BLE photo on the phone for requestId: \(requestId) (\(jpegData.count) bytes)"
                )
                onSaved(requestId, file, jpegData.count)
            } catch {
                Bridge.log("\(TAG): Error saving BLE photo for requestId: \(requestId), error: \(error)")
                onError(requestId, error.localizedDescription)
            }
        }
    }

    private static func convertToJpegPreservingExif(imageData: Data) throws -> Data {
        logIncomingImageDiagnostics(imageData: imageData)
        if isJpeg(imageData) {
            Bridge.log(
                "\(TAG): BLE relay pass-through: input already JPEG (\(imageData.count) bytes), skipping decode/re-encode"
            )
            return imageData
        }

        let imuJson = readImuJsonFromImageData(imageData)

        guard let image = decodeImage(imageData: imageData) else {
            throw NSError(
                domain: "BlePhotoUpload",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Failed to decode image data"]
            )
        }

        Bridge.log(
            "\(TAG): Decoded image to bitmap: \(Int(image.size.width))x\(Int(image.size.height))"
        )

        // AVIF sources already went through a lossy pass on the glasses; re-encode
        // at high-but-not-max quality. JPEG fast-path payloads upload as-is.
        guard var jpegData = image.jpegData(compressionQuality: 0.9) else {
            throw NSError(
                domain: "BlePhotoUpload",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "Failed to convert image to JPEG"]
            )
        }

        if let imuJson, !imuJson.isEmpty {
            jpegData = try writeImuJsonToJpegData(jpegData, imuJson: imuJson)
            Bridge.log("\(TAG): Re-attached IMU EXIF UserComment on output JPEG (\(imuJson.count) chars)")
        } else {
            let rawHasExif = containsExifMarker(in: imageData)
            Bridge.log(
                "\(TAG): No IMU from ImageIO (container=\(describeContainer(imageData)), rawHasExifMarker=\(rawHasExif))"
            )
        }

        return jpegData
    }

    private static func logIncomingImageDiagnostics(imageData: Data) {
        Bridge.log(
            "\(TAG): BLE image diagnostics: size=\(imageData.count) bytes, container=\(describeContainer(imageData)), rawHasExifMarker=\(containsExifMarker(in: imageData))"
        )
    }

    private static func isJpeg(_ data: Data) -> Bool {
        let bytes = [UInt8](data.prefix(2))
        return bytes.count >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8
    }

    private static func describeContainer(_ data: Data) -> String {
        let bytes = [UInt8](data.prefix(12))
        if bytes.count >= 2, bytes[0] == 0xFF, bytes[1] == 0xD8 { return "jpeg" }
        if bytes.count >= 12, bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 {
            let brand = String(bytes: bytes[8 ..< 12], encoding: .ascii) ?? "?"
            return "iso_bmff/ftyp=\(brand)"
        }
        return "unknown"
    }

    private static func containsExifMarker(in data: Data) -> Bool {
        let marker: [UInt8] = [0x45, 0x78, 0x69, 0x66, 0, 0]
        let bytes = [UInt8](data)
        guard bytes.count >= marker.count else { return false }
        for i in 0 ... (bytes.count - marker.count) {
            if Array(bytes[i ..< (i + marker.count)]) == marker { return true }
        }
        return false
    }

    private static func readImuJsonFromImageData(_ imageData: Data) -> String? {
        // Primary: ImageIO EXIF (works for JPEG and well-formed AVIF)
        if let source = CGImageSourceCreateWithData(imageData as CFData, nil),
           let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]
        {
            let exif = properties[kCGImagePropertyExifDictionary as String] as? [String: Any]
            let userComment = exif?[kCGImagePropertyExifUserComment as String] as? String
            let tiff = properties[kCGImagePropertyTIFFDictionary as String] as? [String: Any]
            let description = tiff?[kCGImagePropertyTIFFImageDescription as String] as? String
            Bridge.log(
                "\(TAG): ImageIO EXIF UserComment=\(describeExifAttribute(userComment)), ImageDescription=\(describeExifAttribute(description))"
            )
            if let userComment, !userComment.isEmpty { return userComment }
            if let description, !description.isEmpty { return description }
        } else {
            Bridge.log("\(TAG): ImageIO: could not read properties")
        }

        // Fallback: raw TIFF scan for AVIFs where ImageIO doesn't expose the embedded Exif block
        if containsExifMarker(in: imageData) {
            if let tiffResult = readImuJsonFromTiff(imageData) {
                Bridge.log("\(TAG): Read IMU UserComment via TIFF scan (\(tiffResult.count) chars)")
                return tiffResult
            }
        }
        return nil
    }

    /// Scans raw bytes for the {@code Exif\0\0} TIFF header and reads UserComment (0x9286).
    private static func readImuJsonFromTiff(_ data: Data) -> String? {
        let bytes = [UInt8](data)
        let marker: [UInt8] = [0x45, 0x78, 0x69, 0x66, 0, 0]
        var searchFrom = 0
        while searchFrom <= bytes.count - marker.count {
            guard let exifOff = findBytes(marker, in: bytes, from: searchFrom) else { break }
            let tiff = exifOff + 6
            guard tiff + 8 <= bytes.count else { break }
            let littleEndian = bytes[tiff] == 0x49 && bytes[tiff + 1] == 0x49
            let bigEndian = bytes[tiff] == 0x4D && bytes[tiff + 1] == 0x4D
            guard littleEndian || bigEndian else { searchFrom = exifOff + 1; continue }
            let magic = readU16(bytes, at: tiff + 2, le: littleEndian)
            guard magic == 0x002A else { searchFrom = exifOff + 1; continue }
            let ifd0Off = Int(readU32(bytes, at: tiff + 4, le: littleEndian))
            if let result = readTagFromIfd(
                bytes, tiff: tiff, ifdOff: tiff + ifd0Off, tag: 0x9286, le: littleEndian
            ) {
                return result
            }
            searchFrom = exifOff + 1
        }
        return nil
    }

    private static func readTagFromIfd(
        _ bytes: [UInt8], tiff: Int, ifdOff: Int, tag: UInt16, le: Bool
    ) -> String? {
        guard ifdOff + 2 <= bytes.count else { return nil }
        let count = Int(readU16(bytes, at: ifdOff, le: le))
        var off = ifdOff + 2
        for _ in 0 ..< count {
            guard off + 12 <= bytes.count else { break }
            let entryTag = readU16(bytes, at: off, le: le)
            let type = readU16(bytes, at: off + 2, le: le)
            let valueCount = Int(readU32(bytes, at: off + 4, le: le))
            if entryTag == tag {
                let byteLen = valueCount
                let valueOff: Int
                if byteLen > 4 {
                    valueOff = tiff + Int(readU32(bytes, at: off + 8, le: le))
                } else {
                    valueOff = off + 8
                }
                // UserComment starts with 8-byte charset prefix
                let startOff = (tag == 0x9286 && byteLen > 8) ? valueOff + 8 : valueOff
                let len = (tag == 0x9286 && byteLen > 8) ? byteLen - 8 : byteLen
                guard startOff + len <= bytes.count else { return nil }
                return String(bytes: Array(bytes[startOff ..< startOff + len]), encoding: .utf8)?
                    .trimmingCharacters(in: .init(charactersIn: "\0"))
            }
            // Follow Exif IFD pointer
            if entryTag == 0x8769, type == 4 {
                let subOff = tiff + Int(readU32(bytes, at: off + 8, le: le))
                if let r = readTagFromIfd(bytes, tiff: tiff, ifdOff: subOff, tag: tag, le: le) {
                    return r
                }
            }
            off += 12
        }
        return nil
    }

    private static func findBytes(_ needle: [UInt8], in haystack: [UInt8], from: Int) -> Int? {
        guard haystack.count >= needle.count else { return nil }
        for i in from ... (haystack.count - needle.count) {
            if Array(haystack[i ..< i + needle.count]) == needle { return i }
        }
        return nil
    }

    private static func readU16(_ bytes: [UInt8], at off: Int, le: Bool) -> UInt16 {
        let a = UInt16(bytes[off]), b = UInt16(bytes[off + 1])
        return le ? a | (b << 8) : (a << 8) | b
    }

    private static func readU32(_ bytes: [UInt8], at off: Int, le: Bool) -> UInt32 {
        let a = UInt32(bytes[off]), b = UInt32(bytes[off + 1]),
            c = UInt32(bytes[off + 2]), d = UInt32(bytes[off + 3])
        return le ? a | (b << 8) | (c << 16) | (d << 24) : (a << 24) | (b << 16) | (c << 8) | d
    }

    private static func describeExifAttribute(_ value: String?) -> String {
        guard let value else { return "null" }
        if value.isEmpty { return "empty" }
        let preview = value.count > 80 ? String(value.prefix(80)) + "…" : value
        return "len=\(value.count) preview=\"\(preview)\""
    }

    private static func writeImuJsonToJpegData(_ jpegData: Data, imuJson: String) throws -> Data {
        guard let source = CGImageSourceCreateWithData(jpegData as CFData, nil),
              let imageType = CGImageSourceGetType(source),
              let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else {
            throw PhotoUploadError.decodingFailed
        }

        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output, imageType, 1, nil
        ) else {
            throw PhotoUploadError.decodingFailed
        }

        var properties =
            (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]) ?? [:]
        var exif =
            (properties[kCGImagePropertyExifDictionary as String] as? [String: Any]) ?? [:]
        exif[kCGImagePropertyExifUserComment as String] = imuJson
        properties[kCGImagePropertyExifDictionary as String] = exif

        CGImageDestinationAddImage(destination, cgImage, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            throw PhotoUploadError.decodingFailed
        }
        return output as Data
    }

    /**
     * Decode image data (AVIF or JPEG).
     * AVIF arriving from glasses has a TIFF EXIF block appended to {@code mdat}; iOS ImageIO
     * rejects those bytes the same way Android does. Strip the Exif tail before decoding.
     */
    private static func decodeImage(imageData: Data) -> SdkImage? {
        let isAvif = isAvifData(imageData)
        var decodeData = imageData
        if isAvif && containsExifMarker(in: imageData) {
            let stripped = stripAvifExifTail(imageData)
            if stripped.count < imageData.count {
                Bridge.log(
                    "\(TAG): Stripped Exif metadata item for decode: \(imageData.count) -> \(stripped.count) bytes"
                )
                decodeData = stripped
            }
        }

        if let image = SdkImage(data: decodeData) {
            return image
        }

        if isAvif {
            if #available(iOS 16.0, macOS 13.0, *) {
                return SdkImage(data: decodeData)
            } else {
                Bridge.log("\(TAG): AVIF decoding not supported on iOS < 16")
                return nil
            }
        }
        return nil
    }

    private static func isAvifData(_ data: Data) -> Bool {
        let bytes = [UInt8](data.prefix(12))
        return bytes.count >= 12
            && bytes[4] == 0x66 && bytes[5] == 0x74 && bytes[6] == 0x79 && bytes[7] == 0x70
            && bytes[8] == 0x61 && bytes[9] == 0x76 && bytes[10] == 0x69 && bytes[11] == 0x66
    }

    /// Truncates the {@code mdat} box at the {@code Exif\0\0} marker, removing the TIFF EXIF
    /// block that the glasses encoder appends. Returns original data unchanged on any parse error.
    private static func stripAvifExifTail(_ data: Data) -> Data {
        let bytes = [UInt8](data)
        let marker: [UInt8] = [0x45, 0x78, 0x69, 0x66, 0, 0]

        // Find last Exif marker
        var lastExif = -1
        for i in 0 ... (bytes.count - marker.count) {
            if Array(bytes[i ..< i + marker.count]) == marker { lastExif = i }
        }
        guard lastExif >= 0 else { return data }

        // Walk top-level boxes to find mdat
        var off = 0
        while off + 8 <= bytes.count {
            let boxSize = Int(readU32BE(bytes, at: off))
            guard boxSize >= 8, off + boxSize <= bytes.count else { break }
            let boxType = String(bytes: Array(bytes[off + 4 ..< off + 8]), encoding: .ascii) ?? ""
            if boxType == "mdat" {
                let payloadStart = off + 8
                let payloadEnd = off + boxSize
                guard lastExif >= payloadStart, lastExif < payloadEnd else { break }
                let newPayloadLen = lastExif - payloadStart
                guard newPayloadLen > 0 else { break }

                var result = Data()
                // Everything up to mdat header
                result.append(contentsOf: bytes[0 ..< off])
                // New mdat box header with updated size
                let newMdatSize = UInt32(8 + newPayloadLen)
                result.append(UInt8((newMdatSize >> 24) & 0xFF))
                result.append(UInt8((newMdatSize >> 16) & 0xFF))
                result.append(UInt8((newMdatSize >> 8) & 0xFF))
                result.append(UInt8(newMdatSize & 0xFF))
                result.append(contentsOf: [0x6D, 0x64, 0x61, 0x74]) // "mdat"
                result.append(contentsOf: bytes[payloadStart ..< payloadStart + newPayloadLen])
                return result
            }
            off += boxSize
        }
        return data
    }

    private static func readU32BE(_ bytes: [UInt8], at off: Int) -> UInt32 {
        UInt32(bytes[off]) << 24 | UInt32(bytes[off + 1]) << 16
            | UInt32(bytes[off + 2]) << 8 | UInt32(bytes[off + 3])
    }

    private static func uploadToWebhook(
        jpegData: Data,
        requestId: String,
        webhookUrl: String,
        authToken: String?
    ) async throws -> String {
        guard let url = URL(string: webhookUrl) else {
            Bridge.log("LIVE: Invalid webhook URL: \(webhookUrl)")
            throw PhotoUploadError.uploadFailed("Invalid webhook URL")
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 30

        // Add auth header if provided
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }

        // Create multipart form data
        let boundary = UUID().uuidString
        request.setValue(
            "multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type"
        )

        var body = Data()

        // Add requestId field
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append(
            "Content-Disposition: form-data; name=\"requestId\"\r\n\r\n".data(using: .utf8)!
        )
        body.append("\(requestId)\r\n".data(using: .utf8)!)

        // Add source field
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"source\"\r\n\r\n".data(using: .utf8)!)
        body.append("ble_transfer\r\n".data(using: .utf8)!)

        // Add photo field
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append(
            "Content-Disposition: form-data; name=\"photo\"; filename=\"\(requestId).jpg\"\r\n"
                .data(using: .utf8)!
        )
        body.append("Content-Type: image/jpeg\r\n\r\n".data(using: .utf8)!)
        body.append(jpegData)
        body.append("\r\n".data(using: .utf8)!)

        // Close multipart form
        body.append("--\(boundary)--\r\n".data(using: .utf8)!)

        request.httpBody = body

        Bridge.log("LIVE: Uploading photo to webhook: \(webhookUrl)")

        do {
            let (data, response) = try await URLSession.shared.data(for: request)

            guard let httpResponse = response as? HTTPURLResponse else {
                throw PhotoUploadError.uploadFailed("Invalid response")
            }

            if httpResponse.statusCode < 200 || httpResponse.statusCode >= 300 {
                let errorBody = String(data: data, encoding: .utf8) ?? "No response body"
                throw PhotoUploadError.uploadFailed(
                    "Upload failed with code \(httpResponse.statusCode): \(errorBody)"
                )
            }

            Bridge.log("LIVE: Upload successful. Response code: \(httpResponse.statusCode)")
            return String(data: data, encoding: .utf8) ?? ""

        } catch {
            if error is PhotoUploadError {
                throw error
            } else {
                throw PhotoUploadError.uploadFailed(error.localizedDescription)
            }
        }
    }
}

extension Data {
    mutating func append(_ string: String) {
        if let data = string.data(using: .utf8) {
            append(data)
        }
    }
}

enum K900ProtocolUtils {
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
                "K900ProtocolUtils: File packet too short for data. Need: \(requiredLength), Have: \(protocolData.count), packSize=\(info.packSize), pos=\(pos)"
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
                "K900ProtocolUtils: File packet checksum failed. Expected: \(String(format: "%02X", info.verifyCode)), Calculated: \(String(format: "%02X", calculatedVerify))"
            )
        } else if shouldLogFilePacket(info) {
            Bridge.log(
                "K900ProtocolUtils: File packet extracted successfully: index=\(info.packIndex), size=\(info.packSize), fileName=\(info.fileName)"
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
}

private struct BlePhotoTransfer {
    /// A deferred photo's preview, of this size.
    var preview = false
    var previewWidth: Int?
    var previewHeight: Int?
    /// The photo stays on the phone as a file instead of being uploaded.
    var localFile = false
    let bleImgId: String
    let requestId: String
    let webhookUrl: String
    var authToken: String?
    var session: MentraLiveFileTransferSession?
    let phoneStartTime: Date
    var bleTransferStartTime: Date?
    var glassesCompressionDurationMs: Int64 = 0

    init(bleImgId: String, requestId: String, webhookUrl: String) {
        self.bleImgId = bleImgId
        self.requestId = requestId
        self.webhookUrl = webhookUrl
        phoneStartTime = Date()
    }
}

enum BleIncidentLogRelayKind {
    case firmware
    case logcat
}

/// BES bytes kept on the phone until the MTK log for the same report has been uploaded.
private final class HeldBesLog {
    let relay: BleIncidentLogRelayEntry
    let fileName: String
    let data: Data
    let savedAt: TimeInterval
    var uploadStarted = false
    var flush: DispatchWorkItem?

    init(relay: BleIncidentLogRelayEntry, fileName: String, data: Data, savedAt: TimeInterval) {
        self.relay = relay
        self.fileName = fileName
        self.data = data
        self.savedAt = savedAt
    }
}

final class BleIncidentLogRelayEntry {
    let fileBaseKey: String
    let incidentId: String
    let apiBaseUrl: String
    let kind: BleIncidentLogRelayKind
    let reservedAt: TimeInterval
    let tokenOwner: String?
    var session: MentraLiveFileTransferSession?

    init(
        fileBaseKey: String, incidentId: String, apiBaseUrl: String, kind: BleIncidentLogRelayKind,
        reservedAt: TimeInterval, tokenOwner: String?
    ) {
        self.fileBaseKey = fileBaseKey
        self.incidentId = incidentId
        self.apiBaseUrl = apiBaseUrl
        self.kind = kind
        self.reservedAt = reservedAt
        self.tokenOwner = tokenOwner
    }
}

// MARK: - CBCentralManagerDelegate

extension MentraLive: CBCentralManagerDelegate {
    /// CoreBluetooth delivers these callbacks on `bluetoothQueue`; hop back before touching MainActor state.
    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let state = central.state
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            switch state {
            case .poweredOn:
                self.pairFlow("central", "state=powered_on")
                if self.pairingStore.watchesSavedGlasses {
                    self.armPairingPauseTimer()
                    self.startPairingWatchScan(reason: "powered_on")
                } else if !self.automaticConnectBlocked(),
                          let savedDeviceName = UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME),
                          !savedDeviceName.isEmpty
                {
                    self.attachKnownOrScan(savedDeviceName)
                }

            case .poweredOff:
                self.pairFlow("central", "state=powered_off")
                // Powering off ends any scan, the watch scan included, so powered_on can restart it.
                self.isScanning = false
                self.pairingWatchScanActive = false
                self.updateConnectionState(ConnTypes.DISCONNECTED)

            case .unauthorized:
                self.pairFlow("central", "state=unauthorized")
                self.updateConnectionState(ConnTypes.DISCONNECTED)

            case .unsupported:
                self.pairFlow("central", "state=unsupported")
                self.updateConnectionState(ConnTypes.DISCONNECTED)

            default:
                self.pairFlow("central", "state=\(state.rawValue)")
            }
        }
    }

    func handleDiscoveredPeripheral(
        _ peripheral: CBPeripheral,
        advertisementData: [String: Any] = [:],
        rssi: NSNumber? = nil
    ) {
        // The first iOS advertisement often has the name only in the packet, not on
        // CBPeripheral. Dropping that packet hides glasses that are already in pairing mode.
        guard let name = discoveredAdvertisementName(peripheral, advertisementData: advertisementData) else {
            if manualDiscoveryActive, loggedUnnamedDiscoveries.insert(peripheral.identifier).inserted {
                pairFlow("discover", "unnamed id=\(peripheral.identifier.uuidString)")
            }
            return
        }

        // Manufacturer data decides the product. A name-only packet is incomplete: the model ID
        // is in the scan response and may arrive on the next callback.
        let discovery = MentraDiscovery.classify(
            name: name,
            manufacturerData: advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data
        )
        switch discovery.kind {
        case .incomplete, .malformed:
            return
        case .unsupported:
            pairFlow("discover", "name=\(name) unsupported-model-id=\(discovery.modelId ?? -1)")
            Bridge.sendDiscoveredDevice(
                DeviceTypes.UNSUPPORTED,
                name,
                deviceAddress: peripheral.identifier.uuidString,
                rssi: rssi?.intValue,
                pairingMode: false
            )
            return
        case .supported, .legacy:
            discoveredModelIds[peripheral.identifier] = discovery.modelId ?? MentraLivePairingAdvertisement.modelIdLive
        }

        if discovery.kind == .supported || discovery.kind == .legacy {
            let savedDeviceName = UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME)
            let isReconnectTarget = savedDeviceName.map {
                ConnectedDeviceMatcher.sameSavedName(.mentraLive, saved: $0, advertised: name)
            } ?? false
            let discoveredAtMs = Self.monotonicNowMs()
            if advertisesPairingFlag(advertisementData) {
                Self.secureTrailerMemory.recordSecureTrailer(peripheral.identifier, nowMs: discoveredAtMs)
            }
            if !isReconnectTarget && advertisesPairingFlag(advertisementData)
                && !isPairingDiscoverable(advertisementData)
            {
                // Only glasses that can pair now are listed; a closed window drops them.
                unlistNotPairable(name)
                return
            }

            guard let model = discovery.model else { return }
            discoveredModels[name] = model
            let glassType = name == "Xy_A" ? "Standard" : model
            let trailer = parseSecurePairingTrailer(advertisementData)
            // A packet without the trailer from a peripheral that just showed it is a partial
            // advertisement, not legacy firmware. Do not publish it: the scan list would show a
            // secure unit that is not in pairing mode as pairable, with no caption.
            let partialAdvertisement = Self.secureTrailerMemory.isPartialAdvertisement(
                peripheral.identifier,
                secureCapable: trailer.secureCapable,
                nowMs: discoveredAtMs
            )
            Bridge.log(
                trailer.secureCapable
                    ? "Found compatible \(glassType) glasses device: \(name) (pairingMode=\(trailer.pairingMode))"
                    : partialAdvertisement
                    ? "Found compatible \(glassType) glasses device: \(name) (partial advertisement, secure trailer seen recently)"
                    : "Found compatible \(glassType) glasses device: \(name) (legacy firmware, pairable)"
            )

            // Store the peripheral
            discoveredPeripherals[name] = peripheral
            rememberPeripheral(peripheral, name: name)

            if trailer.secureCapable && !trailer.pairingMode {
                unlistNotPairable(name)
            } else if !partialAdvertisement, cacheAdvPairing(
                name,
                // Field firmware has no pairing flag. Treat it as pairable so the
                // new Mentra App can still find old glasses.
                pairingMode: true,
                pairingCode: trailer.pairingCode,
                securePairingCapable: trailer.secureCapable
            ) {
                emitDiscoveredDeviceFromCache(
                    name,
                    identifier: peripheral.identifier.uuidString,
                    rssi: rssi?.intValue
                )
            }

            let isSavedGlasses = savedDeviceName.map {
                ConnectedDeviceMatcher.sameSavedName(.mentraLive, saved: $0, advertised: name)
            } ?? false
            if isSavedGlasses, trailer.secureCapable {
                observeSavedGlassesAdvertisement(trailer)
            }
            if isSavedGlasses, automaticConnectBlocked() {
                // Paused for a pairing window or rejected: observe only. The watch scan keeps
                // reading the advertisement so a cleared pairing flag can end the pause.
                if !pairingWatchScanActive {
                    pairFlow(
                        "discover",
                        "name=\(name) id=\(peripheral.identifier.uuidString) action=wait state=\(pairingStore.describe())"
                    )
                }
                return
            }
            let willConnect = isSavedGlasses
            pairFlow(
                "discover",
                "name=\(name) id=\(peripheral.identifier.uuidString) saved=\(savedDeviceName ?? "-") pairingMode=\(trailer.pairingMode) secure=\(trailer.secureCapable) connect=\(willConnect)"
            )
            if willConnect {
                centralManager?.stopScan()
                isScanning = false
                connectToDevice(peripheral)
            }
        }
    }

    nonisolated func centralManager(
        _: CBCentralManager, didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any], rssi: NSNumber
    ) {
        DispatchQueue.main.async { [weak self] in
            self?.handleDiscoveredPeripheral(peripheral, advertisementData: advertisementData, rssi: rssi)
        }
    }

    nonisolated func centralManager(_: CBCentralManager, didConnect peripheral: CBPeripheral) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let matchesActiveAttempt = self.connectingPeripheral === peripheral
            guard MentraLiveConnectionAttemptPolicy.shouldAcceptDidConnect(
                pairingYieldActive: self.automaticConnectBlocked(),
                matchesActiveAttempt: matchesActiveAttempt
            ) else {
                Bridge.log(
                    "LIVE: Rejecting stale connection callback during pairing yield or after attempt replacement: \(peripheral.identifier)"
                )
                self.stopConnectionTimeout()
                if self.connectingPeripheral === peripheral {
                    self.connectingPeripheral = nil
                }
                if self.connectedPeripheral === peripheral {
                    self.connectedPeripheral = nil
                }
                self.isConnecting = false
                self.centralManager?.cancelPeripheralConnection(peripheral)
                return
            }
            self.pairFlow(
                "gatt_connect",
                "id=\(peripheral.identifier.uuidString) name=\(peripheral.name ?? "-")"
            )
            Self.clearStaleIosBondPrompt()

            self.stopConnectionTimeout()
            // A refusal retry from before this link must not re-arm over it.
            self.reconnectionWorkItem?.cancel()
            self.reconnectionWorkItem = nil
            self.clearPendingReconnectTracking()
            self.isConnecting = false
            self.connectingPeripheral = nil
            self.connectedPeripheral = peripheral
            self.emitConnectedPendingDeviceForPairingScan()

            // Save device name and address for future reconnection
            if let modelId = self.discoveredModelIds[peripheral.identifier] {
                UserDefaults.standard.set(modelId, forKey: self.PREFS_DEVICE_MODEL_ID)
            }
            if let name = peripheral.name {
                UserDefaults.standard.set(name, forKey: PREFS_DEVICE_NAME)
                Bridge.log("Saved device name for future reconnection: \(name)")
                DeviceStore.shared.apply("glasses", "bluetoothName", name)
            }
            // Persist peripheral UUID so DeviceManager can sync it to RN settings
            DeviceStore.shared.apply("bluetooth", "device_address", peripheral.identifier.uuidString)

            // Audio Pairing: Setup Bluetooth audio after BLE connection
            if let deviceName = peripheral.name {
                Bridge.log("BLE connection established, setting up audio...")
                // setupAudioPairing(deviceName: deviceName)
            }

            // Discover services: Mentra Live's, and the BES update service Mentra Live 2 offers.
            peripheral.discoverServices([SERVICE_UUID, BES_UPDATE_SERVICE_UUID])
        }
    }

    #if !os(macOS)
        nonisolated func centralManager(
            _: CBCentralManager, didUpdateANCSAuthorizationFor peripheral: CBPeripheral
        ) {
            DispatchQueue.main.async { [weak self] in
                guard let self, peripheral === self.connectedPeripheral else { return }
                Bridge.log(
                    "LIVE: ANCS authorization updated: \(peripheral.ancsAuthorized ? "authorized" : "not authorized")"
                )
                self.enableAncsRelayIfAuthorized()
            }
        }
    #endif

    nonisolated func centralManager(
        _: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let isCurrent =
                self.connectedPeripheral === peripheral || self.connectingPeripheral === peripheral
            if !isCurrent {
                self.pairFlow("gatt_disconnect", "ignored id=\(peripheral.identifier.uuidString)")
                return
            }
            self.connectingPeripheral = nil
            self.clearPendingReconnectTracking()
            let nsError = error as NSError?
            self.pairFlow(
                "gatt_disconnect",
                "id=\(peripheral.identifier.uuidString) name=\(peripheral.name ?? "-") domain=\(nsError?.domain ?? "-") code=\(nsError?.code ?? 0)"
            )
            Bridge.log(
                "PAIRFLOW: ble_disconnect id=\(peripheral.identifier.uuidString) domain=\(nsError?.domain ?? "none") code=\(nsError?.code ?? 0) killed=\(self.isKilled) explicitPairing=\(self.isExplicitPairingAttempt())"
            )
            Bridge.log("LIVE: Disconnected from GATT server")

            self.isConnecting = false

            self.connectedPeripheral = nil
            self.besUpdateChannel?.onLinkLost()
            self.besUpdateChannel = nil
            self.besUpdateCharacteristic = nil
            self.clearPhysicalReadiness()
            self.sessionConnected = false
            self.glassesSessionId = nil // Fresh BLE session starts with no sid known
            self.streamControlVersion = 0
            self.readinessCompletedThisBleSession = false
            self.updateConnectionState(ConnTypes.DISCONNECTED)
            self.rgbLedAuthorityClaimed = false
            // The glasses reset mic and wear tuning on BLE disconnect, so the
            // next link must be allowed to send them again.
            self.lastSentMicTuningBody = nil
            self.wearTuningQueriedThisLink = false

            self.stopAllTimers()
            self.closeL2capChannels()

            // Clean up characteristics
            let droppedBeforeService = self.rxCharacteristic == nil
            self.txCharacteristic = nil
            self.rxCharacteristic = nil
            let waitingForOwnerCommit = self.awaitingSecurePairingConfirmation
            self.resetSecurePairingSession()

            if self.stopAfterConnectFailure(error, droppedBeforeService: droppedBeforeService) {
                return
            }

            // The system pairing sheet was dismissed, or the bond never finished.
            // Reconnecting would leave the loading screen up with no failure.
            if waitingForOwnerCommit && self.isExplicitPairingAttempt() {
                Bridge.log("LIVE: secure pairing link dropped before owner commit")
                Bridge.sendPairFailureEvent("errors:pairingCouldNotStart")
                return
            }

            if !self.isKilled {
                self.handleReconnection(peripheral)
            }
        }
    }

    nonisolated func centralManager(_: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        let errorDescription = error?.localizedDescription ?? "Unknown error"
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let isCurrent =
                self.connectedPeripheral === peripheral || self.connectingPeripheral === peripheral
            if !isCurrent {
                self.pairFlow("gatt_connect_fail", "ignored id=\(peripheral.identifier.uuidString)")
                return
            }
            self.connectingPeripheral = nil
            let nsError = error as NSError?
            self.pairFlow(
                "gatt_connect_fail",
                "id=\(peripheral.identifier.uuidString) name=\(peripheral.name ?? "-") domain=\(nsError?.domain ?? "-") code=\(nsError?.code ?? 0) \(errorDescription)"
            )

            self.stopConnectionTimeout()
            self.clearPendingReconnectTracking()
            self.isConnecting = false
            self.closeL2capChannels()
            self.connectedPeripheral = nil
            self.updateConnectionState(ConnTypes.DISCONNECTED)

            if self.stopAfterConnectFailure(error) {
                return
            }

            if !self.isKilled {
                self.handleReconnection(peripheral)
            }
        }
    }
}

// MARK: - CBPeripheralDelegate

extension MentraLive: CBPeripheralDelegate {
    nonisolated func peripheral(_: CBPeripheral, didReadRSSI RSSI: NSNumber, error: Error?) {
        let errorDescription = error?.localizedDescription
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.signalStrengthReadInFlight = false
            if let errorDescription {
                Bridge.log("LIVE: Error reading RSSI: \(errorDescription)")
            } else {
                self.updateSignalStrength(Int(truncating: RSSI))
            }
        }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        let errorDescription = error?.localizedDescription
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let errorDescription {
                Bridge.log("LIVE: Error discovering services: \(errorDescription)")
                self.centralManager?.cancelPeripheralConnection(peripheral)
                return
            }

            guard let services = peripheral.services else { return }

            for service in services where service.uuid == BES_UPDATE_SERVICE_UUID {
                peripheral.discoverCharacteristics([BES_UPDATE_CHAR_UUID], for: service)
            }
            for service in services where service.uuid == SERVICE_UUID {
                Bridge.log("LIVE: Found UART service, discovering characteristics...")
                peripheral.discoverCharacteristics(
                    [
                        TX_CHAR_UUID, RX_CHAR_UUID, FILE_READ_UUID, FILE_WRITE_UUID, LC3_READ_UUID,
                        LC3_WRITE_UUID,
                    ], for: service
                )
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?
    ) {
        let errorDescription = error?.localizedDescription
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let errorDescription {
                Bridge.log("LIVE: Error discovering characteristics: \(errorDescription)")
                self.centralManager?.cancelPeripheralConnection(peripheral)
                return
            }

            guard let characteristics = service.characteristics else { return }

            // The BES update service is optional and sets nothing else up.
            if service.uuid == BES_UPDATE_SERVICE_UUID {
                self.besUpdateCharacteristic = characteristics.first { $0.uuid == self.BES_UPDATE_CHAR_UUID }
                return
            }

            for characteristic in characteristics {
                // Log characteristic properties for debugging
                let props = characteristic.properties
                let propsStr = [
                    props.contains(.notify) ? "NOTIFY" : nil,
                    props.contains(.indicate) ? "INDICATE" : nil,
                    props.contains(.read) ? "READ" : nil,
                    props.contains(.write) ? "WRITE" : nil,
                    props.contains(.writeWithoutResponse) ? "WRITE_NO_RESPONSE" : nil,
                ].compactMap { $0 }.joined(separator: " ")
                Bridge.log("📋 Characteristic \(characteristic.uuid): properties=[\(propsStr)]")

                if characteristic.uuid == TX_CHAR_UUID {
                    self.txCharacteristic = characteristic
                    Bridge.log("LIVE: ✅ Found TX characteristic")
                } else if characteristic.uuid == RX_CHAR_UUID {
                    self.rxCharacteristic = characteristic
                    Bridge.log(
                        "LIVE: ✅ Found RX characteristic - hasNotify=\(props.contains(.notify)), hasIndicate=\(props.contains(.indicate))"
                    )
                } else if characteristic.uuid == FILE_READ_UUID {
                    self.fileReadCharacteristic = characteristic
                    Bridge.log("LIVE: 📁 Found FILE_READ characteristic (72FF)!")
                } else if characteristic.uuid == FILE_WRITE_UUID {
                    self.fileWriteCharacteristic = characteristic
                    Bridge.log("LIVE: 📁 Found FILE_WRITE characteristic (73FF)!")
                } else if characteristic.uuid == LC3_READ_UUID {
                    self.lc3ReadCharacteristic = characteristic
                    Bridge.log("LIVE: 🎤 Found LC3_READ characteristic (audio input)!")
                } else if characteristic.uuid == LC3_WRITE_UUID {
                    self.lc3WriteCharacteristic = characteristic
                    Bridge.log("LIVE: 🎤 Found LC3_WRITE characteristic (audio output)!")
                }
            }

            // Check if we have both characteristics
            if self.txCharacteristic != nil, let rx = self.rxCharacteristic {
                self.pairFlow(
                    "gatt_ready",
                    "id=\(peripheral.identifier.uuidString) name=\(peripheral.name ?? "-") mtu=\(max(23, min(peripheral.maximumWriteValueLength(for: .withResponse) + 3, peripheral.maximumWriteValueLength(for: .withoutResponse) + 3)))"
                )
                Bridge.log("LIVE: 🔄 Waiting for glasses SOC to become ready...")

                // Don't set connected=true here - wait for SOC to be ready (fullyBooted=true)
                // DeviceStore handles connected state based on fullyBooted

                // Keep state as connecting until glasses are ready
                self.updateConnectionState(ConnTypes.CONNECTING)

                let withResponseMtu = peripheral.maximumWriteValueLength(for: .withResponse) + 3
                let withoutResponseMtu = peripheral.maximumWriteValueLength(for: .withoutResponse) + 3
                self.currentMtu = max(23, min(withResponseMtu, withoutResponseMtu))
                Bridge.log(
                    "LIVE: Current MTU estimate: withResponse=\(withResponseMtu), withoutResponse=\(withoutResponseMtu), selected=\(self.currentMtu)"
                )

                // Enable notifications on RX characteristic
                peripheral.setNotifyValue(true, for: rx)

                // Enable notifications on file characteristics if available
                if let fileRead = self.fileReadCharacteristic {
                    peripheral.setNotifyValue(true, for: fileRead)
                }

                // Enable notifications on LC3 audio characteristic if device supports it
                if self.supportsLC3Audio, let lc3Read = self.lc3ReadCharacteristic {
                    peripheral.setNotifyValue(true, for: lc3Read)
                    Bridge.log("LIVE: 🎤 Enabled LC3 audio notifications")
                }

                // Authorization may complete before or after service discovery.
                // This covers the former; the central-manager callback covers the latter.
                self.enableAncsRelayIfAuthorized()

                // Start readiness check loop
                self.startSignalStrengthPolling()
                self.startReadinessCheckLoop()
            } else {
                Bridge.log("LIVE: Required BLE characteristics not found")
                if self.txCharacteristic == nil {
                    Bridge.log("LIVE: TX characteristic not found")
                }
                if self.rxCharacteristic == nil {
                    Bridge.log("LIVE: RX characteristic not found")
                }
                self.centralManager?.cancelPeripheralConnection(peripheral)
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral, didOpen channel: CBL2CAPChannel?, error: Error?
    ) {
        let errorDescription = error?.localizedDescription
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let psm = self.l2capOpeningPsm
            self.l2capOpeningPsm = nil
            defer { self.openNextL2capChannel() }

            if let errorDescription {
                Bridge.log(
                    "LIVE: L2CAP \(psm.map { String(format: "0x%02X", $0) } ?? "?"): unavailable, staying on GATT (\(errorDescription))"
                )
                if psm != nil, psm != self.L2CAP_FILE_PSM { self.reopenMessageChannelLater() }
                return
            }
            guard peripheral === self.connectedPeripheral, let channel else {
                Bridge.log("LIVE: L2CAP: open completed for a stale connection")
                return
            }

            if channel.psm == self.L2CAP_FILE_PSM {
                self.attachL2capFileChannel(channel)
            } else {
                self.attachMessageChannel(channel)
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?
    ) {
        guard let token = notificationIngress.capture(peripheral) else { return }
        let uuid = characteristic.uuid
        let data = characteristic.value
        let errorDescription = error?.localizedDescription
        DispatchQueue.main.async { [weak self] in
            guard let self, self.connectedPeripheral === peripheral, self.notificationIngress.current(token) else { return }
            // Bridge.log("LIVE: DEBUG: didUpdateValueFor CALLED - characteristic: \(uuid), dataSize: \(data?.count ?? 0)")
            // Log raw hex for debugging glasses_ready issue
            if let data {
                let hexString = data.prefix(50).map { String(format: "%02X ", $0) }.joined()
                _ = hexString
                // Bridge.log("LIVE: DEBUG: RAW HEX (first 50): \(hexString)")
            }
            if let errorDescription {
                Bridge.log("LIVE: Error updating value for characteristic: \(errorDescription)")
                return
            }

            guard let data else {
                Bridge.log("LIVE: Characteristic value is nil")
                return
            }

            let threadId = Thread.current.hash
            _ = threadId

            // Bridge.log("Thread-\(threadId): 🎉 didUpdateValueFor CALLBACK TRIGGERED! Characteristic: \(uuid)")
            // if uuid == RX_CHAR_UUID {
            //   Bridge.log("Thread-\(threadId): 🎯 RECEIVED DATA ON RX CHARACTERISTIC (Peripheral's TX)")
            // } else if uuid == TX_CHAR_UUID {
            //   Bridge.log("Thread-\(threadId): 🎯 RECEIVED DATA ON TX CHARACTERISTIC (Peripheral's RX)")
            // }
            // Bridge.log("Thread-\(threadId): 🔍 Processing received data - \(data.count) bytes")

            if uuid == BES_UPDATE_CHAR_UUID {
                self.besUpdateChannel?.onNotification(data)
                return
            }

            // Handle LC3 audio data separately (dedicated characteristic for LC3-capable devices)
            if uuid == LC3_READ_UUID && self.supportsLC3Audio {
                // Bridge.log("LIVE: Received data on LC3_READ characteristic (audio input)")
                self.processLc3AudioPacket(data)
                return
            }

            // Handle regular data (JSON messages, file transfers, etc.)
            self.receiveBleNotification(data, token: token)
        }
    }

    nonisolated func peripheral(_: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        let errorDescription = error?.localizedDescription
        let uuid = characteristic.uuid
        DispatchQueue.main.async { [weak self] in
            if uuid == self?.BES_UPDATE_CHAR_UUID {
                self?.besUpdateChannel?.onWritten(errorDescription.map { BesUpdateChannelError(message: $0) })
                return
            }
            if let errorDescription {
                Bridge.log("LIVE: Error writing characteristic: \(errorDescription)")
                self?.logBleWriteTrace("write_callback", self?.pending?.trace, extra: [
                    "success": false,
                    "errorMessage": errorDescription,
                ])
            } else {
                Bridge.log("LIVE: Characteristic write successful")
            }
        }
    }

    nonisolated func peripheral(
        _: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        let uuid = characteristic.uuid
        let isNotifying = characteristic.isNotifying
        let errorDescription = error?.localizedDescription
        let notifyError = error
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if uuid == self.BES_UPDATE_CHAR_UUID {
                self.besUpdateChannel?.onSubscribed(errorDescription.map { BesUpdateChannelError(message: $0) })
                return
            }
            if let errorDescription {
                Bridge.log("LIVE: Error updating notification state: \(errorDescription)")
                // Insufficient authentication/encryption on the RX subscribe is the glasses
                // refusing this phone's keys.
                if uuid == self.RX_CHAR_UUID, Self.isPairingAuthFailure(notifyError),
                   self.recordAuthRejection(reason: "ios_notify_auth_\((notifyError as NSError?)?.code ?? 0)")
                {
                    return
                }
            } else {
                Bridge.log("Notification state updated for \(uuid): \(isNotifying ? "ON" : "OFF")")

                if uuid == self.RX_CHAR_UUID, isNotifying {
                    Bridge.log("LIVE: 🔔 Ready to receive data via notifications")
                    self.enableAncsRelayIfAuthorized()
                    self.openMessageChannel()
                    self.sendPairingSessionMessages(reason: "gatt_ready")
                }
            }
        }
    }

    nonisolated func peripheralDidUpdateRSSI(_ peripheral: CBPeripheral, error: Error?) {
        let errorDescription = error?.localizedDescription
        DispatchQueue.main.async {
            if let errorDescription {
                Bridge.log("LIVE: Error reading RSSI: \(errorDescription)")
            } else {
                Bridge.log("LIVE: RSSI: \(peripheral.readRSSI())")
            }
        }
    }
}

enum MentraLiveError: Error {
    case bluetoothNotAvailable
    case bluetoothNotPowered
    case connectionTimeout
    case missingCharacteristics
    case missingPermissions
}

enum MentraLiveConnectionState {
    case disconnected
    case connecting
    case connected
}

enum MentraLiveConnectionOptions {
    /// `enableTransportBridging` asks iOS to bring up the Classic profiles (A2DP/HFP)
    /// after the BLE link is up (CBConnectPeripheralOptionEnableTransportBridgingKey,
    /// iOS 13+). The product default is on; this helper still omits the key unless
    /// the caller passes true.
    static func coreBluetoothOptions(
        requiresAncs: Bool,
        enableTransportBridging: Bool = false
    ) -> [String: Any]? {
        #if os(macOS)
            return nil
        #else
            var options = [String: Any]()
            if requiresAncs {
                options[CBConnectPeripheralOptionRequiresANCS] = true
            }
            if enableTransportBridging {
                options[CBConnectPeripheralOptionEnableTransportBridgingKey] = true
            }
            return options.isEmpty ? nil : options
        #endif
    }
}

/// Type aliases for compatibility
typealias JSONObject = [String: Any]

// MARK: - Main Manager Class

/// Captures CoreBluetooth callback provenance before its MainActor hop.
final class MentraLiveNotificationIngress: @unchecked Sendable {
    struct Token: Equatable { let source: ObjectIdentifier; let epoch: UInt64 }
    private let lock = NSLock()
    private var epoch: UInt64 = 0
    private var source: ObjectIdentifier?
    func begin(_ peer: AnyObject?) -> Token? {
        lock.lock(); defer { lock.unlock() }
        epoch &+= 1
        source = peer.map(ObjectIdentifier.init)
        return source.map { Token(source: $0, epoch: epoch) }
    }

    func capture(_ peer: AnyObject) -> Token? {
        lock.lock(); defer { lock.unlock() }
        guard source == ObjectIdentifier(peer) else { return nil }
        return Token(source: ObjectIdentifier(peer), epoch: epoch)
    }

    func current(_ token: Token) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return source == token.source && epoch == token.epoch
    }
}

@MainActor
class MentraLive: NSObject, SGCManager {
    // Feature Flags
    // BLOCK_AUDIO_DUPLEX: When true, suspends LC3 mic while phone is playing audio via A2DP
    // to avoid overloading the MCU. Set to false to allow simultaneous A2DP + LC3 mic.
    private let BLOCK_AUDIO_DUPLEX = false
    private static let voiceActivityDetectionSwitchType = 8
    private static let loudnessGateSwitchType = 10
    private static let autoPowerOffSwitchType = 11
    private func pairingAdvertisement(
        _ advertisementData: [String: Any]
    ) -> MentraLivePairingAdvertisement? {
        MentraLivePairingAdvertisement.parse(
            coreBluetoothManufacturerData:
            advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data
        )
    }

    private func isPairingDiscoverable(_ advertisementData: [String: Any]) -> Bool {
        pairingAdvertisement(advertisementData)?.pairingMode == true
    }

    private struct SecurePairingTrailer {
        let pairingMode: Bool
        let pairingCode: String?
        let secureCapable: Bool
        let pairingGeneration: Int?
        let ownerChanged: Bool
    }

    private func parseSecurePairingTrailer(_ advertisementData: [String: Any]) -> SecurePairingTrailer {
        guard let advertisement = pairingAdvertisement(advertisementData) else {
            return SecurePairingTrailer(
                pairingMode: false, pairingCode: nil, secureCapable: false, pairingGeneration: nil,
                ownerChanged: false
            )
        }
        return SecurePairingTrailer(
            pairingMode: advertisement.pairingMode,
            pairingCode: advertisement.pairingCode,
            secureCapable: true,
            pairingGeneration: advertisement.pairingGeneration,
            ownerChanged: advertisement.ownerChanged
        )
    }

    private func advertisesPairingFlag(_ advertisementData: [String: Any]) -> Bool {
        pairingAdvertisement(advertisementData) != nil
    }

    private nonisolated let notificationIngress = MentraLiveNotificationIngress()
    private var receivingNotification: MentraLiveNotificationIngress.Token?
    private var wifiAdbPeerIdentity: (mac: String, token: MentraLiveNotificationIngress.Token)?
    private final class WifiAdbAdmission {
        let identity: (mac: String, token: MentraLiveNotificationIngress.Token)
        let wireEpoch: Int
        var queued = 0
        var refused = false
        init(identity: (mac: String, token: MentraLiveNotificationIngress.Token), wireEpoch: Int) {
            self.identity = identity; self.wireEpoch = wireEpoch
        }
    }

    private var wifiAdbAdmission: WifiAdbAdmission?
    var connectionState: String = ConnTypes.DISCONNECTED

    /// Mirrors Android `updateConnectionState` — RN home reads `glasses.connectionState` for reconnecting UI.
    private func updateConnectionState(_ state: String) {
        if state == ConnTypes.DISCONNECTED {
            versionInfoRequestSession = nil
            endBleNotificationSession()
            // Device identity is session-bound. Clear it on disconnect so a previous pair's
            // identifiers cannot be associated with the next connection. Connect must NOT clear
            // them: DeviceManager.disconnect already wipes them before any new connection, and
            // clearing on CONNECTED would wipe still-valid identity mid-session when a same-link
            // glasses_ready (e.g. ASG restart) re-publishes CONNECTED (iOS has no equal-state early
            // return, unlike Android).
            DeviceStore.shared.apply("glasses", "serialNumber", "")
            DeviceStore.shared.apply("glasses", "bluetoothMacAddress", "")
            DeviceStore.shared.apply("glasses", "wifiMacAddress", "")
            // The ASG client's capabilities belong to these glasses while any link still reaches
            // them: Bluetooth dropping alone leaves Wi-Fi, and its photos, working.
            if !GlassesTransport.shared.routes(Nodes.asg).contains(where: { $0 != GlassesTransport.bluetooth }) {
                DeviceStore.shared.apply("glasses", "hotspotOtaVersion", 0)
                DeviceStore.shared.remove("glasses", "deferredPhotosVersion")
            }
        }
        connectionState = state
        pairFlow(
            "conn_state",
            "state=\(state) gatt=\(txCharacteristic != nil) connecting=\(isConnecting) killed=\(isKilled) scanning=\(isScanning) id=\(connectedPeripheral?.identifier.uuidString ?? connectingPeripheral?.identifier.uuidString ?? "-") name=\(connectedPeripheral?.name ?? connectingPeripheral?.name ?? "-")"
        )
        DeviceStore.shared.apply("glasses", "connectionState", state)
        updateOwnLink()
        // Drop OTA caches when fully disconnected — avoids leaking session/step state from
        // a previous pairing into the next one (would otherwise surface as wrong overall_percent
        // or stale lastBesOtaProgress on the next OTA).
        if state == ConnTypes.DISCONNECTED {
            resetPendingAckState(reason: "BLE session ended")
            resetWireNegotiationState()
            resetReadinessExchange()
            resetAncsRelayState()
            // Queued writes are session-bound: transmitting them into the NEXT session
            // (e.g. a stale handshake whose reply activates v2 before the new session
            // negotiated) is the bug class this clear removes.
            commandQueue.removeAll()
            failQueuedDeliveries()
            stopSignalStrengthPolling()
            DeviceStore.shared.apply("glasses", "signalStrength", -1)
            DeviceStore.shared.apply("glasses", "signalStrengthUpdatedAt", 0)
            resetOtaCache()
            endAudioSetupSession()
        }
    }

    func setDashboardPosition(_: Int, _: Int) {}
    func setSilentMode(_: Bool) {}
    func exit() {}
    func showDashboard() {}
    func displayBitmap(base64ImageData _: String, x _: Int32? = nil, y _: Int32? = nil, width _: Int32? = nil, height _: Int32? = nil) async -> Bool {
        return true
    }

    func sendDoubleTextWall(_: String, _: String) async {}
    func setHeadUpAngle(_: Int) {}
    func getBatteryStatus() {}
    func setBrightness(_: Int, autoMode _: Bool) {}
    func clearDisplay() {}
    func sendText(_ text: String) async {
        await sendTextWall(text)
    }

    func sendTextWall(_: String) async {}
    func ping() {
        Bridge.log("LIVE: ping()")
        keepAwake()
    }

    func connectController() {}
    func disconnectController() {}

    func dbg1() {}
    func dbg2() {}

    /// Clear the saved device name so the pairing filter is not bypassed on rescan.
    static func clearSavedPeripheral() {
        secureTrailerMemory.clear()
        UserDefaults.standard.removeObject(forKey: prefsDeviceName)
        UserDefaults.standard.removeObject(forKey: prefsDeviceModelId)
        UserDefaults.standard.removeObject(forKey: prefsPeripheralIds)
    }

    func forget() {
        Bridge.log("LIVE: Forgetting Mentra Live glasses")
        // The saved model may be all that names the glasses after a saved-peripheral reconnect,
        // so read it before clearing it.
        let live2 = isMentraLive2
        GlassesTransport.shared.peer(nil)
        Self.clearSavedPeripheral()
        pairFlow("forget", "cleared_saved_peripheral")

        // Stop scanning first
        if isScanning {
            stopScan()
            emitStopScanEvent()
        }

        // Then do full cleanup after the unpair write can leave GATT.
        if live2 {
            _ = sendLive2(Nodes.bes, .unpair, [:])
        } else {
            sendJson(["type": "unpair"], wakeUp: true, requireAck: false)
        }
        unpairFlushWorkItem?.cancel()
        unpairFlushPending = true
        let work = DispatchWorkItem { [self] in
            self.unpairFlushPending = false
            self.unpairFlushWorkItem = nil
            self.destroy()
        }
        unpairFlushWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
    }

    var type = "Mentra Live"
    var hasMic = true
    var publishesAudioSetup: Bool {
        true
    }

    func setMicEnabled(_ enabled: Bool) {
        Bridge.log("LIVE: 🎤 Microphone state change requested: \(enabled)")
        DeviceStore.shared.apply("glasses", "micEnabled", enabled)

        // Only enable if device supports LC3 audio
        guard supportsLC3Audio else {
            Bridge.log("LIVE: Device does not support LC3 audio, ignoring mic enable request")
            return
        }

        // Update shouldUseGlassesMic based on enabled state
        shouldUseGlassesMic = enabled

        // Update the intent state for the suspend/resume state machine
        micIntentEnabled = enabled

        if enabled {
            // User wants mic ON
            // Check if we should suspend due to phone audio (only if BLOCK_AUDIO_DUPLEX is enabled)
            if BLOCK_AUDIO_DUPLEX, let monitor = phoneAudioMonitor, monitor.isPlaying() {
                // Phone is currently playing audio - don't start mic yet, mark as suspended
                micSuspendedForAudio = true
                Bridge.log(
                    "LIVE: 🎤 Mic requested but phone audio is playing - suspending until audio stops"
                )
            } else {
                // Safe to start mic
                micSuspendedForAudio = false
                Bridge.log("LIVE: 🎤 Microphone enabled, starting audio input handling")
                startMicBeat()
            }
        } else {
            // User wants mic OFF - clear suspended state and stop
            micSuspendedForAudio = false
            Bridge.log("LIVE: 🎤 Microphone disabled, stopping audio input handling")
            stopMicBeat()
        }
    }

    func sortMicRanking(list: [String]) -> [String] {
        return list
    }

    // BLE UUIDs
    private let SERVICE_UUID = CBUUID(string: "00004860-0000-1000-8000-00805f9b34fb")
    private let RX_CHAR_UUID = CBUUID(string: "000070FF-0000-1000-8000-00805f9b34fb") // Central receives on peripheral's TX
    private let TX_CHAR_UUID = CBUUID(string: "000071FF-0000-1000-8000-00805f9b34fb") // Central transmits on peripheral's RX
    private let FILE_READ_UUID = CBUUID(string: "000072FF-0000-1000-8000-00805f9b34fb")
    private let FILE_WRITE_UUID = CBUUID(string: "000073FF-0000-1000-8000-00805f9b34fb")
    private let L2CAP_FILE_PSM: CBL2CAPPSM = 0x00C9
    /// Mentra Live 2's message channel, which the phone opens as soon as GATT is ready: each
    /// message is [length u16 LE][envelope] in the channel's byte stream (`MessageFraming`), to the
    /// BES or through it to the ASG client. It is the only way Mentra Live 2's messages go; Mentra
    /// Live keeps GATT, unchanged.
    private let L2CAP_MESSAGE_PSM: CBL2CAPPSM = 0x00CB

    // LC3 Audio UUIDs (for K901+ devices with microphone support)
    private let LC3_READ_UUID = CBUUID(string: "6E400002-B5A3-F393-E0A9-E50E24DCCA9E")
    private let LC3_WRITE_UUID = CBUUID(string: "6E400003-B5A3-F393-E0A9-E50E24DCCA9E")
    // The BES's own update service: the BES update channel, which ends at the BES.
    private let BES_UPDATE_SERVICE_UUID = CBUUID(string: "66666666-6666-6666-6666-666666666666")
    private let BES_UPDATE_CHAR_UUID = CBUUID(string: "77777777-7777-7777-7777-777777777777")

    private let FILE_SAVE_DIR = "MentraLive_Images"

    // NEW: File transfer properties
    private var fileReadCharacteristic: CBCharacteristic?
    private var fileWriteCharacteristic: CBCharacteristic?
    private var activeFileTransfers = [String: MentraLiveFileTransferSession]()
    private var blePhotoTransfers = [String: BlePhotoTransfer]()
    private var lastBleImgNumber = 0
    private let bleImgIdLock = NSLock()

    /// A Bluetooth image ID no other transfer of this process has: the clock's milliseconds, or one
    /// past the last ID when two requests fall in the same millisecond (a burst, concurrent fetches).
    private func nextBleImgId() -> String {
        bleImgIdLock.lock()
        defer { bleImgIdLock.unlock() }
        lastBleImgNumber = max(Int(Date().timeIntervalSince1970 * 1000), lastBleImgNumber + 1)
        return "I" + String(format: "%09d", lastBleImgNumber % 100_000_000)
    }

    private(set) var bleIncidentLogRelays = [String: BleIncidentLogRelayEntry]()
    /// BES bytes kept on the phone until the MTK log for the same report has been uploaded.
    private var heldBesLogs = [String: HeldBesLog]()
    /// The BES file arrives first. Hold it this long so the MTK log can be uploaded before it.
    var besHoldSeconds: TimeInterval = 30
    /// A link lost mid-transfer leaves the MTK file incomplete with no terminal event, so stop
    /// waiting after the glasses' own 120 s limit on that transfer.
    var besMtkWaitMaxSeconds: TimeInterval = 150
    /// The glasses delete a BES incident once they receive transfer_complete, so the phone owns
    /// the only copy afterward. Retry the Cloud POST on this cadence until it is confirmed,
    /// surviving a connectivity outage or process death.
    var besRetrySeconds: TimeInterval = 60
    /// Files with a resume attempt or retry pending, so a reconnect doesn't start a second one.
    private var resumingBesFiles = Set<String>()
    /// Durable store for held BES logs whose Cloud upload has not yet been confirmed.
    private let besHeldDirName = "MentraLive_HeldBes"
    // Longer than the glasses' bounded relay of one report (BES logs, two file transfers, the
    // phone POST), so an unreleased name cannot be reused while its report is in flight.
    static let incidentRelayOwnershipSeconds: TimeInterval = 600
    var incidentRelayClock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    private var l2capFileChannel: MentraLiveL2capChannel?
    private var l2capFileChannelId: UUID?
    /// Mentra Live 2's message channel, while the BES offers it; nil on Mentra Live.
    private var messageChannel: MentraLiveL2capChannel? {
        didSet { transportBluetoothLink.use(messageChannel, max: Envelope.maxBytes) }
    }

    private var messageChannelId: UUID?
    /// When the message channel opens again after the glasses close it.
    private var messageChannelReopen = MessageChannelReopen()
    /// CoreBluetooth's didOpen doesn't say which PSM failed, so one channel opens at a time.
    private var l2capOpeningPsm: CBL2CAPPSM?
    /// Numbers the delivery ids of Mentra Live 2 messages.
    private var channelMessageCounter = 0
    private var l2capPendingPsms: [CBL2CAPPSM] = []
    private var rgbLedAuthorityClaimed = false

    // LC3 Audio properties
    private var lc3ReadCharacteristic: CBCharacteristic?
    private var lc3WriteCharacteristic: CBCharacteristic?
    private var supportsLC3Audio = true
    private let LC3_FRAME_SIZE = 40 // bytes per LC3 frame
    private let MICBEAT_INTERVAL_MS: TimeInterval = 30 * 60 // 30 minutes in seconds
    private var micBeatTimer: Timer?
    private var micBeatCount = 0
    private var shouldUseGlassesMic = false

    // LC3 Mic suspend/resume state machine for A2DP conflict avoidance
    // When phone plays audio via A2DP while LC3 mic is active, it overloads the MCU
    // So we temporarily suspend the LC3 mic during phone audio playback
    private var micIntentEnabled = false // User/system WANTS mic enabled
    private var micSuspendedForAudio = false // Mic temporarily suspended due to phone audio
    var isMicSuspendedForAudio: Bool {
        micSuspendedForAudio
    }

    private var phoneAudioMonitor: PhoneAudioMonitor?

    // Timing Constants
    /// The one wait in reconnecting, after the glasses refused this phone: the owner-rejection
    /// streak counts refusals at most once per 2 s and needs them over 45 s, so refusals retried
    /// at once would loop without ever standing down. Mirrors Android `RECONNECT_RETRY_MS`.
    private let REFUSED_RETRY_SECONDS: TimeInterval = 5
    private let KEEP_ALIVE_INTERVAL_MS: UInt64 = 5_000_000_000 // 5 seconds
    private let CONNECTION_TIMEOUT_MS: UInt64 = 100_000_000_000 // 100 seconds
    private let HEARTBEAT_INTERVAL_MS: TimeInterval = 30.0 // 30 seconds
    private let BES_OTA_HEARTBEAT_LEASE_SEC: TimeInterval = 120.0
    private let BATTERY_REQUEST_EVERY_N_HEARTBEATS = 10
    private let SIGNAL_STRENGTH_READ_INTERVAL_MS: TimeInterval = 10.0
    private let MIN_SEND_DELAY_MS: UInt64 = 160_000_000 // 160ms in nanoseconds
    private let READINESS_CHECK_INTERVAL_MS: TimeInterval = 2.5 // 2.5 seconds
    private let SIGNIFICANT_BLE_TRACE_DELAY_MS: TimeInterval = 250
    private let SIGNIFICANT_BLE_TRACE_QUEUE_SIZE = 5

    /// Device Settings Keys
    private static let prefsDeviceName = "MentraLiveLastConnectedDeviceName"
    private static let prefsPeripheralIds = "MentraLivePeripheralIds"
    private let PREFS_DEVICE_NAME = MentraLive.prefsDeviceName
    /// The model ID the last connected glasses advertised.
    private static let prefsDeviceModelId = "MentraLiveLastConnectedModelId"
    private let PREFS_DEVICE_MODEL_ID = MentraLive.prefsDeviceModelId
    private let PREFS_PERIPHERAL_IDS = MentraLive.prefsPeripheralIds

    // MARK: - Properties

    @objc static func requiresMainQueueSetup() -> Bool {
        true
    }

    /// BLE Properties
    private var centralManager: CBCentralManager?

    private var connectedPeripheral: CBPeripheral? {
        didSet {
            _ = beginBleNotificationSession(source: connectedPeripheral)
            updateBesUpdateAvailable()
        }
    }

    private var besUpdateCharacteristic: CBCharacteristic? {
        didSet { updateBesUpdateAvailable() }
    }

    /// `besUpdateAvailable`, readable off the main actor by the transport's BES update link.
    private nonisolated let besUpdateReady = LockedValue(false)
    /// The open BES update channel, which this link routes its callbacks to.
    private var besUpdateChannel: MentraLiveBesUpdateChannel?

    /// The BES update channel: the BES's own update service on this link. One at a time; the
    /// caller opens it (`open()` blocks) and closes it off the main thread.
    /// Whether the BES update channel can open now: glasses connected that offer it. Any thread.
    nonisolated var besUpdateAvailable: Bool {
        besUpdateReady.get()
    }

    private func updateBesUpdateAvailable() {
        let available = connectedPeripheral != nil && besUpdateCharacteristic != nil
        besUpdateReady.swap(available)
    }

    func attachBesUpdateChannel() throws -> MentraLiveBesUpdateChannel {
        guard let peripheral = connectedPeripheral else {
            throw BesUpdateChannelError(message: "No Mentra Live glasses are connected")
        }
        guard let characteristic = besUpdateCharacteristic else {
            throw BesUpdateChannelError(message: "These glasses do not offer the BES update service (6666/7777)")
        }
        guard besUpdateChannel == nil else {
            throw BesUpdateChannelError(message: "The BES update channel is already open")
        }
        // An acknowledged single write is ATT MTU - 3, as an unacknowledged one is; a larger one
        // would become a long write.
        let channel = MentraLiveBesUpdateChannel(
            gatt: MentraLiveBesUpdateGatt(live: self, peripheral: peripheral, characteristic: characteristic),
            maxWriteSize: peripheral.maximumWriteValueLength(for: .withoutResponse)
        )
        besUpdateChannel = channel
        return channel
    }

    fileprivate func releaseBesUpdateChannel(_ channel: MentraLiveBesUpdateChannel) {
        if besUpdateChannel === channel { besUpdateChannel = nil }
    }

    /// Peripheral for the in-flight connect; used to ignore stale disconnect/fail callbacks.
    private var connectingPeripheral: CBPeripheral?
    private var txCharacteristic: CBCharacteristic?
    private var rxCharacteristic: CBCharacteristic?
    private let bes2700MtuLimit = 509
    private var currentMtu: Int = 23 // Default BLE MTU

    // State Tracking
    private var isScanning = false
    private var manualDiscoveryActive = false
    private var isConnecting = false
    private var isKilled = false
    /// Pairing protocol this phone speaks (`phone_hello.pairing_protocol`). The glasses send
    /// window notices only to phones that announced protocol 4 or later.
    static let pairingProtocolVersion = 4
    /// Pause, takeover and rejection state for the saved glasses. Outlives this manager.
    private let pairingStore = MentraLivePairingStateStore.shared
    /// Ends the pairing-mode pause at its deadline.
    private var pairingPauseWorkItem: DispatchWorkItem?
    /// The running scan is the duplicate-reporting watch scan, not a connect scan.
    private var pairingWatchScanActive = false
    private var phoneHelloSentThisSession = false
    private var pairSelectSentThisSession = false
    /// `pairing_info` arrived on this BLE session, so the glasses run secure firmware.
    private var pairingInfoSeenThisSession = false
    /// `pairing_info.auto_audio` on this BLE session. Old firmware never sends it.
    private var pairingInfoAutoAudio = false
    /// Peripherals that advertised the secure-pairing trailer in the last few seconds.
    /// CoreBluetooth sometimes reports an advertisement without the manufacturer data that
    /// carries the trailer, so a packet without it right after one with it is partial, not
    /// legacy firmware. Nothing is persisted: glasses rolled back to legacy firmware must list
    /// as legacy again.
    private static var secureTrailerMemory = MentraLiveSecureTrailerMemory()
    /// Retired persisted name set that hid rolled-back glasses for good. Removed on startup.
    private static let retiredSecurePairingNamesKey = "mentra_live_secure_pairing_names"
    /// glasses_ready arrived for a secure pairing target before pairing_info confirmed the bond.
    private var awaitingSecurePairingConfirmation = false
    /// pairing_info from secure firmware arrived on this BLE session.
    private var securePairingConfirmed = false
    private var securePairingWaitWorkItem: DispatchWorkItem?
    /// glasses_ready arrived for an explicit pair whose capability is unknown; waiting for
    /// pairing_info to tell secure from legacy firmware.
    private var awaitingPairingInfoForUnknownCapability = false
    private var unknownCapabilityWaitWorkItem: DispatchWorkItem?
    /// Marks the saved glasses as legacy firmware when a ready session gets no pairing_info.
    private var secureFirmwareRefreshWorkItem: DispatchWorkItem?
    /// Internal so tests can shorten the waits.
    var unknownCapabilityPairingInfoWaitMs = MentraLiveConnectionAttemptPolicy.unknownCapabilityPairingInfoWaitMs
    var secureFirmwareRefreshMs = MentraLiveConnectionAttemptPolicy.secureFirmwareRefreshMs
    /// `GlassesStatus.audioSetup` for this driver (see `GlassesAudioSetupPolicy`).
    private var audioSetup = GlassesAudioSetupTracker()
    private var audioSetupDeadlineWorkItem: DispatchWorkItem?
    private var audioSetupStoreListenerId: String?
    /// Monotonic milliseconds. Internal so tests can drive the audio-setup clock.
    var audioSetupNowMs: () -> Int = { MentraLive.monotonicNowMs() }
    /// Hold GATT teardown until the unpair write can leave the phone.
    private var unpairFlushPending = false
    private var unpairFlushWorkItem: DispatchWorkItem?
    private var isNewVersion = false
    private var peerWireProtocolVersion = 0
    private var useBinaryWireProtocol = false
    private var wireHandshakeQueued = false
    private var wireHandshakeAttempts = 0
    /// Session generation in which the LAST outgoing v2 handshake was sent; a reply only
    /// activates v2 when it answers a handshake from the CURRENT epoch (see PendingMessage
    /// .wireEpoch for the queue-side guard).
    private var wireHandshakeSentGeneration = -1
    /// Bumped on every BLE session reset; scheduled handshake-retry callbacks capture it
    /// and no-op if the session changed, so a timer from a dead session can't poke a new one.
    private var wireSessionGeneration = 0
    // Grace period before an unanswered BLE wire v2 handshake is re-armed for retry,
    // and the per-session cap on automatic retries (see sendWireHandshake).
    private static let wireHandshakeRetryGraceSeconds: TimeInterval = 5
    private static let wireHandshakeMaxAttempts = 3
    // Negotiated K900 STRING length endianness for the phone<->glasses BLE link. Defaults to legacy
    // big-endian; upgraded to little-endian only when the glasses advertise wire_caps.k900_le (or a
    // v2 binary handshake succeeds, which implies wire-v2 LE).
    private var peerK900Le = false
    private var ancsAppIdentifiers: [UInt32: String] = [:]
    private var ancsRelayEnableRequested = false
    private var peerWireCapsBinary = false
    private var peerFilePayloadV2 = false
    /// Firmware understands cs_mictun / cs_micst / cs_micrms. Nothing mic-tuning
    /// related goes on the wire until this is seen.
    private var peerMicTuning = false
    /// Firmware understands cs_weartun / cs_wearst. Wear reporting stays off
    /// until Super Mode asks for it; this flag only gates those commands.
    private var peerWearTuning = false
    /// Tuning generation echoed by the last sr_mictun / sr_micst. An sr_micrms
    /// measured before that revision describes a config we already replaced.
    private var micTuningGeneration = 0
    /// Connect-time dedupe, mirroring Android. Several paths push mic tuning
    /// when a link comes up and the wire_caps parse re-runs per glasses_ready;
    /// the glasses only forget tuning on BLE disconnect, so an identical body
    /// within one link is dropped. Both reset in didDisconnectPeripheral.
    private var lastSentMicTuningBody: String?
    private var wearTuningQueriedThisLink = false
    /// Last observed glasses process session id (`sid` in glasses_ready / version_info_1).
    /// The BES keeps the BLE link alive across asg_client restarts, so transport state
    /// cannot signal a restart - a CHANGED (or newly appearing) sid is the restart signal.
    /// Nil = no sid observed this BLE session (legacy glasses, or none seen yet).
    private var glassesSessionId: String?
    /// Last `glasses_ready.streamControlVersion`. Survives SDK remounts so a new
    /// MentraBluetoothSDK can seed StreamSessionState without another ready.
    private var streamControlVersion = 0
    /// True once a glasses_ready completed on THIS physical BLE session. Unlike
    /// fullyBooted, this never flaps on sr_hrt ready=0 heartbeats — it only resets with
    /// the physical connection — so a first-seen sid after an upgrade OTA cannot be
    /// mistaken for a fresh pairing just because a not-ready heartbeat slipped in first.
    private var readinessCompletedThisBleSession = false
    /// Readiness exchange the phone is waiting on. Every phone_ready carries it until the
    /// matching glasses_ready arrives, so retries and the copies the BES buffers while the
    /// glasses boot are one exchange: the glasses reset their transport once for it and answer
    /// later copies without resetting. Both exchange fields are scoped to the BLE session.
    private var pendingReadyId: String?
    /// `sid` of the glasses process whose glasses_ready this BLE session last handled.
    private var readyGlassesSessionId: String?
    private var globalMessageId = 0
    private var lastReceivedMessageId = 0
    private var bleWriteTraceSequence = 0

    private var fullyBooted: Bool {
        get { DeviceStore.shared.get("glasses", "fullyBooted") as? Bool ?? false }
        set {
            DeviceStore.shared.apply("glasses", "fullyBooted", newValue)
            updateOwnLink()
        }
    }

    /// This Bluetooth session reached ready, and hasn't ended since.
    private var sessionConnected = false {
        didSet { publishConnected() }
    }

    /// Whether this Bluetooth session carries messages to the ASG client of glasses that don't
    /// speak the glasses messages (Mentra Live), readable off the main actor by the transport.
    private nonisolated let ownLinkState = LockedValue(false)

    private func updateOwnLink() {
        let ready = !isMentraLive2 && connectionState == ConnTypes.CONNECTED && fullyBooted
        ownLinkState.swap(ready)
    }

    /// The glasses are connected while this Bluetooth session is ready, or while the glasses
    /// transport reaches them over any link, as Wi-Fi does after Bluetooth dropped.
    private func publishConnected() {
        if isKilled { return }
        DeviceStore.shared.apply("glasses", "connected", sessionConnected || GlassesTransport.shared.reachable())
    }

    private func clearPhysicalReadiness() {
        let readinessWasPending = sessionConnected && !fullyBooted
        fullyBooted = false
        if readinessWasPending {
            // Logical ASG readiness already emitted false without disconnecting.
            // The real disconnect must still perform the cleanup apply deduplicates.
            DeviceManager.shared.handleDeviceDisconnected()
        }
    }

    // Queue Management
    private let commandQueue = CommandQueue()
    private let bluetoothQueue = DispatchQueue(label: "MentraLiveBluetooth", qos: .userInitiated)
    private let incomingChunkReassembler = MessageChunkReassembler()
    private var lastSendTimeMs: TimeInterval = 0

    // Timers
    private var heartbeatTimer: Timer?
    private var heartbeatCounter = 0
    private var signalStrengthTimer: DispatchSourceTimer?
    private var signalStrengthReadInFlight = false
    private var readinessCheckTimer: Timer?
    private var readinessCheckCounter = 0

    /// BES OTA progress tracking - only send to UI on 5% increments
    private var lastBesOtaProgress = -1
    private var besOtaHeartbeatSuppressedUntil: TimeInterval = 0

    // Cached OTA session context from last ota_status — used to fill in session fields for sr_adota
    private var cachedOtaSessionId: String?
    private var cachedOtaTotalSteps = 0
    private var cachedOtaCurrentStep = 0
    /// Step type sequence (e.g. ["apk","bes"]) from last ota_status; used to compute BES weight in sr_adota.
    private var cachedOtaStepSequence: [String]?

    // Glasses media volume (K900 cs_getvol / cs_vol, sr_getvol / sr_vol)
    private let glassesMediaVolumeLock = NSLock()
    private var glassesMediaVolumeGetCompletion: ((Result<[String: Any], Error>) -> Void)?
    private var glassesMediaVolumeSetCompletion: ((Result<[String: Any], Error>) -> Void)?
    private var glassesMediaVolumeTimeoutWorkItem: DispatchWorkItem?
    private static let glassesMediaVolumeTimeoutSec: TimeInterval = 2.0

    private var connectionTimeoutTimer: Timer?
    /// Peripheral of an armed pending reconnect (see `reconnectDirectly`).
    private var pendingReconnectPeripheral: CBPeripheral?
    private var pendingReconnect = MentraLivePendingReconnect()
    private var pendingReconnectSettleWorkItem: DispatchWorkItem?
    private var reconnectionWorkItem: DispatchWorkItem?
    private var requiresAncs = true
    /// Experimental iOS transport bridging (Classic profiles after BLE connect). Off by default.
    /// Static so it can be set from `ConnectOptions` without threading a parameter
    /// through `DeviceManager`; it applies to every connect issued after it is set.
    static var enableTransportBridging = true

    // MARK: - Initialization

    override init() {
        super.init()
        setupCommandQueue()
        // Mentra Live 2's ASG client speaks the glasses messages; its Bluetooth link is the
        // message channel. Mentra Live keeps its own path.
        let transport = GlassesTransport.shared
        transport.setLinks(Nodes.asg, [transportBluetoothLink, TransportWifiLink.shared])
        transport.setLinks(Nodes.bes, [transportBluetoothLink])
        transport.ownLinkReady = { [ownLinkState] in ownLinkState.get() }
        // The glasses count as connected while any link reaches them, Wi-Fi alone included.
        transport.setReachabilityListener { [weak self] in
            DispatchQueue.main.async { self?.publishConnected() }
        }
        // Files to the ASG client go over Wi-Fi; the BES firmware over the BES update channel.
        transport.setFileLinks(Nodes.asg, [TransportWifiLink.shared])
        transport.setFileLinks(Nodes.bes, [BesUpdateFileLink(glasses: self)])
        // The glasses' events, each read by its type (`handleLive2Event`).
        transport.messages.addEventListener { [weak self] event in
            DispatchQueue.main.async { self?.handleLive2Event(event) }
        }
        // A new ASG client session is a restart: Mentra Live 2 runs its readiness again.
        transport.messages.addSessionListener { [weak self] node in
            guard node == Nodes.asg else { return }
            DispatchQueue.main.async { self?.handleLive2Ready() }
        }

        // Initialize phone audio monitor for LC3 mic suspend/resume (if enabled)
        // This detects when phone is playing audio and temporarily suspends LC3 mic
        // to avoid overloading the MCU when both A2DP output and LC3 mic input are active
        if BLOCK_AUDIO_DUPLEX {
            phoneAudioMonitor = PhoneAudioMonitor.getInstance()
            phoneAudioMonitor?.startMonitoring(listener: self)
            Bridge.log(
                "LIVE: 🎵 Phone audio monitor started for LC3 mic suspend/resume (BLOCK_AUDIO_DUPLEX=true)"
            )
        } else {
            Bridge.log("LIVE: 🎵 Phone audio monitor disabled (BLOCK_AUDIO_DUPLEX=false)")
        }

        UserDefaults.standard.removeObject(forKey: Self.retiredSecurePairingNamesKey)
        restorePairingState()
        observeAudioSetupInputs()
    }

    deinit {
        // Prevent delegate callbacks to deallocated object
        centralManager?.delegate = nil
        connectedPeripheral?.delegate = nil
        Bridge.log("MentraLive: deinitialized")
    }

    func cleanup() {
        destroy()
    }

    func setRequiresAncs(_ requiresAncs: Bool) {
        self.requiresAncs = requiresAncs
    }

    // MARK: - React Native Interface

    private var discoveredPeripherals = [String: CBPeripheral]() // name -> peripheral
    /// Advertisements that arrived with no name. Logged once so a pairing scan that
    /// sees the glasses but cannot list them is visible in the phone log.
    private var loggedUnnamedDiscoveries = Set<UUID>()
    /// The model ID each discovered peripheral advertised; a legacy advertisement is Mentra Live.
    private var discoveredModelIds: [UUID: Int] = [:]
    /// Last advertisement pairing trailer for a discovered name. Re-emits (already-
    /// connected / scan replay) must not drop these flags: omitting them makes a
    /// secure idle unit look like pairable legacy firmware.
    private var discoveredAdvPairing = [String: CachedAdvPairing]()
    /// Mentra Live or Mentra Live 2 for each name this scan saw, from the advertisement's model ID.
    private var discoveredModels = [String: String]()

    /// Bonded-device and reconnect recovery, when no advertisement is available. Nil is not Mentra Live.
    nonisolated static func modelForName(_ name: String?) -> String? {
        MentraDiscovery.knownNameModel(name)
    }

    /// Model ID wins over the name. A nil ID is the no-advertisement recovery in `modelForName`,
    /// not a scan-response packet: scan classification is `MentraDiscovery`.
    nonisolated static func modelForAdvertisement(modelId: Int?, name: String?) -> String? {
        guard let modelId else { return modelForName(name) }
        switch modelId {
        case MentraLivePairingAdvertisement.modelIdLive: return DeviceTypes.LIVE
        case MentraLivePairingAdvertisement.modelIdLive2: return DeviceTypes.LIVE_2
        default: return nil
        }
    }

    private func discoveredModelName(_ name: String) -> String? {
        discoveredModels[name] ?? Self.modelForName(name)
    }

    private struct CachedAdvPairing: Equatable {
        let pairingMode: Bool
        let pairingCode: String?
        let securePairingCapable: Bool
    }

    func findCompatibleDevices() {
        Bridge.log("Finding compatible Mentra Live glasses")

        Task {
            if centralManager == nil {
                centralManager = CBCentralManager(
                    delegate: self, queue: bluetoothQueue,
                    options: ["CBCentralManagerOptionShowPowerAlertKey": 0]
                )
                // wait for the central manager to be fully initialized before we start scanning:
                try? await Task.sleep(nanoseconds: 100 * 1_000_000) // 100ms
            }

            // clear the saved device name:
            UserDefaults.standard.set("", forKey: PREFS_DEVICE_NAME)
            cancelPendingReconnect(reason: "discovery")

            manualDiscoveryActive = true
            startScan()
            emitConnectedPendingDeviceForPairingScan()
        }
    }

    /// Automatic connects wait: the saved glasses are in a pairing window or no longer accept
    /// this phone. An explicit pair is never blocked.
    private func automaticConnectBlocked() -> Bool {
        !pairingStore.allowsAutomaticReconnect && !isExplicitPairingAttempt()
    }

    private func applyPairingTransition(_ transition: MentraLivePairingTransition) {
        switch transition.effect {
        case .none:
            break
        case .pause:
            enterPairingPause()
        case .resume:
            resumeAfterPairingPause()
        case .reject:
            stopAfterPairingRejected()
        }
    }

    /// The glasses opened a pairing window. Leave the link, keep the saved glasses and the bonds,
    /// and make no automatic connection until the window ends. Probing GATT during the window
    /// races the new phone for the single BLE slot. The watch scan only reads the advertisement.
    private func enterPairingPause() {
        leaveGlassesLink(reason: "pairing_mode")
        // The automatic connect that ran into the window is over: Home must offer Connect
        // glasses, not keep the connect spinner until the watch scan's first stop.
        DeviceStore.shared.apply(ObservableStore.bluetoothCategory, "searching", false)
        armPairingPauseTimer()
        startPairingWatchScan(reason: "pairing_pause")
    }

    /// The window is over. Reconnect through a scan so the post-window advertisement
    /// (`OWNER_CHANGED`) is read before any GATT connect.
    private func resumeAfterPairingPause() {
        cancelPairingPauseTimer()
        if isScanning, !manualDiscoveryActive {
            centralManager?.stopScan()
            isScanning = false
        }
        guard !isKilled, connectedPeripheral == nil else { return }
        Bridge.log("LIVE: Pairing pause ended — resuming reconnect to saved glasses")
        handleReconnection()
    }

    /// The glasses no longer accept this phone. Stop reconnecting, keep the saved glasses so the
    /// app can offer Pair again or forget. The manager stays alive; every automatic path checks
    /// the pairing state.
    private func stopAfterPairingRejected() {
        cancelPairingPauseTimer()
        if isExplicitPairingAttempt() { return }
        leaveGlassesLink(reason: "pairing_rejected")
        // No connect attempts, but keep reading the saved glasses' advertisement: their pairing
        // window is when Home can offer to take them back.
        startPairingWatchScan(reason: "pairing_rejected")
    }

    /// Drop the BLE link and every session flag without destroying the manager.
    private func leaveGlassesLink(reason: String) {
        cancelPendingReconnect(reason: reason)
        cancelSecurePairingWait()
        if isScanning, !manualDiscoveryActive {
            centralManager?.stopScan()
            isScanning = false
        }
        // Publish the disconnect immediately. didDisconnectPeripheral may lag or race with
        // cancelPeripheralConnection, and is ignored once connectedPeripheral is nil.
        isConnecting = false
        clearPhysicalReadiness()
        sessionConnected = false
        glassesSessionId = nil
        streamControlVersion = 0
        readinessCompletedThisBleSession = false
        rgbLedAuthorityClaimed = false
        lastSentMicTuningBody = nil
        wearTuningQueriedThisLink = false
        resetSecurePairingSession()
        stopAllTimers()
        closeL2capChannels()
        txCharacteristic = nil
        rxCharacteristic = nil
        updateConnectionState(ConnTypes.DISCONNECTED)
        if let peripheral = connectedPeripheral {
            centralManager?.cancelPeripheralConnection(peripheral)
        }
        connectedPeripheral = nil
        connectingPeripheral = nil
    }

    private func armPairingPauseTimer() {
        cancelPairingPauseTimer()
        guard pairingStore.isPaused else { return }
        let remaining = pairingStore.remainingPauseMs()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.pairingPauseWorkItem = nil
            let transition = self.pairingStore.update("pause_deadline") {
                $0.onTick(nowMs: MentraLivePairingStateStore.nowMs())
            }
            if transition.effect == .none, self.pairingStore.isPaused {
                self.armPairingPauseTimer()
                return
            }
            self.applyPairingTransition(transition)
        }
        pairingPauseWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(remaining, 0)), execute: work)
    }

    private func cancelPairingPauseTimer() {
        pairingPauseWorkItem?.cancel()
        pairingPauseWorkItem = nil
    }

    /// Duplicate-reporting scan that only observes the saved glasses' advertisement, so a
    /// cleared pairing flag is seen while the phone waits.
    private func startPairingWatchScan(reason: String) {
        if centralManager == nil {
            centralManager = CBCentralManager(
                delegate: self, queue: bluetoothQueue,
                options: ["CBCentralManagerOptionShowPowerAlertKey": 0]
            )
            return
        }
        guard !isKilled, let central = centralManager, central.state == .poweredOn else { return }
        if isScanning, pairingWatchScanActive { return }
        if isScanning {
            central.stopScan()
        }
        isScanning = true
        pairingWatchScanActive = true
        central.scanForPeripherals(
            withServices: nil,
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
        )
        pairFlow("scan", "start trigger=pairing_watch reason=\(reason) state=\(pairingStore.describe())")
    }

    private func observeSavedGlassesAdvertisement(_ trailer: SecurePairingTrailer) {
        let wasArmed = pairingStore.verificationArmed
        let transition = pairingStore.update("advert") {
            $0.onAdvertisement(
                pairingMode: trailer.pairingMode,
                ownerChanged: trailer.ownerChanged,
                generation: trailer.pairingGeneration,
                nowMs: MentraLivePairingStateStore.nowMs(),
                explicitAttempt: isExplicitPairingAttempt()
            )
        }
        if !wasArmed, pairingStore.verificationArmed {
            pairFlow("takeover_check", "owner_changed window=\(trailer.pairingGeneration ?? -1) action=verify_once")
        }
        applyPairingTransition(transition)
    }

    /// `phone_hello` on every secure session (the glasses send window notices only to protocol
    /// 4 phones) and `pair_select` once on an explicit attempt, as soon as GATT is ready. Both
    /// callers run on a live link: the RX subscribe and a received `pairing_info`.
    private func sendPairingSessionMessages(reason: String) {
        let secureTarget = isSecurePairingTarget()
        // A trailer this scan just saw is a hint to speak the protocol at all; pair_select below
        // follows only the selected target.
        let recentSecureTrailer = connectedPeripheral.map {
            Self.secureTrailerMemory.hasRecentSecureTrailer($0.identifier, nowMs: Self.monotonicNowMs())
        } ?? false
        guard secureTarget || isSavedGlassesSecureFirmware() || pairingInfoSeenThisSession || recentSecureTrailer
        else { return }
        // Mentra Live 2's phone sends no hello.
        if !isMentraLive2, !phoneHelloSentThisSession {
            phoneHelloSentThisSession = true
            pairFlow("phone_hello", "protocol=\(Self.pairingProtocolVersion) trigger=\(reason)")
            sendJson(["type": "phone_hello", "pairing_protocol": Self.pairingProtocolVersion], requireAck: false)
        }
        if !pairSelectSentThisSession,
           MentraLiveConnectionAttemptPolicy.shouldSendPairSelect(
               explicitPairing: isExplicitPairingAttempt(),
               securePairingTarget: secureTarget
           )
        {
            pairSelectSentThisSession = true
            pairFlow("pair_select", "trigger=\(reason)")
            if isMentraLive2 {
                _ = sendLive2(Nodes.bes, .pair, [:])
            } else {
                sendJson(["type": "pair_select"], requireAck: false)
            }
        }
    }

    private func resetSecurePairingSession() {
        securePairingConfirmed = false
        awaitingSecurePairingConfirmation = false
        cancelSecurePairingWait()
        cancelUnknownCapabilityWait()
        cancelSecureFirmwareRefresh()
        phoneHelloSentThisSession = false
        pairSelectSentThisSession = false
        pairingInfoSeenThisSession = false
        pairingInfoAutoAudio = false
    }

    /// Owner-loss destroy marks the manager dead. A later connect must build a new one.
    /// A live manager already holds the peripheral found during the pairing scan.
    var isManagerKilled: Bool {
        isKilled
    }

    /// Pairing/auth failures: CBError 14 or insufficient authentication/encryption.
    /// Connection timeouts and the glasses' 0x14 refusal are not.
    nonisolated static func isPairingAuthFailure(_ error: Error?) -> Bool {
        guard let error = error as NSError? else { return false }
        if error.domain == CBATTErrorDomain {
            return error.code == CBATTError.insufficientAuthentication.rawValue
                || error.code == CBATTError.insufficientEncryption.rawValue
        }
        if error.domain == CBErrorDomain {
            return Self.isPeerRemovedPairingInformation(error)
        }
        return false
    }

    /// The glasses ended a connected link with an error before this session found their Mentra
    /// service. A connect that never completed (`didFailToConnect`) is not this.
    /// Glasses refuse a former owner with HCI 0x05 right after encryption (Android counts that
    /// status), but CoreBluetooth reports no HCI reason: a refused link that reached the app is
    /// a disconnect a few milliseconds after `didConnect`, and the others never reach it. An owner's
    /// link finds the service first. A supervision timeout is the radio, not the glasses.
    nonisolated static func isRefusedBeforeService(_ error: Error?, droppedBeforeService: Bool) -> Bool {
        guard droppedBeforeService, let error = error as NSError?, error.domain == CBErrorDomain else { return false }
        return error.code != CBError.connectionTimeout.rawValue
    }

    nonisolated static func isPeerRemovedPairingInformation(_ error: Error?) -> Bool {
        guard let error = error as NSError?, error.domain == CBErrorDomain else { return false }
        return error.code == CBError.peerRemovedPairingInformation.rawValue
    }

    static let staleIosBondPromptedAtKey = "mentra_live_stale_ios_bond_prompted_at"

    /// A new pairing attempt should be allowed to show the prompt again if it still fails.
    static func clearStaleIosBondPrompt() {
        UserDefaults.standard.removeObject(forKey: staleIosBondPromptedAtKey)
    }

    /// What a connect or link failure means for the next attempt.
    private enum ConnectFailureOutcome {
        /// Not a pairing failure: retry as usual.
        case retry
        /// An auth failure that did not settle anything yet: retry after `REFUSED_RETRY_SECONDS`,
        /// because a pending direct connect would repeat the failure without delay.
        case backoff
        /// Stop: the user must act, or the glasses rejected this phone.
        case stop
    }

    private func classifyConnectFailure(_ error: Error?, droppedBeforeService: Bool) -> ConnectFailureOutcome {
        // iOS keeps keys the glasses no longer have. On an explicit attempt only the user can
        // fix that, in Settings > Bluetooth.
        if Self.isPeerRemovedPairingInformation(error), isExplicitPairingAttempt() {
            promptToForgetStaleIosBond()
            return .stop
        }
        if Self.isPairingAuthFailure(error) {
            let code = (error as NSError?)?.code ?? 0
            return recordAuthRejection(reason: "ios_auth_\(code)") ? .stop : .backoff
        }
        // Not a failure a direct reconnect repeats at once: CoreBluetooth retries the refused
        // links it hides, so the next one comes when the glasses next let this phone in.
        if Self.isRefusedBeforeService(error, droppedBeforeService: droppedBeforeService) {
            let code = (error as NSError?)?.code ?? 0
            return recordAuthRejection(reason: "ios_refused_before_service_\(code)") ? .stop : .retry
        }
        pairingStore.update("connect_failed") { $0.onConnectAttemptFailed() }
        return .retry
    }

    /// Internal so native tests can feed CoreBluetooth errors.
    /// - Returns: true when the caller must not reconnect.
    /// `droppedBeforeService`: a connected link ended before its Mentra service was found.
    func stopAfterConnectFailure(_ error: Error?, droppedBeforeService: Bool = false) -> Bool {
        switch classifyConnectFailure(error, droppedBeforeService: droppedBeforeService) {
        case .retry:
            return false
        case .backoff:
            if !isKilled { retryAfterRefusal() }
            return true
        case .stop:
            return true
        }
    }

    /// Error 14 on an explicit attempt: show the forget-in-Settings screen once per attempt.
    private func promptToForgetStaleIosBond() {
        cancelPendingReconnect(reason: "stale_ios_bond")
        let now = Date().timeIntervalSince1970
        let promptedAt = UserDefaults.standard.double(forKey: Self.staleIosBondPromptedAtKey)
        guard MentraLiveConnectionAttemptPolicy.shouldPromptToForgetStaleIosBond(
            peerRemovedPairingInformation: true,
            promptedAt: promptedAt,
            now: now
        ) else {
            pairFlow("stale_ios_bond", "prompt=suppressed")
            return
        }
        UserDefaults.standard.set(now, forKey: Self.staleIosBondPromptedAtKey)
        pairFlow("stale_ios_bond", "prompt=forget_bluetooth code=\(MentraLiveConnectionAttemptPolicy.iosForgetPairingCode)")
        Bridge.sendPairFailureEvent(
            "errors:pairingCouldNotStart",
            code: MentraLiveConnectionAttemptPolicy.iosForgetPairingCode
        )
    }

    /// The saved glasses run secure-pairing firmware, learned from their last `pairing_info`.
    /// Legacy firmware never rejects a non-owner on purpose, so its failures are not owner loss.
    private func isSavedGlassesSecureFirmware() -> Bool {
        DeviceStore.shared.get("bluetooth", "mentra_live_secure_firmware") as? Bool == true
    }

    /// Remember what the connected glasses reported so later rejections can be read correctly.
    private func rememberSecureFirmware(_ secure: Bool) {
        guard isSavedGlassesSecureFirmware() != secure else { return }
        Task { @MainActor in
            DeviceStore.shared.apply("bluetooth", "mentra_live_secure_firmware", secure)
        }
        Bridge.saveSetting("mentra_live_secure_firmware", secure)
    }

    /// The glasses keep a former owner's keys for a reclaim in pairing mode (pairing-spec V9), so
    /// the app keeps this phone's pairing on Unpair instead of sending the person to Settings.
    private func rememberFormerOwnerKeys(_ kept: Bool) {
        guard (DeviceStore.shared.get("bluetooth", "mentra_live_former_owner_keys") as? Bool == true) != kept
        else { return }
        Task { @MainActor in
            DeviceStore.shared.apply("bluetooth", "mentra_live_former_owner_keys", kept)
        }
        Bridge.saveSetting("mentra_live_former_owner_keys", kept)
    }

    /// One authentication-type failure. The state machine decides whether it settles a takeover
    /// (the one verification after `OWNER_CHANGED`) or completes the 3-strike streak.
    /// - Returns: true when this phone is now `pairing_rejected`.
    @discardableResult
    private func recordAuthRejection(reason: String) -> Bool {
        let explicitAttempt = isExplicitPairingAttempt()
        let secureFirmware = isSavedGlassesSecureFirmware()
        let transition = pairingStore.update(reason) {
            $0.onAuthRejection(
                secureFirmware: secureFirmware,
                explicitAttempt: explicitAttempt,
                nowMs: MentraLivePairingStateStore.nowMs()
            )
        }
        Bridge.log("LIVE: Auth rejection (\(reason)) — \(transition.note)")
        applyPairingTransition(transition)
        return transition.effect == .reject
    }

    /// A restarted app keeps the pause until its deadline and keeps a rejection.
    private func restorePairingState() {
        let savedName = UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME) ?? ""
        guard let transition = pairingStore.ensureRestored(savedDeviceId: savedName) else {
            if pairingStore.watchesSavedGlasses {
                armPairingPauseTimer()
                startPairingWatchScan(reason: "manager_init")
            }
            return
        }
        if transition.effect == .pause || transition.effect == .reject {
            armPairingPauseTimer()
            startPairingWatchScan(reason: "restored_\(transition.effect)")
        }
    }

    func connectById(_ deviceName: String) {
        // A destroyed manager stays inert; DeviceManager builds a new one for the next connect.
        if isKilled {
            pairFlow("connect_by_id", "blocked reason=manager_killed name=\(deviceName)")
            return
        }
        if !isExplicitPairingAttempt() {
            pairingStore.update("connect_by_id") { $0.bindDevice(deviceName) }
        }
        if automaticConnectBlocked() {
            // Paused for a pairing window or rejected. Keep the saved glasses; a pause watches
            // the advertisement and resumes on its own, a rejection waits for Pair again.
            UserDefaults.standard.set(deviceName, forKey: PREFS_DEVICE_NAME)
            pairFlow("connect_by_id", "deferred state=\(pairingStore.describe()) name=\(deviceName)")
            if pairingStore.isPaused {
                armPairingPauseTimer()
                startPairingWatchScan(reason: "connect_by_id")
            }
            return
        }
        pairFlow("connect_by_id", "name=\(deviceName)")
        cancelPendingReconnect(reason: "connect_by_id")
        reconnectionWorkItem?.cancel()
        reconnectionWorkItem = nil
        // Save the device name for future reconnection
        UserDefaults.standard.set(deviceName, forKey: PREFS_DEVICE_NAME)

        if centralManager == nil {
            centralManager = CBCentralManager(
                delegate: self, queue: bluetoothQueue,
                options: ["CBCentralManagerOptionShowPowerAlertKey": 0]
            )
        }

        attachKnownOrScan(deviceName)
    }

    /// Connect the peripheral this phone already found. After the BLE bond the
    /// glasses stop general advertising, so a new name scan never sees them.
    private func attachKnownOrScan(_ deviceName: String) {
        if isConnecting {
            pairFlow("attach", "decision=already_connecting name=\(deviceName)")
            return
        }
        if txCharacteristic != nil, connectedPeripheral?.name == deviceName {
            pairFlow(
                "attach",
                "decision=live_gatt id=\(connectedPeripheral?.identifier.uuidString ?? "-") name=\(deviceName)"
            )
            return
        }

        let poweredOn = centralManager?.state == .poweredOn
        let cached = discoveredPeripherals[deviceName]
        let savedId = savedPeripheralId(for: deviceName)
        let systemMatch = poweredOn ? systemConnectedPeripheral(deviceName: deviceName, savedId: savedId) : nil
        let route = MentraLiveKnownConnectRoute.decide(
            bluetoothPoweredOn: poweredOn,
            hasCachedPeripheral: cached != nil,
            hasSavedIdentifier: savedId != nil,
            systemConnectedMatch: systemMatch != nil
        )
        pairFlow(
            "attach",
            "decision=\(route.rawValue) name=\(deviceName) cached=\(cached != nil) savedId=\(savedId?.uuidString ?? "-") system=\(systemMatch?.identifier.uuidString ?? "-") central=\(centralManager?.state.rawValue ?? -1)"
        )

        switch route {
        case .waitForPower:
            return
        case .cachedPeripheral:
            if let cached {
                connectToDevice(cached)
            }
        case .savedIdentifier:
            if let savedId,
               let peripheral = centralManager?.retrievePeripherals(withIdentifiers: [savedId]).first
            {
                rememberPeripheral(peripheral, name: deviceName)
                discoveredPeripherals[deviceName] = peripheral
                connectToDevice(peripheral)
            } else {
                pairFlow("attach", "decision=saved_identifier_missing id=\(savedId?.uuidString ?? "-") fallback=scan")
                startScan(reason: "saved_identifier_missing")
            }
        case .alreadyConnected:
            if let systemMatch {
                let matchedName = systemMatch.name ?? deviceName
                discoveredPeripherals[matchedName] = systemMatch
                rememberPeripheral(systemMatch, name: deviceName)
                connectToDevice(systemMatch)
            }
        case .scan:
            if isScanning {
                pairFlow("attach", "decision=already_scanning name=\(deviceName)")
                return
            }
            startScan(reason: "no_known_peripheral")
        }
    }

    private func savedPeripheralId(for name: String) -> UUID? {
        let map = UserDefaults.standard.dictionary(forKey: PREFS_PERIPHERAL_IDS) as? [String: String]
        guard let raw = map?[name] else {
            return nil
        }
        return UUID(uuidString: raw)
    }

    private func rememberPeripheral(_ peripheral: CBPeripheral, name: String) {
        var map = UserDefaults.standard.dictionary(forKey: PREFS_PERIPHERAL_IDS) as? [String: String] ?? [:]
        map[name] = peripheral.identifier.uuidString
        UserDefaults.standard.set(map, forKey: PREFS_PERIPHERAL_IDS)
    }

    private func systemConnectedPeripheral(deviceName: String, savedId: UUID?) -> CBPeripheral? {
        let connected = centralManager?.retrieveConnectedPeripherals(withServices: [SERVICE_UUID]) ?? []
        pairFlow("system_connected", "count=\(connected.count)")
        for peripheral in connected {
            let name = peripheral.name ?? "-"
            let matches = MentraLivePendingPairingTarget.matches(
                connectedName: peripheral.name ?? "",
                connectedIdentifier: peripheral.identifier.uuidString,
                pendingName: deviceName,
                pendingIdentifier: savedId?.uuidString ?? ""
            )
            pairFlow(
                "system_connected",
                "name=\(name) id=\(peripheral.identifier.uuidString) match=\(matches)"
            )
            if matches {
                return peripheral
            }
        }
        return nil
    }

    private func pairFlow(_ event: String, _ detail: String) {
        Bridge.log("PAIRFLOW: \(event) \(detail)")
    }

    func getConnectedBluetoothName() -> String? {
        return connectedPeripheral?.name
    }

    @objc func disconnect() {
        if unpairFlushPending {
            Bridge.log("LIVE: disconnect deferred — waiting for unpair write")
            return
        }
        pairFlow(
            "disconnect",
            "name=\(connectedPeripheral?.name ?? "-") id=\(connectedPeripheral?.identifier.uuidString ?? "-") scanning=\(isScanning) connecting=\(isConnecting)"
        )

        // if rgbLedAuthorityClaimed {
        //     sendRgbLedControlAuthority(false)
        // }

        // // Clear any pending messages
        // pending = nil
        // pendingMessageTimer?.invalidate()
        // pendingMessageTimer = nil

        // if let peripheral = connectedPeripheral {
        //     centralManager?.cancelPeripheralConnection(peripheral)
        // }

        // stopAllTimers()
        // connectionState = ConnTypes.DISCONNECTED
        // rgbLedAuthorityClaimed = false
        destroy()
    }

    // MARK: - Micbeat System (LC3 Audio Keepalive)

    /// Start the micbeat mechanism to keep LC3 audio streaming active
    private func startMicBeat() {
        // A resumed custom-audio stream starts a new sequence domain.
        DeviceManager.shared.resetMicSequenceBaseline()
        Bridge.log("LIVE: 🎤 Starting micbeat mechanism")
        micBeatCount = 0

        // Send initial command to enable custom audio TX
        sendEnableCustomAudioTxMessage(shouldUseGlassesMic)

        // Stop any existing timer
        micBeatTimer?.invalidate()

        // Schedule periodic micbeat (every 30 minutes)
        micBeatTimer = Timer.scheduledTimer(withTimeInterval: MICBEAT_INTERVAL_MS, repeats: true) {
            [weak self] _ in
            guard let self = self else { return }
            Bridge.log("LIVE: 🎤 Sending micbeat - enabling custom audio TX")
            self.sendEnableCustomAudioTxMessage(self.shouldUseGlassesMic)
            self.micBeatCount += 1
        }

        Bridge.log("LIVE: Micbeat scheduled every \(MICBEAT_INTERVAL_MS / 60) minutes")
    }

    /// Stop the micbeat mechanism
    private func stopMicBeat() {
        Bridge.log("LIVE: 🎤 Stopping micbeat mechanism")
        sendEnableCustomAudioTxMessage(false)
        micBeatTimer?.invalidate()
        micBeatTimer = nil
        micBeatCount = 0
    }

    /// Send command to enable/disable custom audio TX on glasses
    @objc func sendEnableCustomAudioTxMessage(_ enabled: Bool) {
        Bridge.log("LIVE: Setting microphone state to: \(enabled)")
        if isMentraLive2 {
            _ = sendLive2(Nodes.bes, .customAudioTx, ["enable": enabled])
            return
        }

        do {
            let enableData = try JSONSerialization.data(withJSONObject: ["enable": enabled])
            let enableString = String(data: enableData, encoding: .utf8) ?? ""

            let command: [String: Any] = [
                "C": "enable_custom_audio_tx",
                "B": enableString,
            ]

            if sendRawK900Command(command) {
                Bridge.log("LIVE: Sent enable_custom_audio_tx via queue (BES-handled command)")
            } else {
                Bridge.log("LIVE: Failed to send enable_custom_audio_tx")
            }
        } catch {
            Bridge.log("Error creating enable_custom_audio_tx request: \(error)")
        }
    }

    func uploadPhoto(_ request: PhotoRequest) {
        sendTakePhoto(request, localFile: false, deferred: false)
    }

    /// A photo kept on the phone. On glasses with deferred photos (`deferred`) the glasses keep it
    /// and send only its preview, then the full photo on `fetchPhoto`; on older glasses it comes
    /// whole now, as a file.
    func capturePhoto(_ request: PhotoRequest, deferred: Bool) {
        sendTakePhoto(request, localFile: !deferred, deferred: deferred)
    }

    /// Ask the glasses for a deferred photo's full size, or (`preview`) its preview again.
    func fetchPhoto(_ request: PhotoRequest, preview: Bool) {
        var json: [String: Any] = [
            "type": "fetch_photo",
            "requestId": request.requestId,
            "size": request.size.rawValue,
            "compress": request.compress.rawValue,
        ]
        if preview { json["preview"] = true }
        sendJson(json, wakeUp: true)
    }

    private func sendTakePhoto(_ request: PhotoRequest, localFile: Bool, deferred: Bool) {
        Bridge.log(
            "LIVE: PHOTO PIPELINE [5/6] uploadPhoto() entry requestId=\(request.requestId) mode=\(request.mode.rawValue) save=\(request.save) sound=\(request.sound) iso=\(request.iso.map { String($0) } ?? "auto") aeDivisor=\(request.aeExposureDivisor.map { String($0) } ?? "nil")"
        )

        var json: [String: Any] = [
            "type": "take_photo",
            "requestId": request.requestId,
        ]

        // The glasses keep a deferred photo and name the files they send (preview, then full photo).
        let bleImgId = deferred ? "" : nextBleImgId()
        if !deferred {
            json["bleImgId"] = bleImgId
            json["transferMethod"] = localFile ? "ble" : request.transferMethod
        }

        if deferred {
            // The glasses' files name their request.
            json["deferred"] = true
            if request.preview { json["preview"] = true }
            if request.queue { json["queue"] = true }
        } else if localFile {
            var transfer = BlePhotoTransfer(
                bleImgId: bleImgId, requestId: request.requestId, webhookUrl: ""
            )
            transfer.localFile = true
            blePhotoTransfers[bleImgId] = transfer
            // A local photo has no upload target, but the glasses expect one: without it they
            // route a save-to-gallery request to their gallery and transfer nothing, and reject
            // a thumbnail request. So it names a stand-in, which the BLE transfer method never
            // contacts.
            json["webhookUrl"] = MentraLive.localPhotoTarget
        } else if let webhookUrl = request.webhookUrl, !webhookUrl.isEmpty {
            json["webhookUrl"] = webhookUrl

            var transfer = BlePhotoTransfer(
                bleImgId: bleImgId, requestId: request.requestId, webhookUrl: webhookUrl
            )

            // Store authToken for BLE transfer if provided
            if let authToken = request.authToken, !authToken.isEmpty {
                transfer.authToken = authToken
            }

            blePhotoTransfers[bleImgId] = transfer
        }

        // Add authToken to JSON if provided
        if !localFile, !deferred, let authToken = request.authToken, !authToken.isEmpty {
            json["authToken"] = authToken
        }

        let allowedSizes = ["low", "medium", "high", "max"]
        let size = request.size.rawValue
        json["size"] = allowedSizes.contains(size) ? size : "medium"
        json["mode"] = request.mode.rawValue

        json["compress"] = request.compress.rawValue
        json["save"] = request.save
        json["sound"] = request.sound

        if let e = request.exposureTimeNs, e.isFinite, e > 0, e <= Double(Int64.max) {
            Bridge.log("LIVE: Using manual exposure time for photo request \(request.requestId): \(Int64(e)) ns")
            json["exposureTimeNs"] = Int64(e)
        }
        if let iso = request.iso, iso > 0 {
            Bridge.log("LIVE: Using manual ISO for photo request \(request.requestId): ISO \(iso)")
            json["iso"] = iso
        }
        request.appendScanFields(to: &json)

        Bridge.log(
            "LIVE: PHOTO PIPELINE [5b/6] take_photo JSON ready bleImgId=\(bleImgId) transferMethod=\(deferred ? "deferred" : localFile ? "ble (local file)" : request.transferMethod)"
        )
        Bridge.log("LIVE: PHOTO PIPELINE [6/6] Dispatching take_photo to sendJson()")

        sendJson(json, wakeUp: true)
    }

    /// Delete deferred photos on the glasses: these, or all of them when `requestIds` is nil.
    func releasePhotos(requestIds: [String]?) {
        var json: [String: Any] = ["type": "release_photos"]
        if let requestIds {
            json["requestIds"] = requestIds
        } else {
            json["all"] = true
        }
        sendJson(json, wakeUp: true)
    }

    func warmUpCamera(
        requestId: String,
        size: PhotoSize,
        mode: PhotoMode = .photo,
        exposureTimeNs: Double?,
        durationMs: Int,
        zsl: Bool? = nil,
        mfnr: Bool? = nil
    ) {
        Bridge.log(
            "LIVE: warmUpCamera() entry requestId=\(requestId) size=\(size.rawValue) mode=\(mode.rawValue) durationMs=\(durationMs)"
        )

        let allowedSizes = ["low", "medium", "high", "max"]
        let sizeRaw = size.rawValue
        var json: [String: Any] = [
            "type": "camera_warm_up",
            "requestId": requestId,
            "size": allowedSizes.contains(sizeRaw) ? sizeRaw : "medium",
            "mode": mode.rawValue,
            "durationMs": durationMs > 0 ? durationMs : 15000,
        ]

        if let e = exposureTimeNs, e.isFinite, e > 0, e <= Double(Int64.max) {
            json["exposureTimeNs"] = Int64(e)
        }
        if let mfnr {
            json["mfnr"] = mfnr
        }
        if let zsl {
            json["zsl"] = zsl
        }

        sendJson(json, wakeUp: true)
    }

    func stopCameraWarmUp(requestId: String) {
        sendJson(
            ["type": "camera_warm_up_stop", "requestId": requestId],
            wakeUp: true
        )
    }

    /// The camera light stays on for `requestId` for `durationMs` unless held again (`camera_light_hold`).
    func holdCameraLight(requestId: String, durationMs: Int) {
        sendJson(
            ["type": "camera_light_hold", "requestId": requestId, "durationMs": durationMs],
            wakeUp: true
        )
    }

    /// Ends `requestId`'s hold on the camera light (`camera_light_release`).
    func releaseCameraLight(requestId: String) {
        sendJson(
            ["type": "camera_light_release", "requestId": requestId],
            wakeUp: true
        )
    }

    func replayStreamControlReady() {
        guard let sid = glassesSessionId, streamControlVersion == 1 else { return }
        Bridge.log("LIVE: Replaying stream_control_ready sid=\(sid) version=\(streamControlVersion)")
        Bridge.sendTypedMessage("stream_control_ready", body: [
            "sid": sid,
            "streamControlVersion": streamControlVersion,
        ])
    }

    func startStream(_ message: [String: Any]) {
        Bridge.log("Starting stream")
        var json = message
        json.removeValue(forKey: "timestamp")
        json["controllerProbeVersion"] = 1
        json["controllerId"] = StreamControllerProbe.controllerId
        sendJson(json, wakeUp: true)
    }

    func stopStream() {
        Bridge.log("Stopping stream")
        let json: [String: Any] = ["type": "stop_stream"]
        sendJson(json, wakeUp: true)
    }

    // MARK: - Command Queue

    class PendingMessage {
        init(
            data: Data,
            id: String,
            retries: Int,
            trace: BleWriteTrace? = nil,
            wireEpoch: Int? = nil,
            onDequeued: (() -> Void)? = nil
        ) {
            self.data = data
            self.id = id
            self.retries = retries
            self.trace = trace
            self.wireEpoch = wireEpoch
            if let onDequeued { self.onDequeued = [onDequeued] }
        }

        /// Run once when this write leaves the queue: written, or dropped with its session or
        /// epoch. A command waiting for a reply starts its timer here, so time spent queued
        /// behind other paced writes doesn't count against it, and a dropped write still
        /// starts it, so the wait always ends.
        private var onDequeued: [() -> Void] = []
        private var dequeued = false

        /// Runs `callback` when this write leaves the queue, or now if it already has.
        func whenDequeued(_ callback: @escaping () -> Void) {
            if dequeued { callback() } else { onDequeued.append(callback) }
        }

        func leftQueue() {
            guard !dequeued else { return }
            dequeued = true
            let callbacks = onDequeued
            onDequeued = []
            callbacks.forEach { $0() }
        }

        let data: Data
        let retries: Int
        let id: String
        let trace: BleWriteTrace?
        /// The wire epoch this write belongs to, or nil for a write the glasses accept in
        /// any epoch. Only the v2 handshake is bound: sent into a later epoch, it would
        /// switch the glasses to v2 out of step with the phone. Commands are not: the
        /// glasses decode legacy and v2 frames whatever was negotiated, so a command queued
        /// before a glasses_ready reset must still reach them, or whoever waits on its
        /// answer waits forever. A BLE disconnect clears the whole queue.
        let wireEpoch: Int?
    }

    struct OutgoingBleCommandTraceInfo {
        let commandType: String
        let requestId: String?
        let appId: String?
        let messageId: Int64?
    }

    struct BleWriteTrace {
        let sequence: Int
        let commandType: String
        let requestId: String?
        let appId: String?
        let messageId: Int64?
        let chunkId: String?
        let chunkIndex: Int?
        let totalChunks: Int?
        let payloadBytes: Int?
        let packedBytes: Int
        let wakeup: Bool
        let chunked: Bool
        let queuedAtMs: TimeInterval
    }

    private var pending: PendingMessage?
    private var pendingMessageTimer: Timer?

    // Callers waiting until a message was delivered (its msg_ack) or given up on, by mId, with
    // the outcome of the last message sent for an ACK.
    private var deliveryWaiters: [String: [(Bool) -> Void]] = [:]
    private var lastTrackedMessageId: String?
    private var lastTrackedDelivered: Bool?

    /// Runs `callback` with true once the glasses acknowledged the last message sent for an ACK
    /// (`msg_ack` for its mId), or false once it was given up on: no ACK after the retries, or the
    /// BLE session ended. Glasses too old to ACK, or no message sent yet, run it with true at once.
    func afterQueuedMessagesDelivered(_ callback: @escaping (Bool) -> Void) {
        guard let id = lastTrackedMessageId else { return callback(true) }
        if let delivered = lastTrackedDelivered { return callback(delivered) }
        deliveryWaiters[id, default: []].append(callback)
    }

    /// The message left ACK tracking: acknowledged (`delivered`) or given up on.
    private func finishDelivery(_ messageId: String, delivered: Bool) {
        if messageId == lastTrackedMessageId { lastTrackedDelivered = delivered }
        deliveryWaiters.removeValue(forKey: messageId)?.forEach { $0(delivered) }
    }

    /// The session ended: no queued or pending message will be acknowledged now.
    private func failQueuedDeliveries() {
        if lastTrackedMessageId != nil, lastTrackedDelivered == nil { lastTrackedDelivered = false }
        let waiters = deliveryWaiters
        deliveryWaiters = [:]
        waiters.values.forEach { $0.forEach { $0(false) } }
    }

    /// ACK state belongs to the BLE session that sent the message. If the link drops while an ACK
    /// is outstanding, keeping `pending` set permanently blocks the command queue because the
    /// timeout timer is stopped during disconnect. Release both together before reconnecting.
    private func resetPendingAckState(reason: String) {
        pendingMessageTimer?.invalidate()
        pendingMessageTimer = nil

        guard let pendingMessage = pending else { return }
        pending = nil
        finishDelivery(pendingMessage.id, delivered: false)
        Bridge.log("LIVE: Cleared pending ACK mId \(pendingMessage.id) because \(reason)")
    }

    @MainActor final class CommandQueue {
        private var commands: [PendingMessage] = []

        func enqueue(_ command: PendingMessage) -> Int {
            commands.append(command)
            return commands.count
        }

        func pushToFront(_ command: PendingMessage) -> Int {
            commands.insert(command, at: 0)
            return commands.count
        }

        func dequeue() -> PendingMessage? {
            guard !commands.isEmpty else { return nil }
            return commands.removeFirst()
        }

        var count: Int {
            commands.count
        }

        /// Runs `callback` once every write queued so far has left the queue, or now if it is
        /// empty. The queue is first in, first out, so that is when the last of them leaves.
        func afterQueuedWritesLeave(_ callback: @escaping () -> Void) {
            if let last = commands.last { last.whenDequeued(callback) } else { callback() }
        }

        /// Discards every write bound to an earlier wire epoch in one pass and dequeues the
        /// first remaining one, so stale writes never cost a drain tick each.
        func dequeue(currentEpoch: Int) -> (command: PendingMessage?, staleIds: [String]) {
            let isStale = { (command: PendingMessage) in command.wireEpoch.map { $0 != currentEpoch } ?? false }
            let stale = commands.filter(isStale)
            commands.removeAll(where: isStale)
            stale.forEach { $0.leftQueue() }
            return (commands.isEmpty ? nil : commands.removeFirst(), stale.map(\.id))
        }

        func removeAll() {
            let dropped = commands
            commands.removeAll()
            dropped.forEach { $0.leftQueue() }
        }
    }

    var pendingBleCommandCount: Int {
        commandQueue.count
    }

    func afterQueuedWritesSent(_ callback: @escaping () -> Void) {
        commandQueue.afterQueuedWritesLeave(callback)
    }

    private func setupCommandQueue() {
        Task.detached { [weak self] in
            guard let self else { return }
            while true {
                let pendingIsNil = await MainActor.run { self.pending == nil }
                if pendingIsNil, let command = await self.dequeueCurrentGenerationWrite() {
                    await self.processSendQueue(command)
                }
                try? await Task.sleep(nanoseconds: 100_000_000) // 100ms
            }
        }
    }

    private func dequeueCurrentGenerationWrite() -> PendingMessage? {
        let next = commandQueue.dequeue(currentEpoch: wireSessionGeneration)
        if !next.staleIds.isEmpty {
            Bridge.log(
                "LIVE: Dropping \(next.staleIds.count) queued handshake write(s) from a previous wire epoch " +
                    "(ids: \(next.staleIds.joined(separator: ", ")))"
            )
        }
        return next.command
    }

    private func processSendQueue(_ message: PendingMessage) async {
        // Reply timers start once the write is out of the queue, written or dropped.
        defer { message.leftQueue() }
        guard let peripheral = connectedPeripheral,
              let txChar = txCharacteristic
        else {
            logBleWriteTrace("write_dropped", message.trace, extra: [
                "errorMessage": "missing peripheral or TX characteristic",
            ])
            if message.id != "-1" { finishDelivery(message.id, delivered: false) }
            reportDeliveryFailed(
                commandType: message.trace?.commandType ?? "unknown",
                messageId: message.trace?.messageId,
                reason: "not_written"
            )
            return
        }

        // Enforce rate limiting
        let currentTime = Date().timeIntervalSince1970 * 1000
        let timeSinceLastSend = currentTime - lastSendTimeMs
        let queueDelayMs = message.trace.map { currentTime - $0.queuedAtMs }

        try? await Task.sleep(nanoseconds: UInt64(1_000_000))
        lastSendTimeMs = Date().timeIntervalSince1970 * 1000

        // Send the data
        peripheral.writeValue(message.data, for: txChar, type: .withResponse)
        logBleWriteTrace("write_requested", message.trace, extra: [
            "queueDelayMs": queueDelayMs,
            "timeSinceLastSendMs": timeSinceLastSend,
            "currentMtu": currentMtu,
            "writeType": "withResponse",
        ])

        // don't do the retry system on the old glasses versions
        if !isNewVersion {
            return
        }

        // Only set as pending and track ACK if ID is not "-1"
        // ID of "-1" means no ACK tracking (e.g., for heartbeats)
        if message.id != "-1" {
            // Set the pending message
            pending = message

            // Start retry timer for 1s
            DispatchQueue.main.async { [weak self] in
                self?.pendingMessageTimer?.invalidate()
                self?.pendingMessageTimer = Timer.scheduledTimer(
                    withTimeInterval: 1, repeats: false
                ) { _ in
                    self?.handlePendingMessageTimeout()
                }
            }
        }
        // If ID is "-1", don't track for ACK - just send and forget
    }

    private func handlePendingMessageTimeout() {
        guard let pendingMessage = pending else { return }

        Bridge.log(
            "⚠️ Message timeout - no response for mId: \(pendingMessage.id), retry attempt: \(pendingMessage.retries + 1)/3"
        )

        // Clear the pending message
        pending = nil

        // Check if we should retry
        if pendingMessage.retries < 3 {
            // Create a new message with incremented retry count
            let retryMessage = PendingMessage(
                data: pendingMessage.data,
                id: pendingMessage.id,
                retries: pendingMessage.retries + 1,
                trace: pendingMessage.trace,
                wireEpoch: pendingMessage.wireEpoch
            )

            // Push to front of queue for immediate retry
            let queueSize = commandQueue.pushToFront(retryMessage)
            logBleWriteTrace("retry_queued", retryMessage.trace, extra: [
                "retryDelayMs": 0,
                "queueSizeAfterAdd": queueSize,
            ])

            Bridge.log(
                "🔄 Retrying message mId: \(pendingMessage.id) (attempt \(retryMessage.retries)/3)"
            )
        } else {
            finishDelivery(pendingMessage.id, delivered: false)
            reportDeliveryFailed(
                commandType: pendingMessage.trace?.commandType ?? "unknown",
                messageId: Int64(pendingMessage.id),
                reason: "no_ack"
            )
        }
    }

    // MARK: - BLE Scanning

    private func startScan(reason: String = "scan") {
        guard centralManager!.state == .poweredOn else {
            pairFlow("scan", "blocked reason=bluetooth_off trigger=\(reason) central=\(centralManager?.state.rawValue ?? -1)")
            return
        }

        pairFlow("scan", "start trigger=\(reason) target=\(UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME) ?? "-")")
        discoveredAdvPairing.removeAll()
        loggedUnnamedDiscoveries.removeAll()
        isScanning = true
        pairingWatchScanActive = false

        startReadinessCheckLoop()

        // The choose-glasses scan has to hear a later advertisement when the glasses
        // enter pairing mode. iOS reports each peripheral once unless duplicates are
        // allowed, so the glasses would stay off the list. Reconnect scans stay
        // duplicate-free so a saved glasses advertisement cannot start another connect.
        let scanOptions: [String: Any] = [
            CBCentralManagerScanOptionAllowDuplicatesKey: manualDiscoveryActive,
        ]

        // let knownPeripherals = centralManager?.retrieveConnectedPeripherals(withServices: [SERVICE_UUID])
        // // check already known peripherals:
        // for peripheral in knownPeripherals {
        //     handleDiscoveredPeripheral(peripheral)
        // }

        centralManager?.scanForPeripherals(withServices: nil, options: scanOptions)

        // var dName = DeviceManager.shared.deviceName
        // if dName.isEmpty {
        //     dName = "MENTRA_LIVE"
        // }

        // setupAudioPairing(deviceName: dName)

        //    // Set scan timeout
        //    DispatchQueue.main.asyncAfter(deadline: .now() + 60.0) { [weak self] in
        //      if self?.isScanning == true {
        //        Bridge.log("Scan timeout reached - stopping BLE scan")
        //        self?.stopScan()
        //      }
        //    }
    }

    func stopScan() {
        manualDiscoveryActive = false
        guard isScanning else { return }

        centralManager?.stopScan()
        isScanning = false
        DeviceStore.shared.apply(ObservableStore.bluetoothCategory, "searching", false)
        pairFlow("scan", "stop")
    }

    // MARK: - Connection Management

    private func connectToDevice(_ peripheral: CBPeripheral) {
        if automaticConnectBlocked() {
            pairFlow(
                "connect_device",
                "blocked state=\(pairingStore.describe()) id=\(peripheral.identifier.uuidString)"
            )
            isConnecting = false
            return
        }
        pairFlow(
            "connect_device",
            "id=\(peripheral.identifier.uuidString) name=\(peripheral.name ?? "-") state=\(peripheral.state.rawValue)"
        )

        // A timed attempt supersedes any pending reconnect: withdraw one aimed at other
        // glasses, and drop tracking for this one so its settle timer cannot touch this attempt.
        if let pending = pendingReconnectPeripheral, pending !== peripheral {
            cancelPendingReconnect(reason: "superseded")
        } else {
            clearPendingReconnectTracking()
        }

        isConnecting = true
        updateConnectionState(ConnTypes.CONNECTING)
        connectingPeripheral = peripheral
        connectedPeripheral = peripheral

        // Set connection timeout
        startConnectionTimeout()

        issueConnect(peripheral)
    }

    /// Re-arms a pending connection to the glasses that just dropped. Unlike `connectToDevice`,
    /// it sets no timeout: CoreBluetooth keeps the request open until the glasses advertise
    /// again (for example after a BES firmware reset), completes it in the background and wakes
    /// the app. Discovery, connect-by-id, pairing yield and `destroy()` cancel it through
    /// `cancelPendingReconnect`. Returns false when the policy does not apply, and
    /// `handleReconnection` scans instead.
    private func reconnectDirectly(to peripheral: CBPeripheral) -> Bool {
        guard let centralManager,
              MentraLiveConnectionAttemptPolicy.shouldReconnectDirectly(
                  isKilled: isKilled,
                  // A window just ended: scan first so its advertisement is read.
                  pairingYieldActive: automaticConnectBlocked() || pairingStore.awaitingTakeoverCheck,
                  bluetoothPoweredOn: centralManager.state == .poweredOn,
                  peripheralName: peripheral.name,
                  savedDeviceName: UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME)
              )
        else {
            return false
        }
        Bridge.log(
            "LIVE: Pending direct reconnect to \(peripheral.identifier.uuidString) (no timeout, completes in background)"
        )
        isConnecting = true
        updateConnectionState(ConnTypes.CONNECTING)
        connectingPeripheral = peripheral
        connectedPeripheral = peripheral
        pendingReconnectPeripheral = peripheral
        issueConnect(peripheral)
        schedulePendingReconnectSettle(attempt: pendingReconnect.arm())
        return true
    }

    /// The single CoreBluetooth connect call, shared by user-initiated and pending reconnects.
    private func issueConnect(_ peripheral: CBPeripheral) {
        peripheral.delegate = self
        #if os(macOS)
            centralManager?.connect(peripheral, options: nil)
        #else
            // ANCS is hosted by iOS and is only exposed to authorized accessories.
            // The default requirement lets the system complete that authorization flow
            // before the glasses subscribe; apps that do not relay notifications can opt out.
            Bridge.log("LIVE: ANCS connection requirement \(requiresAncs ? "enabled" : "disabled")")
            Bridge.log("LIVE: Transport bridging \(Self.enableTransportBridging ? "enabled" : "disabled")")
            centralManager?.connect(
                peripheral,
                options: MentraLiveConnectionOptions.coreBluetoothOptions(
                    requiresAncs: requiresAncs,
                    enableTransportBridging: Self.enableTransportBridging
                )
            )
        #endif
    }

    /// A pending connect never times out, so the glasses may simply never return (battery
    /// dead, left behind). After `pendingReconnectSettleMs`, report DISCONNECTED, but keep the
    /// request armed: iOS still completes it whenever the glasses advertise, and `didConnect`
    /// accepts it through `connectingPeripheral`.
    private func schedulePendingReconnectSettle(attempt: Int) {
        pendingReconnectSettleWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            // Only the attempt that armed this timer may settle state; a failure, fallback
            // connect or re-arm clears or replaces it.
            guard let self, self.pendingReconnect.owns(attempt),
                  self.connectionState != ConnTypes.CONNECTED
            else { return }
            Bridge.log("LIVE: Glasses still unreachable; reporting disconnected, pending reconnect stays armed")
            self.pendingReconnectSettleWorkItem = nil
            self.isConnecting = false
            self.connectedPeripheral = nil
            self.updateConnectionState(ConnTypes.DISCONNECTED)
        }
        pendingReconnectSettleWorkItem = work
        DispatchQueue.main.asyncAfter(
            deadline: .now() + .milliseconds(MentraLiveConnectionAttemptPolicy.pendingReconnectSettleMs),
            execute: work
        )
    }

    /// Stops tracking a pending reconnect after it connected; no CoreBluetooth call needed.
    private func clearPendingReconnectTracking() {
        pendingReconnectSettleWorkItem?.cancel()
        pendingReconnectSettleWorkItem = nil
        pendingReconnect.clear()
        pendingReconnectPeripheral = nil
    }

    /// Withdraws a pending reconnect before the user retargets (discovery, connect-by-id,
    /// pairing yield) or tears down, so iOS cannot later complete it to the previous glasses.
    private func cancelPendingReconnect(reason: String) {
        guard let peripheral = pendingReconnectPeripheral else {
            clearPendingReconnectTracking()
            return
        }
        clearPendingReconnectTracking()
        Bridge.log("LIVE: Cancelling pending reconnect to \(peripheral.identifier.uuidString) (\(reason))")
        if connectingPeripheral === peripheral {
            connectingPeripheral = nil
        }
        if connectedPeripheral === peripheral, connectionState != ConnTypes.CONNECTED {
            connectedPeripheral = nil
        }
        isConnecting = false
        centralManager?.cancelPeripheralConnection(peripheral)
    }

    /// Opt the firmware into ANCS only after iOS has authorized this accessory.
    /// Old firmware safely ignores the command, while new firmware stays inert
    /// for old mobile clients that never send it.
    private func enableAncsRelayIfAuthorized() {
        #if !os(macOS)
            guard !isMentraLive2, !ancsRelayEnableRequested,
                  let peripheral = connectedPeripheral,
                  txCharacteristic != nil,
                  rxCharacteristic?.isNotifying == true,
                  peripheral.ancsAuthorized
            else {
                return
            }

            let command: [String: Any] = [
                "C": "cs_ancs",
                "B": ["enabled": 1],
            ]
            if sendRawK900Command(command) {
                ancsRelayEnableRequested = true
                Bridge.log("LIVE: Requested ANCS relay from compatible firmware")
            }
        #endif
    }

    /// Get the saved glasses back without a gap. A known peripheral gets a pending connect,
    /// which CoreBluetooth keeps open with no timeout and completes the moment the glasses
    /// advertise, even with the app suspended. Without one (never connected on this phone, or a
    /// pairing window just ended and its advertisement must be read first), a scan runs until
    /// it finds them. No timer and no attempt count: whenever the glasses come back, something
    /// is listening.
    private func handleReconnection(_ peripheral: CBPeripheral? = nil) {
        reconnectionWorkItem?.cancel()
        reconnectionWorkItem = nil
        if isKilled {
            Bridge.log("LIVE: Reconnection aborted - device has been killed")
            return
        }

        if automaticConnectBlocked() {
            Bridge.log("LIVE: Reconnection aborted - pairing state \(pairingStore.describe())")
            if pairingStore.isPaused {
                startPairingWatchScan(reason: "reconnect_while_paused")
            }
            return
        }

        // Without a peripheral (a refusal retry, a timeout, a pairing pause's end), something newer
        // may already be connecting or connected: leave it. Disconnect and failure callbacks pass
        // the peripheral they cleared.
        if !MentraLiveConnectionAttemptPolicy.shouldStartReconnect(
            forDroppedPeripheral: peripheral != nil,
            isConnecting: isConnecting,
            hasLinkedPeripheral: connectedPeripheral != nil
        ) {
            Bridge.log("LIVE: Reconnection - an attempt is already pending or connected")
            return
        }

        if let target = peripheral ?? savedGlassesPeripheral(), reconnectDirectly(to: target) {
            return
        }

        guard let savedName = UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME), !savedName.isEmpty else {
            Bridge.log("LIVE: Reconnection - no saved glasses")
            updateConnectionState(ConnTypes.DISCONNECTED)
            return
        }
        // The scan connects when it finds the saved name (see handleDiscoveredPeripheral).
        Bridge.log("LIVE: Reconnection - scanning until \(savedName) advertises")
        updateConnectionState(ConnTypes.CONNECTING)
        if !isScanning {
            startScan(reason: "reconnect")
        }
    }

    /// The saved glasses' peripheral, as this session or an earlier one knew it.
    private func savedGlassesPeripheral() -> CBPeripheral? {
        guard let name = UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME), !name.isEmpty else { return nil }
        if let known = discoveredPeripherals[name] { return known }
        guard centralManager?.state == .poweredOn, let id = savedPeripheralId(for: name) else { return nil }
        return centralManager?.retrievePeripherals(withIdentifiers: [id]).first
    }

    /// The glasses refused this phone: try again after `REFUSED_RETRY_SECONDS`.
    private func retryAfterRefusal() {
        Bridge.log("LIVE: Glasses refused this phone - reconnecting again in \(Int(REFUSED_RETRY_SECONDS))s")
        updateConnectionState(ConnTypes.CONNECTING)
        let workItem = DispatchWorkItem { [weak self] in
            self?.handleReconnection()
        }
        reconnectionWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + REFUSED_RETRY_SECONDS, execute: workItem)
    }

    // MARK: - L2CAP file channel

    /// Open the BES file CoC. CoreBluetooth does not expose PHY or connection-priority
    /// controls, so BES owns those link updates when this channel is established.
    /// Any open failure leaves FILE_READ GATT notifications active as the fallback.
    private func openL2capFileChannel() {
        guard l2capFileChannel == nil else { return }
        openL2capChannel(L2CAP_FILE_PSM)
    }

    /// Opens the channel on `psm` once no other open is in flight.
    private func openL2capChannel(_ psm: CBL2CAPPSM) {
        guard connectedPeripheral != nil, l2capOpeningPsm != psm, !l2capPendingPsms.contains(psm) else { return }
        l2capPendingPsms.append(psm)
        openNextL2capChannel()
    }

    private func openNextL2capChannel() {
        guard l2capOpeningPsm == nil, !l2capPendingPsms.isEmpty else { return }
        let psm = l2capPendingPsms.removeFirst()
        guard let peripheral = connectedPeripheral else {
            l2capPendingPsms = []
            return
        }
        l2capOpeningPsm = psm
        Bridge.log("LIVE: L2CAP: opening PSM \(String(format: "0x%02X", psm))")
        peripheral.openL2CAPChannel(psm)
    }

    private func attachL2capFileChannel(_ channel: CBL2CAPChannel) {
        closeL2capFileChannel()

        guard let peer = connectedPeripheral, let token = notificationIngress.capture(peer) else { return }
        let channelId = UUID()
        l2capFileChannelId = channelId
        if isMentraLive2 {
            attachLive2FileChannel(channel, channelId: channelId)
            return
        }
        // The ##…$$ K900 file frame is Mentra Live 1's, frozen in the field.
        let frames = K900FileFrameAssembler { [weak self] frame in
            // The reader thread keeps draining the stream (and returning CoC credits)
            // while the existing transfer state remains serialized on the main actor.
            DispatchQueue.main.async {
                guard let self, self.l2capFileChannelId == channelId else { return }
                self.receiveBleNotification(frame, token: token)
            }
        }
        let reader = MentraLiveL2capChannel(
            name: "file",
            channel: channel,
            onBytes: frames.add,
            onClose: { [weak self] in
                DispatchQueue.main.async {
                    guard let self, self.l2capFileChannelId == channelId else { return }
                    self.l2capFileChannel = nil
                    self.l2capFileChannelId = nil
                    Bridge.log("LIVE: L2CAP: channel closed; using GATT fallback")
                }
            }
        )
        l2capFileChannel = reader
        reader.start()
        Bridge.log("LIVE: L2CAP: channel open (PSM 0xC9)")
    }

    /// Mentra Live 2's file channel: raw file bytes, each file announced by a `file` request
    /// (`BluetoothFileLink`). Never the old frame, never its acks.
    private func attachLive2FileChannel(_ channel: CBL2CAPChannel, channelId: UUID) {
        let link = bluetoothFileLink
        let reader = MentraLiveL2capChannel(
            name: "file",
            channel: channel,
            onBytes: link.receiver.add,
            onClose: { [weak self] in
                link.receiver.channelClosed()
                DispatchQueue.main.async {
                    guard let self, self.l2capFileChannelId == channelId else { return }
                    self.closeL2capFileChannel()
                    Bridge.log("LIVE: L2CAP file: channel closed")
                }
            }
        )
        l2capFileChannel = reader
        bluetoothFileChannel.use(reader)
        // Files from the glasses arrive here; the ASG client takes none over Bluetooth yet, so the
        // phone sends it files over Wi-Fi only.
        GlassesTransport.shared.setFileLinks(Nodes.asg, [TransportWifiLink.shared])
        reader.start()
        GlassesTransport.shared.linkChanged()
        Bridge.log("LIVE: L2CAP file: channel open (PSM 0xC9)")
    }

    /// Mentra Live 2's file channel, as `bluetoothFileLink` reads it from any thread.
    private let bluetoothFileChannel = BluetoothFileChannelHolder()

    private final class BluetoothFileChannelHolder: BluetoothFileChannel {
        private let lock = NSLock()
        private var channel: MentraLiveL2capChannel?

        func use(_ channel: MentraLiveL2capChannel?) {
            lock.withLock { self.channel = channel }
        }

        func isUp() -> Bool {
            lock.withLock { channel != nil }
        }

        func send(_ bytes: Data) -> Bool {
            lock.withLock { channel }?.send(bytes) ?? false
        }
    }

    /// Mentra Live 2's files over Bluetooth, both ways; a received one goes where the old frame's did.
    private lazy var bluetoothFileLink = BluetoothFileLink(
        node: GlassesTransport.shared.messages, clock: GlassesTransport.shared.clock, channel: bluetoothFileChannel
    ) { [weak self] _, name, data in
        DispatchQueue.main.async { self?.handleBluetoothFile(name, data) }
    }

    /// A whole, checked file from Mentra Live 2: to its photo, incident relay or the received files.
    private func handleBluetoothFile(_ fileName: String, _ data: Data) {
        let id = (fileName as NSString).deletingPathExtension
        if let relay = bleIncidentLogRelays[id] {
            uploadBleIncidentLogRelay(relay: relay, fileName: fileName, data: data)
        } else if let photo = blePhotoTransfers.removeValue(forKey: id) {
            processAndUploadBlePhoto(photo, imageData: data)
        } else {
            saveReceivedFile(fileName: fileName, fileData: data, fileType: 0)
        }
    }

    private func closeL2capFileChannel() {
        l2capFileChannelId = nil
        let reader = l2capFileChannel
        l2capFileChannel = nil
        bluetoothFileChannel.use(nil)
        reader?.close()
    }

    /// Closes every L2CAP channel and forgets opens not yet done (the link went down).
    private func closeL2capChannels() {
        l2capOpeningPsm = nil
        l2capPendingPsms = []
        closeL2capFileChannel()
        messageChannelId = nil
        let channel = messageChannel
        messageChannel = nil
        channel?.close()
        messageChannelReopen.reset()
        GlassesTransport.shared.linkChanged()
    }

    /// The message channel closed, or didn't open, with GATT up: open it again later.
    private func reopenMessageChannelLater() {
        guard isMentraLive2, connectedPeripheral != nil, messageChannel == nil else { return }
        let delayMs = messageChannelReopen.closed()
        Bridge.log("LIVE: L2CAP message: channel closed; opening it again in \(delayMs) ms")
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
            guard let self, self.connectedPeripheral != nil else { return }
            self.openMessageChannel()
        }
    }

    // MARK: - L2CAP message channel (Mentra Live 2)

    /// Opens Mentra Live 2's message channel, on PSM 0xCB with `Envelope.maxBytes` messages: GATT
    /// is ready. Until it is open, messages wait in the glasses transport.
    private func openMessageChannel() {
        guard isMentraLive2, messageChannel == nil else { return }
        openL2capChannel(L2CAP_MESSAGE_PSM)
    }

    private func attachMessageChannel(_ channel: CBL2CAPChannel) {
        let old = messageChannel
        messageChannel = nil
        old?.close()

        let channelId = UUID()
        messageChannelId = channelId
        let reader = MessageReader(maxMessage: Envelope.maxBytes) { [weak self] payload in
            DispatchQueue.main.async {
                guard let self, self.messageChannelId == channelId else { return }
                self.processChannelMessage(payload)
            }
        }
        var opened: MentraLiveL2capChannel?
        opened = MentraLiveL2capChannel(
            name: "message",
            channel: channel,
            onBytes: { bytes in
                if !reader.add(bytes) { opened?.close() }
            },
            onClose: { [weak self] in
                DispatchQueue.main.async {
                    guard let self, self.messageChannelId == channelId else { return }
                    self.messageChannel = nil
                    self.messageChannelId = nil
                    opened = nil
                    GlassesTransport.shared.linkChanged()
                    Bridge.log("LIVE: L2CAP message: channel closed")
                    // GATT may still be up: then it opens again by itself (an offer meanwhile
                    // found this one still here).
                    self.reopenMessageChannelLater()
                }
            }
        )
        messageChannel = opened
        messageChannelReopen.opened()
        opened?.start()
        Bridge.log("LIVE: L2CAP message: channel open (largest message \(Envelope.maxBytes) B)")
        if let id = connectedPeripheral?.identifier.uuidString { GlassesTransport.shared.peer(id) }
        GlassesTransport.shared.linkChanged()
        handleLive2Ready()
        // Files follow their `file` request on the file channel.
        openL2capFileChannel()
    }

    /// Mentra Live 2 is ready: its message channel came up, or the ASG client restarted (a new
    /// `ses`) under it. What glasses_ready does on Mentra Live.
    private func handleLive2Ready() {
        guard isMentraLive2, messageChannel != nil else { return }
        readinessCompletedThisBleSession = true
        handleGlassesReady()
    }

    /// An envelope from Mentra Live 2's message channel, for the glasses transport, which
    /// acknowledges it and hands it on once.
    private func processChannelMessage(_ payload: Data) {
        guard let envelope = Envelope.decode(String(decoding: payload, as: UTF8.self)) else {
            Bridge.log("LIVE: L2CAP message: dropped \(payload.count) B that isn't an envelope")
            return
        }
        GlassesTransport.shared.receive(envelope, on: transportBluetoothLink)
    }

    /// Mentra Live 2, by the model ID its advertisement carries: the glasses connected now, or else
    /// the ones paired, which Wi-Fi alone may still reach while Bluetooth is down.
    private var isMentraLive2: Bool {
        let modelId = (connectedPeripheral ?? connectingPeripheral).flatMap { discoveredModelIds[$0.identifier] }
            ?? UserDefaults.standard.integer(forKey: PREFS_DEVICE_MODEL_ID)
        return modelId == MentraLivePairingAdvertisement.modelIdLive2
    }

    // MARK: - Mentra Live 2 messages

    /// Starts tracking one Mentra Live 2 message, whose delivery `afterQueuedMessagesDelivered` reports.
    private func trackLive2Message() -> String {
        channelMessageCounter += 1
        let id = "transport-\(channelMessageCounter)"
        lastTrackedMessageId = id
        lastTrackedDelivered = nil
        return id
    }

    /// `object` (an ASG client message) with its type as `type`.
    private func renamed(_ object: [String: Any], _ type: MessageType) -> [String: Any] {
        var body = object
        body["type"] = type.rawValue
        return body
    }

    /// True, logged, on Mentra Live 2, which has no message for Mentra Live's `command`.
    private func noLive2Message(_ command: String) -> Bool {
        guard isMentraLive2 else { return false }
        Bridge.log("LIVE: \(command) isn't a Mentra Live 2 message, not sent")
        return true
    }

    /// Event `type` to `to` through the glasses transport.
    private func sendLive2(_ to: String, _ type: MessageType, _ body: [String: Any]) -> Bool {
        let id = trackLive2Message()
        GlassesTransport.shared.send(to, type.rawValue, body) { [weak self] result in
            DispatchQueue.main.async {
                if !result.acked {
                    Bridge.log("LIVE: transport: \(type.rawValue) not delivered: \(result.reason ?? "?")")
                }
                self?.finishDelivery(id, delivered: result.acked)
            }
        }
        return true
    }

    /// Request `type` of `to`: `onAnswer` hears its answer on the main thread.
    private func requestLive2(
        _ to: String,
        _ type: MessageType,
        _ body: [String: Any],
        timeoutMs: Int64 = MessageNode.requestTimeoutMs,
        onAnswer: @escaping (MessageNode.Answer) -> Void
    ) -> Bool {
        let id = trackLive2Message()
        GlassesTransport.shared.messages.request(to, type.rawValue, body, timeoutMs: timeoutMs) { [weak self] answer in
            DispatchQueue.main.async {
                if !answer.ok {
                    Bridge.log("LIVE: transport: \(type.rawValue) failed: \(answer.code ?? "?") \(answer.message ?? "")")
                }
                if to == Nodes.asg, answer.ok { self?.noteLive2AsgSession() }
                onAnswer(answer)
                self?.finishDelivery(id, delivered: answer.code != Codes.unreachable)
            }
        }
        return true
    }

    /// Mentra Live 2: the settings the ASG client answers as requests, by type, each with the
    /// setting its settings_ack names.
    static let live2Settings: [MessageType: String] = [
        .setGalleryServerEnabled: "gallery_server",
        .saveInGalleryMode: "gallery_mode",
        .cameraFovSetting: "camera_fov",
        .cameraFovOverride: "camera_fov_override",
        .cameraFovOverrideRelease: "camera_fov_override",
        .cameraTuningConfig: "camera_tuning",
        .buttonPhotoSetting: "button_photo",
        .buttonVideoRecordingSetting: "button_video_recording",
        .buttonMaxRecordingTime: "button_max_recording_time",
    ]
    /// Longer than any SDK wait on a setting (an FOV change's is 45 s): the SDK's own wait ends it.
    static let live2SettingsTimeoutMs: Int64 = 60000
    /// Mentra Live 2: the IMU commands, which the ASG client answers as requests.
    static let live2ImuCommands: Set<MessageType> = [
        .imuSingle, .imuStreamStart, .imuStreamStop, .imuSubscribeGesture, .imuUnsubscribeGesture,
    ]

    /// A message to the ASG client from the generic path: its type must be a message type. The
    /// commands whose answer someone reads go as requests, each answer to its reader.
    private func sendLive2Json(_ json: [String: Any]) -> Bool {
        let name = json["type"] as? String ?? ""
        guard let type = MessageType(rawValue: name) else {
            Bridge.log("LIVE: transport: \(name.isEmpty ? "a message with no type" : name) isn't a Mentra Live 2 message, not sent")
            return false
        }
        if let setting = Self.live2Settings[type] {
            return requestLive2(Nodes.asg, type, json, timeoutMs: Self.live2SettingsTimeoutMs) { [weak self] answer in
                self?.emitSettingsAnswer(setting, request: json, answer)
            }
        }
        switch type {
        case .rgbLedControlOn, .rgbLedControlOff:
            return requestLive2(Nodes.asg, type, json) { answer in
                Self.emitRgbLedAnswer(request: json, answer)
            }
        case .besCrashReported:
            return requestLive2(Nodes.asg, type, json) { answer in
                Self.emitBesCrashReportedAck(request: json, answer)
            }
        case _ where Self.live2ImuCommands.contains(type):
            return requestLive2(Nodes.asg, type, json) { answer in
                if answer.ok {
                    Bridge.log("LIVE: IMU \(type.rawValue) acknowledged: \(answer.body ?? [:])")
                } else {
                    Bridge.log("LIVE: IMU error: \(answer.message ?? answer.code ?? "?")")
                }
            }
        default:
            return sendLive2(Nodes.asg, type, json)
        }
    }

    /// Mentra Live 2: the answer to a settings request, as `setting`'s settings_ack for the
    /// request's request_id. An ok with no body answers a setting sent with no request_id, which no
    /// one waits for.
    func emitSettingsAnswer(_ setting: String, request: [String: Any], _ answer: MessageNode.Answer) {
        var ack: [String: Any] = answer.ok
            ? answer.body ?? [:]
            : ["status": "error", "error_code": answer.code ?? Codes.failed,
               "error_message": answer.message ?? answer.code ?? Codes.failed]
        let requestId = request["request_id"] as? String ?? ""
        if answer.ok, ack.isEmpty, requestId.isEmpty { return }
        if ack["setting"] == nil { ack["setting"] = setting }
        if !requestId.isEmpty { ack["request_id"] = requestId }
        emitSettingsAck(ack)
    }

    /// Mentra Live 2: an RGB LED command's answer, as the rgb_led_control_response for its requestId.
    static func emitRgbLedAnswer(request: [String: Any], _ answer: MessageNode.Answer) {
        Bridge.sendRgbLedControlResponse(
            requestId: request["requestId"] as? String ?? "", success: answer.ok, error: answer.code
        )
    }

    /// Mentra Live 2: bes_crash_reported's answer, as the bes_crash_reported_ack the SDK waits for.
    static func emitBesCrashReportedAck(request: [String: Any], _ answer: MessageNode.Answer) {
        var ack: [String: Any] = [
            "incidentKey": request["incidentKey"] as? String ?? "",
            "reportId": request["reportId"] as? String ?? "",
            "ok": answer.ok,
        ]
        if !answer.ok { ack["error"] = answer.code ?? Codes.failed }
        Bridge.log("LIVE: bes_crash_reported_ack incidentKey=\(ack["incidentKey"] ?? "") ok=\(answer.ok) \(answer.code ?? "")")
        Bridge.sendTypedMessage("bes_crash_reported_ack", body: ack)
    }

    /// Mentra Live 2: the ASG client's session, which payloads naming a session (`sid`) carry, as
    /// Mentra Live's glasses_ready tells it: stream control and the Wi-Fi protocol start under it.
    private func noteLive2AsgSession() {
        guard let ses = GlassesTransport.shared.messages.session(Nodes.asg) else { return }
        let sid = Self.live2Sid(ses)
        guard sid != glassesSessionId else { return }
        glassesSessionId = sid
        streamControlVersion = 1
        Bridge.sendTypedMessage("wifi_protocol_session_ready", body: ["sid": sid])
        Bridge.sendTypedMessage("stream_control_ready", body: ["sid": sid, "streamControlVersion": 1])
    }

    /// A session as payloads name it (sid): eight hex digits, as the ASG client writes its own.
    static func live2Sid(_ ses: Int64) -> String {
        String(format: "%08llx", ses)
    }

    /// Request `type` of the BES: its ok goes to the BES reader.
    @discardableResult
    private func requestLive2Bes(_ type: MessageType, _ body: [String: Any]) -> Bool {
        requestLive2(Nodes.bes, type, body) { [weak self] answer in
            if answer.ok { self?.handleLive2BesMessage(type.rawValue, answer.body ?? [:]) }
        }
    }

    /// Sets one BES switch by name (bodies.set_switch); the ok carries every switch.
    private func setLive2Switch(_ name: String, _ on: Bool) {
        requestLive2Bes(.setSwitch, [name: on])
    }

    /// One event from Mentra Live 2, read by its type: the BES's by the K900 reader, the ASG
    /// client's (and the BES's bare pairing messages) by the JSON reader.
    func handleLive2Event(_ event: MessageNode.Event) {
        guard let type = MessageType(rawValue: event.type) else {
            Bridge.log(MessageNode.unhandledLine(event.type, event.from, 0))
            return
        }
        if event.from == Nodes.bes, !Self.besPairingTypes.contains(type) {
            handleLive2BesMessage(type.rawValue, event.body)
            return
        }
        if event.from == Nodes.asg { noteLive2AsgSession() }
        processJsonObject(renamed(event.body, type))
    }

    /// The BES's pairing messages, read with the ASG client's by the JSON reader.
    static let besPairingTypes: Set<MessageType> = [.pairing, .pairingModeStarted, .pairingModeEnded, .classicLink]

    /// A BES message or reply of `type` with its body, to the K900 reader.
    private func handleLive2BesMessage(_ type: String, _ body: [String: Any]) {
        handleK900Command(type, json: body, body: body, object: body, raw: body, status: 0)
    }

    /// The message channel, as the glasses transport's Bluetooth link to the BES and through it to
    /// the ASG client: one envelope per channel message.
    private let transportBluetoothLink = TransportBluetoothLink()

    /// The transport calls it from any thread while it holds its own lock, so it never waits for
    /// the main thread: it keeps its own copy of the channel, which MentraLive updates, and the
    /// channel's `send` only queues the bytes for the channel's thread.
    private final class TransportBluetoothLink: MessageLink {
        let name = GlassesTransport.bluetooth
        private let lock = NSLock()
        private var channel: MentraLiveL2capChannel?
        private var maxMessage = 0

        func use(_ channel: MentraLiveL2capChannel?, max: Int) {
            lock.withLock {
                self.channel = channel
                maxMessage = max
            }
        }

        func isUp() -> Bool {
            lock.withLock { channel != nil }
        }

        func send(_ frame: String) -> Bool {
            let (channel, max) = lock.withLock { (self.channel, maxMessage) }
            guard let channel, let bytes = MessageFraming.encode(Data(frame.utf8), maxMessage: max) else { return false }
            return channel.send(bytes)
        }
    }

    // MARK: - Data Processing

    /// Internal so native integration tests can replay the actual BLE receive path.
    func processReceivedData(_ data: Data) {
        guard data.count > 0 else { return }

        let bytes = [UInt8](data)

        // Log first few bytes for debugging
        let hexString = data.prefix(16).map { String(format: "%02X ", $0) }.joined()
        // Bridge.log("LIVE: Processing data packet, first \(min(data.count, 16)) bytes: \(hexString)")

        // Check for K900 protocol format (starts with ##)
        if data.count >= 7, bytes[0] == 0x23, bytes[1] == 0x23 {
            processK900ProtocolData(data)
            return
        }

        // Check for JSON data
        if bytes[0] == 0x7B { // '{'
            if let jsonString = String(data: data, encoding: .utf8),
               jsonString.hasPrefix("{"), jsonString.hasSuffix("}")
            {
                processJsonMessage(jsonString)
            }
        }
    }

    private func processK900ProtocolData(_ data: Data) {
        let bytes = [UInt8](data)

        let commandType = bytes[2]

        // Check if this is a file transfer packet
        if commandType == K900ProtocolUtils.CMD_TYPE_PHOTO
            || commandType == K900ProtocolUtils.CMD_TYPE_VIDEO
            || commandType == K900ProtocolUtils.CMD_TYPE_AUDIO
            || commandType == K900ProtocolUtils.CMD_TYPE_DATA
        {
            // Debug: Log the raw data
            // let hexDump = data.prefix(64).map { String(format: "%02X ", $0) }.joined()
            // Bridge.log("📦 Raw file packet data length=\(data.count), first 64 bytes: \(hexDump)")

            // The data IS the file packet - it starts with ## and contains the full file packet structure
            if let packetInfo = K900ProtocolUtils.extractFilePacket(data) {
                processFilePacket(packetInfo)
            } else {
                Bridge.log("Failed to extract or validate file packet")
                // BES chip handles ACKs automatically
            }

            return // Exit after processing file packet
        }

        if commandType == K900ProtocolUtils.CMD_TYPE_BINARY_MSG {
            processBinaryWireFrame(data)
            return
        }

        // Auto-detect the length endianness so we parse both legacy big-endian and wire-v2
        // little-endian frames, and learn the glasses' endianness for future outbound frames.
        let detected = k900DetectStringLength(bytes)
        let payloadLength = detected?.length ?? (Int(bytes[3]) | (Int(bytes[4]) << 8))
        if let detected {
            peerK900Le = detected.isLe
        }

        // Bridge.log(
        //     "K900 Protocol - Command: 0x\(String(format: "%02X", commandType)), Payload length: \(payloadLength)"
        // )

        // Extract payload if it's JSON data
        if commandType == 0x30, data.count >= payloadLength + 7 {
            if bytes[5 + payloadLength] == 0x24, bytes[6 + payloadLength] == 0x24 {
                let payloadData = data.subdata(in: 5 ..< (5 + payloadLength))
                if let payloadString = String(data: payloadData, encoding: .utf8) {
                    processJsonMessage(payloadString)
                }
            }
        }
    }

    private func processJsonMessage(_ jsonString: String) {
        // Bridge.log("Got JSON from glasses: \(jsonString)")

        do {
            guard let data = jsonString.data(using: .utf8),
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            else {
                return
            }

            processJsonObject(json)
        } catch {
            Bridge.log("Error parsing JSON: \(error)")
        }
    }

    private func processJsonObject(_ incoming: [String: Any]) {
        guard let json = expandCompactWireJson(incoming) else {
            Bridge.log("LIVE: Rejected unsupported compact wire form")
            return
        }
        // Log ALL incoming JSON objects for debugging
        // Bridge.log("LIVE: DEBUG: processJsonObject: \(json)")
        BleTraceLogger.logJson(direction: "glasses_to_phone", layer: "sdk_ble_event", payload: json)

        if MessageChunker.isChunkedMessage(json) {
            processChunkedJsonObject(json)
            return
        }

        // Check for K900 command format
        if let command = json["C"] as? String {
            processK900JsonMessage(json)
            return
        }

        guard let type = json["type"] as? String else {
            // Bridge.log("⚠️ JSON has no 'type' field and no 'C' field - ignoring")
            return
        }

        // Check if this is an ACK response first (for our phone → glasses messages)
        if type == "msg_ack", !isMentraLive2 {
            if let mId = json["mId"] as? Int {
                Bridge.log("LIVE: Received msg_ack for mId: \(mId)")
                finishDelivery(String(mId), delivered: true)
                if String(mId) == pending?.id {
                    Bridge.log("LIVE: Received expected ACK! clearing pending")
                    pending = nil
                    // Cancel the retry timer
                    pendingMessageTimer?.invalidate()
                    pendingMessageTimer = nil
                } else if pending?.id != nil {
                    Bridge.log(
                        "LIVE: Received unexpected ACK! expected: \(pending!.id), received: \(mId)"
                    )
                }
            }
            return // Don't send ACK for ACKs!
        }

        // Check for message ID that needs ACK (glasses → phone)
        // But only if it's NOT an ACK message
        if !isMentraLive2, let mId = json["mId"] as? Int {
            Bridge.log("LIVE: Received message with mId: \(mId) - sending ACK back to glasses")
            sendAckToGlasses(messageId: mId)
        }

        switch type {
        case "hotspot_keepalive":
            // Sent every few seconds while the glasses hotspot is up. Receiving it is the whole
            // point: each BLE notification lets iOS run this app a little longer, so a gallery or
            // OTA download over the hotspot keeps going while backgrounded or locked.
            return

        case "glasses_ready":
            // A queued glasses_ready from the connection just left for a pairing window
            // must not count as a session. Only accept readiness on a live GATT.
            if pairingStore.isPaused && connectedPeripheral == nil {
                Bridge.log("LIVE: Ignoring stale glasses_ready during pairing pause")
                return
            }
            let sid = (json["sid"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let readyId = (json["readyId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            if let readyId, isRepeatedGlassesReady(readyId: readyId, sid: sid) {
                Bridge.log("LIVE: Ignoring repeated glasses_ready for readiness exchange \(readyId) - the glasses did not reset for it")
                return
            }
            if readyId != nil, readyId == pendingReadyId {
                pendingReadyId = nil
            }
            readyGlassesSessionId = sid
            // glasses_ready is a REMOTE wire-session reset: the glasses ran
            // onTransportReset() before sending it, so their side is back on legacy
            // framing regardless of what this side negotiated earlier. Start a fresh
            // wire epoch (clears v2-active state that would otherwise gate the
            // handshake off), then negotiate from the caps this message advertises.
            resetWireNegotiationState()
            parsePeerWireCaps(json)
            maybeSendWireHandshake()
            // Record the session id BEFORE marking ready: an unsolicited glasses_ready
            // already runs this full remote-reset flow, so recording (not re-triggering)
            // is correct here; version_info detection covers the restart case.
            glassesSessionId = sid
            streamControlVersion = json["streamControlVersion"] as? Int ?? 0
            Bridge.sendTypedMessage(
                "wifi_protocol_session_ready",
                body: ["sid": glassesSessionId ?? ""]
            )
            readinessCompletedThisBleSession = true
            Bridge.sendTypedMessage("stream_control_ready", body: [
                "sid": json["sid"] as? String ?? "",
                "streamControlVersion": streamControlVersion,
            ])
            handleGlassesReady()

        case "battery_status":
            // Percent only (the glasses send it as "percent"; the old "level" read never
            // matched). battery_status derives from hm_batv, which carries no charge bit —
            // older glasses fabricate `charging` from a voltage threshold. Charging state
            // comes exclusively from the PMU charg bit in the sr_hrt heartbeat.
            let level = json["percent"] as? Int ?? json["level"] as? Int ?? batteryLevel
            updateBatteryStatus(level: level, isCharging: charging)

        case "glasses_heat":
            // Sent on every change: "hot" stops and refuses camera work until the glasses cool.
            let heat = (json["state"] as? String).flatMap(GlassesHeat.init(rawValue:)) ?? .ok
            Bridge.log("LIVE: Glasses heat \(heat.rawValue) (SoC \(json["cpuC"] as? Double ?? -1) °C)")
            DeviceStore.shared.apply("glasses", "heat", heat.rawValue)

        case "voice_activity_detection_status":
            let enabled = json["voiceActivityDetectionEnabled"] as? Bool
                ?? BluetoothSdkDefaults.voiceActivityDetectionEnabled
            handleVoiceActivityDetectionStatus(enabled: enabled)

        case "speaking_status":
            let speaking = json["speaking"] as? Bool ?? false
            handleSpeakingStatus(speaking: speaking)

        case "wifi_status", MessageType.wifi.rawValue:
            let connected = json["connected"] as? Bool ?? false
            let ssid = json["ssid"] as? String ?? ""
            let ip = json["local_ip"] as? String ?? ""
            // Provisioning failure reason (e.g. connect_timeout). Sticky: routine
            // error-less status updates (link-state debounce, request_wifi_status)
            // must not clear a failure nothing recovered from — only a newer error
            // or a successful connection overwrites it.
            let wifiError = json["error"] as? String ?? ""
            if !wifiError.isEmpty {
                Bridge.log("LIVE: 🌐 WiFi provisioning error from glasses: \(wifiError)")
                DeviceStore.shared.apply("glasses", "wifiError", wifiError)
            } else if connected {
                DeviceStore.shared.apply("glasses", "wifiError", "")
            }
            updateWifiStatus(connected: connected, ssid: ssid, ip: ip, error: wifiError.isEmpty ? nil : wifiError)

        case "wifi_forget_result":
            guard wifiResponseEnvelopeIsValid(json, allowLegacy: true) else { return }
            Bridge.sendWifiForgetResult(
                requestId: json["requestId"] as? String ?? "",
                sid: json["sid"] as? String ?? "",
                ssid: json["ssid"] as? String ?? "",
                protocolVersion: (json["protocol_version"] as? NSNumber)?.intValue ?? 0,
                outcome: json["outcome"] as? String ?? "",
                legacyDispatched: json["dispatched"] as? Bool,
                connected: json["connected"] as? Bool,
                currentSsid: json["current_ssid"] as? String ?? "",
                localIp: json["local_ip"] as? String ?? "",
                error: (json["error"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            )

        case "saved_wifi_networks":
            guard wifiResponseEnvelopeIsValid(json, allowLegacy: false) else { return }
            guard let networks = json["networks"] as? [String] else { return }
            Bridge.sendSavedWifiNetworks(
                requestId: json["requestId"] as? String ?? "",
                sid: json["sid"] as? String ?? "",
                protocolVersion: (json["protocol_version"] as? NSNumber)?.intValue ?? 0,
                outcome: json["outcome"] as? String ?? "",
                networks: networks,
                error: (json["error"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            )

        case "hotspot_status_update", MessageType.hotspot.rawValue:
            let enabled = json["hotspot_enabled"] as? Bool ?? false
            let ssid = json["hotspot_ssid"] as? String ?? ""
            let password = json["hotspot_password"] as? String ?? ""
            let ip = json["hotspot_gateway_ip"] as? String ?? ""
            let frequency = json["hotspot_frequency"] as? Int ?? 0
            updateHotspotStatus(enabled: enabled, ssid: ssid, password: password, ip: ip, frequency: frequency)

        case "hotspot_error":
            let errorMessage = json["error_message"] as? String ?? "Unknown hotspot error"
            let timestamp =
                json["timestamp"] as? Int64 ?? Int64(Date().timeIntervalSince1970 * 1000)
            handleHotspotError(errorMessage: errorMessage, timestamp: timestamp)

        case "wifi_scan_result":
            handleWifiScanResult(json)

        case "stream_status":
            emitRtmpStreamStatus(json)

        case "video_recording_status":
            emitVideoRecordingStatus(json)

        case "media_success", "media_error":
            Bridge.sendMediaUploadEvent(type: type, values: json)

        case "photo_status":
            emitPhotoStatus(json)

        case "camera_status":
            emitCameraStatus(json)

        case "photo_response":
            emitPhotoResponse(json)

        case "gallery_status":
            let photoCount = json["photos"] as? Int ?? 0
            let videoCount = json["videos"] as? Int ?? 0
            let totalCount = json["total"] as? Int ?? 0
            let totalSize = json["total_size"] as? Int64 ?? 0
            let hasContent = json["has_content"] as? Bool ?? false
            let cameraBusy = Self.galleryCameraBusy(json)
            let cameraBusyReason = Self.galleryCameraBusyReason(json)
            handleGalleryStatus(
                photoCount: photoCount, videoCount: videoCount,
                totalCount: totalCount, totalSize: totalSize,
                hasContent: hasContent,
                cameraBusy: cameraBusy,
                cameraBusyReason: cameraBusyReason
            )

        case "settings_ack":
            emitSettingsAck(json)

        case "button_press", MessageType.button.rawValue:
            handleButtonPress(json)

        // Removed: version_info_1, version_info_2, and version_info cases
        // Now handled by flexible parsing in the default case below

        case "touch_event":
            let gestureName = json["gesture_name"] as? String ?? "unknown"
            let timestamp = parseTimestamp(json["timestamp"])
            let deviceModel = json["device_model"] as? String ?? deviceModel
        // Bridge.sendTouchEvent(
        //     deviceModel: deviceModel, gestureName: gestureName, timestamp: timestamp
        // )

        case "sr_tpevt":
            // K900 touchpad event - convert to touch_event for frontend
            if let bodyObj = json["B"] as? [String: Any],
               let gestureType = bodyObj["type"] as? Int
            {
                if let gestureName = mapK900GestureType(gestureType) {
                    Bridge.log(
                        "LIVE: 👆 K900 touchpad event - Type: \(gestureType) -> \(gestureName)"
                    )
                    Bridge.sendTouchEvent(
                        deviceModel: "Mentra Live",
                        gestureName: gestureName,
                        timestamp: Int64(Date().timeIntervalSince1970 * 1000)
                    )
                } else {
                    Bridge.log("Unknown K900 gesture type: \(gestureType)")
                }
            }

        case "swipe_volume_status", MessageType.swipeVolume.rawValue:
            let enabled = json["enabled"] as? Bool ?? false
            let timestamp = parseTimestamp(json["timestamp"])
            Bridge.sendSwipeVolumeStatus(enabled: enabled, timestamp: timestamp)

        case "switch_status":
            let switchType = (json["switch_type"] as? Int) ?? (json["switchType"] as? Int) ?? -1
            let switchValue = (json["switch_value"] as? Int) ?? (json["switchValue"] as? Int) ?? -1
            let timestamp = parseTimestamp(json["timestamp"])
            handleSwitchStatus(switchType: switchType, value: switchValue, timestamp: timestamp)

        case "rgb_led_control_response":
            let requestId = json["requestId"] as? String ?? ""
            let state = json["state"] as? String
            let success = state == "success" || json["success"] as? Bool == true
            let error = json["errorCode"] as? String ?? json["error"] as? String
            Bridge.sendRgbLedControlResponse(requestId: requestId, success: success, error: error)

        case "stream_controller_probe":
            if let response = StreamControllerProbe.response(json) {
                // BES buffers non-waking commands when MTK enters standby, even while
                // its streaming CPU lease is held. The current probe needs a live reply.
                sendJson(response, wakeUp: true)
            }

        case "pong":
            Bridge.log("LIVE: Received pong response - connection healthy")

        case "entering_pairing_mode", MessageType.pairingModeStarted.rawValue:
            let windowMs = json["window_ms"] as? Int
            let windowId = json["window_id"] as? Int
            let ownerRetained = json["owner_retained"] as? Bool ?? false
            let enterReason = json["reason"] as? String ?? "user_gesture"
            Bridge.log(
                "PAIRFLOW: entering_pairing_mode reason=\(enterReason) window_ms=\(windowMs ?? -1) window_id=\(windowId ?? -1) owner_retained=\(ownerRetained)"
            )
            var enterBody: [String: Any] = [
                "window_ms": windowMs ?? MentraLiveConnectionAttemptPolicy.defaultPairingWindowMs,
                "reason": enterReason,
                "owner_retained": ownerRetained,
            ]
            if let windowId { enterBody["window_id"] = windowId }
            Bridge.sendTypedMessage("entering_pairing_mode", body: enterBody)
            let explicitAttempt = isExplicitPairingAttempt()
            let deviceId = connectedPeripheral?.name ?? UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME) ?? ""
            let enterTransition = pairingStore.update("entering_pairing_mode") {
                $0.onEnteringPairingMode(
                    windowMs: windowMs,
                    windowId: windowId,
                    ownerRetained: ownerRetained,
                    explicitAttempt: explicitAttempt,
                    deviceId: deviceId,
                    nowMs: MentraLivePairingStateStore.nowMs()
                )
            }
            applyPairingTransition(enterTransition)

        case MessageType.pairingModeEnded.rawValue:
            let endedReason = json["reason"] as? String
            let endedWindowId = json["window_id"] as? Int
            Bridge.log("PAIRFLOW: pairing_mode_ended reason=\(endedReason ?? "-") window_id=\(endedWindowId ?? -1)")
            var endedBody: [String: Any] = ["reason": endedReason ?? ""]
            if let endedWindowId { endedBody["window_id"] = endedWindowId }
            Bridge.sendTypedMessage("pairing_mode_ended", body: endedBody)
            let endedTransition = pairingStore.update("pairing_mode_ended") {
                $0.onPairingModeEnded(reason: endedReason, windowId: endedWindowId)
            }
            applyPairingTransition(endedTransition)

        case "pairing_info", MessageType.pairing.rawValue:
            Bridge.log(
                "PAIRFLOW: pairing_info secure=\(json["secure_pairing_capable"] as? Bool ?? false) classic_ready=\(json["classic_bond_ready"] as? Bool ?? false) had_previous=\(json["had_previous_bond"] as? Bool ?? false) transfer=\(json["ownership_transfer"] as? Bool ?? false) owner_committed=\(json["owner_committed"] as? Bool ?? false) auto_audio=\(json["auto_audio"] as? Bool ?? false) code=<redacted>"
            )
            let ownerCommitted = json["owner_committed"] as? Bool == true
            // Legacy firmware that omits this field is not secure-capable.
            let securePairingCapable = json["secure_pairing_capable"] as? Bool ?? false
            // Read before any readiness below: the audio wait of a pairing depends on it.
            pairingInfoAutoAudio = json["auto_audio"] as? Bool ?? false
            rememberSecureFirmware(securePairingCapable)
            rememberFormerOwnerKeys(json["former_owner_keys"] as? Bool ?? false)
            if MentraLiveConnectionAttemptPolicy.pairingInfoShowsOpenWindow(
                explicitPairing: isExplicitPairingAttempt(),
                securePairingCapable: securePairingCapable,
                ownershipTransfer: json["ownership_transfer"] as? Bool ?? false,
                ownerCommitted: ownerCommitted
            ) {
                // A reconnect that joined an open window (it was not connected when the window
                // opened, so no entering_pairing_mode reached it): pause as for that notice. The
                // glasses keep this phone's keys, so this is never owner loss.
                let deviceId = connectedPeripheral?.name ?? UserDefaults.standard.string(forKey: PREFS_DEVICE_NAME) ?? ""
                let windowTransition = pairingStore.update("pairing_info_window_open") {
                    $0.onEnteringPairingMode(
                        windowMs: nil,
                        windowId: nil,
                        ownerRetained: true,
                        explicitAttempt: false,
                        deviceId: deviceId,
                        nowMs: MentraLivePairingStateStore.nowMs()
                    )
                }
                Bridge.log("PAIRFLOW: pairing_info shows an open window on an automatic link effect=\(windowTransition.effect)")
                applyPairingTransition(windowTransition)
                return
            }
            if securePairingCapable {
                pairingInfoSeenThisSession = true
                cancelSecureFirmwareRefresh()
                sendPairingSessionMessages(reason: "pairing_info")
            }
            // Readiness parked on an unknown capability: this pairing_info decides the rule.
            var legacyReadiness = false
            if awaitingPairingInfoForUnknownCapability {
                cancelUnknownCapabilityWait()
                if securePairingCapable {
                    pairFlow("readiness", "capability=unknown pairing_info=secure action=await_owner_commit")
                    awaitingSecurePairingConfirmation = true
                    if !ownerCommitted { armSecurePairingWait() }
                } else {
                    pairFlow("readiness", "capability=unknown pairing_info=legacy action=ready")
                    legacyReadiness = true
                }
            }
            // Only owner_committed proves the bond. secure_pairing_capable is a capability flag
            // readable on the unencrypted window session.
            if MentraLiveConnectionAttemptPolicy.pairingInfoConfirmsOwner(ownerCommitted: ownerCommitted) {
                securePairingConfirmed = true
                cancelSecurePairingWait()
                if awaitingSecurePairingConfirmation {
                    Bridge.log("LIVE: pairing_info owner_committed — reporting ready")
                    markFullyBooted()
                }
            }
            if legacyReadiness { markFullyBooted() }
            Bridge.sendPairingInfo(
                hadPreviousBond: json["had_previous_bond"] as? Bool ?? false,
                pairingCode: json["pairing_code"] as? String,
                classicBondReady: json["classic_bond_ready"] as? Bool ?? false,
                securePairingCapable: securePairingCapable,
                protocolVersion: json["protocol_version"] as? Int ?? 1,
                ownershipTransfer: json["ownership_transfer"] as? Bool ?? false,
                ownerCommitted: ownerCommitted,
                autoAudio: json["auto_audio"] as? Bool
            )

        case MessageType.classicLink.rawValue:
            // The glasses' own view of the phone's A2DP and HFP links to them. Preferred over
            // the phone's audio route, which another Bluetooth audio device can hold.
            let a2dp = json["a2dp"] as? Bool ?? false
            let hfp = json["hfp"] as? Bool ?? false
            pairFlow("classic_link", "a2dp=\(a2dp) hfp=\(hfp)")
            audioSetup.classicLink(a2dp: a2dp, hfp: hfp)
            refreshAudioSetup(trigger: "classic_link")
            #if !os(macOS)
                if !AudioSessionMonitor.glassesReportClassicLink {
                    // From now on the phone signals come from passive route observation, never
                    // from the category probe. Re-read them that way.
                    AudioSessionMonitor.glassesReportClassicLink = true
                    DeviceManager.shared.checkCurrentAudioDevice()
                }
            #endif

        case "imu_response", "imu_stream_response", "imu_gesture_response",
             "imu_gesture_subscribed", "imu_ack", "imu_error":
            // Handle IMU-related responses
            handleImuResponse(json)

        case "ble_photo_ready":
            processBlePhotoReady(json)

        case "ble_photo_complete":
            processBlePhotoComplete(json)

        case "file_announce":
            handleFileTransferAnnouncement(json)

        case "transfer_timeout":
            handleTransferTimeout(json)

        case "transfer_failed":
            handleTransferFailed(json)

        case "mtk_update_complete":
            Bridge.log("💾 Received MTK update complete from ASG client")

            let updateMessage =
                json["message"] as? String ?? "MTK firmware updated. Please restart glasses."
            let timestamp = parseTimestamp(json["timestamp"])

            Bridge.log("🔄 MTK Update Message: \(updateMessage)")

            // Send to React Native via Bridge
            Bridge.sendMtkUpdateComplete(message: updateMessage, timestamp: timestamp)

        case "ota_start_ack":
            // Glasses acknowledged receipt of ota_start — phone can cancel its retry timer
            Bridge.log("LIVE: 📱 Received ota_start_ack from glasses")
            Bridge.sendOtaStartAck()

        case "bes_crash_detected", "bes_crash_reported_ack":
            let ok = json["ok"].map { "\($0)" } ?? "-"
            Bridge.log("LIVE: \(type) incidentKey=\(json["incidentKey"] as? String ?? "") state=\(json["state"] as? String ?? "-") ok=\(ok)")
            Bridge.sendTypedMessage(type, body: json)

        case "ota_status":
            // Short keys (sid/ts/cs/st/sq/sp/op/err) are used by new firmware to keep BLE payload small.
            // Verbose keys (session_id/total_steps/…) are the fallback for older firmware.
            let osSessionId = json["sid"] as? String ?? json["session_id"] as? String ?? ""
            let osTotalSteps = json["ts"] as? Int ?? json["total_steps"] as? Int ?? 0
            let osCurrentStep = json["cs"] as? Int ?? json["current_step"] as? Int ?? 0
            let osStepType = json["st"] as? String ?? json["step_type"] as? String ?? "apk"
            let osPhase = json["phase"] as? String ?? "download"
            let osStepPercent = json["sp"] as? Int ?? json["step_percent"] as? Int ?? 0
            let osOverallPercent = json["op"] as? Int ?? json["overall_percent"] as? Int ?? 0
            let osStatus = json["status"] as? String ?? "idle"
            let osErrorMessage = json["err"] as? String ?? json["error_message"] as? String

            // If the glasses started a new session, drop any leftover state from the old
            // one before caching the new values. Without this, lastBesOtaProgress would
            // stay at e.g. 95 from the previous session and cause us to silently skip the
            // first few percent of the new BES install.
            if !osSessionId.isEmpty, let prevSid = cachedOtaSessionId, prevSid != osSessionId {
                resetOtaCache()
            }

            cachedOtaSessionId = osSessionId
            cachedOtaTotalSteps = osTotalSteps
            cachedOtaCurrentStep = osCurrentStep
            if let seq = json["sq"] as? [String] ?? json["step_sequence"] as? [String], !seq.isEmpty {
                cachedOtaStepSequence = seq
            }
            updateBesOtaHeartbeatGuard(stepType: osStepType, phase: osPhase, status: osStatus)

            Bridge.log("LIVE: 📱 OTA status - step \(osCurrentStep)/\(osTotalSteps) \(osPhase) \(osStatus) \(osOverallPercent)%")

            let glassesTimeMs = (json["glasses_time_ms"] as? NSNumber)?.int64Value ?? 0
            Bridge.sendOtaStatus(
                sessionId: osSessionId,
                totalSteps: osTotalSteps,
                currentStep: osCurrentStep,
                stepType: osStepType,
                phase: osPhase,
                stepPercent: osStepPercent,
                overallPercent: osOverallPercent,
                status: osStatus,
                errorMessage: osErrorMessage,
                glassesTimeMs: glassesTimeMs > 0 ? glassesTimeMs : nil,
                bytesDownloaded: (json["bytes_downloaded"] as? NSNumber)?.int64Value
            )

        case "ota_progress":
            // Legacy glasses firmware: map to unified ota_status (single RN path).
            let legacyStage = json["stage"] as? String ?? "download"
            let legacyStatus = json["status"] as? String ?? "PROGRESS"
            let legacyProgress = json["progress"] as? Int ?? 0
            let currentUpdate = json["current_update"] as? String ?? "apk"
            let err = json["error_message"] as? String
            let legacyPhase: String = legacyStage == "install" ? "install" : "download"
            let unified: String
            if legacyStatus == "FAILED" {
                unified = "failed"
            } else if legacyStatus == "FINISHED" {
                unified = "complete"
            } else {
                unified = "in_progress"
            }
            updateBesOtaHeartbeatGuard(stepType: currentUpdate, phase: legacyPhase, status: unified)
            Bridge.log(
                "LIVE: 📱 Legacy ota_progress → ota_status: \(legacyStage) \(legacyStatus) \(legacyProgress)%"
            )
            Bridge.sendOtaStatus(
                sessionId: "",
                totalSteps: 1,
                currentStep: 1,
                stepType: currentUpdate,
                phase: legacyPhase,
                stepPercent: legacyProgress,
                overallPercent: legacyProgress,
                status: unified,
                errorMessage: err
            )

        default:
            // Flexible version_info parsing - handle any version_info* message
            if type.hasPrefix("version_info") {
                Bridge.log("LIVE: Received \(type)")
                versionInfoRequestSession = nil

                // A new process can report its build before glasses_ready resets the
                // wire epoch. Publish its pending readiness before those version fields
                // can complete OTA and trigger the next request.
                handleGlassesSessionId(json)

                // Extract all fields from JSON (except "type")
                var fields: [String: Any] = [:]
                fields["version_info_type"] = type
                for (key, value) in json {
                    if key != "type" {
                        fields[key] = value
                    }
                }

                // Update local fields for any we recognize
                if let packageName = nonEmptyStringValue(fields, "package_name") {
                    DeviceStore.shared.apply("glasses", "packageName", packageName)
                }
                if let appVersion = fields["app_version"] as? String {
                    DeviceStore.shared.apply("glasses", "appVersion", appVersion)
                }
                if let buildNumber = fields["build_number"] as? String {
                    isNewVersion = (Int(buildNumber) ?? 0) >= 5
                    DeviceStore.shared.apply("glasses", "buildNumber", buildNumber)
                }
                if let deviceModel = fields["device_model"] as? String {
                    DeviceStore.shared.apply("glasses", "deviceModel", deviceModel)
                }
                if let androidVersion = fields["android_version"] as? String {
                    DeviceStore.shared.apply("glasses", "androidVersion", androidVersion)
                }
                if let otaVersionUrl = fields["ota_version_url"] as? String {
                    DeviceStore.shared.apply("glasses", "otaVersionUrl", otaVersionUrl)
                }
                if let firmwareVersion = fields["firmware_version"] as? String {
                    DeviceStore.shared.apply("glasses", "firmwareVersion", firmwareVersion)
                }
                if let besFirmwareVersion = fields["bes_fw_version"] as? String {
                    DeviceStore.shared.apply("glasses", "besFirmwareVersion", besFirmwareVersion)
                }
                if let mtkFirmwareVersion = fields["mtk_fw_version"] as? String {
                    // MTK firmware version (e.g., "20241130")
                    // Note: Stored separately from BES version for OTA patch matching
                    DeviceStore.shared.apply("glasses", "mtkFirmwareVersion", mtkFirmwareVersion)
                }
                if let systemTimeMs = fields["system_time_ms"] as? NSNumber {
                    DeviceStore.shared.apply("glasses", "systemTimeMs", systemTimeMs.int64Value)
                }
                applyAppCapabilities(fields)
                if let bluetoothMacAddress = nonEmptyStringValue(fields, "bt_mac_address") {
                    recordWifiAdbPeerIdentity(bluetoothMacAddress)
                    DeviceStore.shared.apply("glasses", "bluetoothMacAddress", bluetoothMacAddress)
                }
                if let wifiMacAddress = nonEmptyStringValue(fields, "wifi_mac_address") {
                    DeviceStore.shared.apply("glasses", "wifiMacAddress", wifiMacAddress)
                }
                if let serialNumber = nonEmptyStringValue(fields, "serial_number") {
                    DeviceStore.shared.apply("glasses", "serialNumber", serialNumber)
                }
                if let systemTimeMs = fields["system_time_ms"] as? NSNumber {
                    DeviceStore.shared.apply("glasses", "systemTimeMs", systemTimeMs.int64Value)
                }

                // Negotiate wire caps from ANY version_info chunk, not only the one
                // carrying build_number: the glasses put wire_caps in version_info_3
                // (firmware chunk) while build_number travels in version_info_1, so
                // gating negotiation on build_number silently discards the caps.
                // parsePeerWireCaps no-ops without a wire_caps key and
                // maybeSendWireHandshake gates on caps + build + not-yet-queued, so
                // running them per chunk is safe.
                parsePeerWireCaps(json)
                maybeSendWireHandshake()

                Bridge.sendVersionInfo(fields, responseChunk: type)
            } else {
                Bridge.log("Unhandled message type: \(type)")
            }
        }
    }

    private func processChunkedJsonObject(_ json: [String: Any]) {
        guard let info = MessageChunker.getChunkInfo(json) else {
            Bridge.log("LIVE: Received malformed chunked message from glasses")
            return
        }

        guard let reassembled = incomingChunkReassembler.addChunk(info) else {
            return
        }

        guard let data = reassembled.data(using: .utf8),
              let reassembledJson = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            Bridge.log("LIVE: Failed to parse reassembled chunked message")
            return
        }

        processJsonObject(reassembledJson)
    }

    /// Maps K900 gesture type codes to gesture names
    /// Compute the weighted overall OTA percentage for a BES progress event arriving via sr_adota.
    /// Mirrors the weight table in OtaSessionManager.computeStepWeights() on the glasses side.
    ///
    /// Weight assignments:
    ///   [apk, mtk, bes] → bes base=50, weight=50
    ///   [apk, bes]       → bes base=20, weight=80
    ///   [mtk, bes]       → bes base=40, weight=60
    ///   [bes]            → bes base=0,  weight=100
    ///
    /// Drops cached OTA session context. Called when the glasses disconnect or when a new
    /// session id arrives — without this, stale fields from a previous session would leak
    /// into sr_adota progress messages (wrong totalSteps, wrong stepSequence, stale
    /// lastBesOtaProgress that swallows the first few percent of the new install).
    private func resetOtaCache() {
        cachedOtaSessionId = nil
        cachedOtaTotalSteps = 0
        cachedOtaCurrentStep = 0
        cachedOtaStepSequence = nil
        lastBesOtaProgress = -1
        // The bounded UART-ownership lease is transport state, not session-cache state. Keep it
        // through a BLE reconnect so heartbeats cannot resume while BES still owns the UART.
    }

    private func updateBesOtaHeartbeatGuard(stepType: String, phase: String, status: String) {
        guard stepType.lowercased() == "bes", phase.lowercased() == "install" else { return }
        switch status.lowercased() {
        case "failed", "complete", "step_complete", "finished", "success":
            besOtaHeartbeatSuppressedUntil = 0
        default:
            besOtaHeartbeatSuppressedUntil =
                ProcessInfo.processInfo.systemUptime + BES_OTA_HEARTBEAT_LEASE_SEC
        }
    }

    /// Falls back to raw besProgress when step sequence is unavailable.
    private func computeBesOverallPercent(besProgress: Int, stepSequence: [String]?) -> Int {
        guard let seq = stepSequence, !seq.isEmpty else { return besProgress }
        let hasApk = seq.contains("apk")
        let hasMtk = seq.contains("mtk")
        let base: Int
        let weight: Int
        if hasApk && hasMtk {
            base = 50; weight = 50
        } else if hasApk {
            base = 20; weight = 80
        } else if hasMtk {
            base = 40; weight = 60
        } else {
            base = 0; weight = 100
        }
        return min(100, base + besProgress * weight / 100)
    }

    private func mapK900GestureType(_ type: Int) -> String? {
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

    private func processK900JsonMessage(_ json: [String: Any]) {
        guard let command = json["C"] as? String else { return }

        // Bridge.log("LIVE: Processing K900 command: \(command)")

        // convert command string (which is a json string) to a json object:
        let commandJson =
            try? JSONSerialization.jsonObject(with: command.data(using: .utf8)!) as? [String: Any]
        processJsonObject(commandJson ?? [:])

        if command.starts(with: "{") {
            return
        }

        handleK900Command(
            command, json: json, body: k900ParseBody(json["B"]), object: json["B"] as? [String: Any],
            raw: json["B"], status: k900JsonInt(json, "S")
        )
    }

    /// The K900 reader: `command` with `json` its whole message, `body` its B as an object (parsed
    /// from a JSON string too), `object` its B when an object, `raw` its B and `status` its S. On
    /// Mentra Live 2, a message of `command`'s new type whose body is all of them, with status 0.
    private func handleK900Command(
        _ command: String, json: [String: Any], body parsedBody: [String: Any]?, object: [String: Any]?,
        raw: Any?, status: Int?
    ) {
        switch command {
        case MessageType.hello.rawValue:
            Bridge.log(
                "LIVE: BES hello: protocol \(json["protocol_version"] ?? "?"), firmware \(json["firmware_version"] ?? "?")"
            )

        case "sr_ancs":
            if let body = parsedBody {
                processAncsRelay(body)
            }

        case "sr_tpdef":
            if let body = parsedBody, body["setting"] as? String == "touch_gesture_default" {
                emitSettingsAck(body)
            }

        case "sr_hrt":
            if let bodyObj = object {
                // charg is the PMU charging bit, the only truthful charging source. Old firmware
                // omits it.
                handleHeartbeat(
                    ready: bodyObj["ready"] as? Int ?? 0, percentage: bodyObj["pt"] as? Int ?? 0,
                    charging: (bodyObj["charg"] as? Int).map { $0 == 1 }
                )
            }

        case MessageType.battery.rawValue:
            if let body = object,
               let voltage = k900JsonInt(body, "voltage_mv"),
               let percentage = k900JsonInt(body, "battery_percent")
            {
                let isCharging = (body["charging"] as? NSNumber)?.boolValue ?? charging
                Bridge.log("🔋 BES battery: \(Double(voltage) / 1000.0)V, \(percentage)%, charging \(isCharging)")
                updateBatteryStatus(level: percentage, isCharging: isCharging)
            }

        case "sr_batv":
            if let body = object,
               let voltage = body["vt"] as? Int,
               let percentage = body["pt"] as? Int
            {
                let voltageVolts = Double(voltage) / 1000.0

                Bridge.log(
                    "🔋 K900 Battery Status - Voltage: \(voltageVolts)V, Level: \(percentage)%"
                )
                // Percent only. sr_batv carries just voltage+percent; inferring charging
                // from voltage (>4.0V) reads "not charging" for most of a genuinely-charging
                // pack's range. Charging state comes exclusively from the PMU charg bit in
                // the sr_hrt heartbeat.
                updateBatteryStatus(level: percentage, isCharging: charging)
            }

        case MessageType.volume.rawValue:
            handleSrGetvol(volume: parsedBody.flatMap { k900JsonInt($0, "volume") } ?? -1, status: status ?? -1)

        case "sr_getvol":
            var status = status ?? -1
            if status < 0, let b = parsedBody, let s = k900JsonInt(b, "S") {
                status = s
            }
            handleSrGetvol(volume: parsedBody.flatMap { k900JsonInt($0, "vol") } ?? -1, status: status)

        case "sr_vol", MessageType.setVolume.rawValue:
            handleSrVol(status: status)

        case "sr_vad", MessageType.voiceActivity.rawValue:
            if let bodyObj = parsedBody,
               let on = k900JsonInt(bodyObj, "on"),
               on == 0 || on == 1
            {
                handleSpeakingStatus(speaking: on == 1)
            }

        case MessageType.setSwitch.rawValue:
            // Every switch by name: the phone follows voice activity and auto power-off.
            if let on = parsedBody?["voice_activity"] as? Bool {
                handleVoiceActivityDetectionStatus(enabled: on)
            }
            if let on = parsedBody?["auto_power_off"] as? Bool {
                Bridge.log("LIVE: 🔋 auto power-off is \(on ? "on" : "off")")
            }

        case "sr_swit":
            if let body = parsedBody {
                let switchType = k900JsonInt(body, "type") ?? -1
                let switchValue = k900JsonInt(body, "switch") ?? -1
                // K900 replies carry result in "S"; 0 is RC_SUCCESS.
                let resultCode = status ?? -1
                handleSwitchStatus(
                    switchType: switchType,
                    value: switchValue,
                    timestamp: Int64(Date().timeIntervalSince1970 * 1000),
                    resultCode: resultCode
                )
            }

        case MessageType.setMicTuning.rawValue, MessageType.micTuning.rawValue:
            if let body = parsedBody {
                handleMicTuningState(body, live2: true)
            }

        case "sr_mictun", "sr_micst":
            if let body = parsedBody {
                handleMicTuningState(body, live2: false)
            }

        case MessageType.setWearTuning.rawValue, MessageType.wearTuning.rawValue:
            if let body = parsedBody {
                handleWearTuningState(
                    body, intervalMs: k900JsonInt(body, "interval_ms"), generation: k900JsonInt(body, "generation"), status: status
                )
            }

        case "sr_weartun":
            if let body = parsedBody {
                handleWearTuningState(
                    body, intervalMs: k900JsonInt(body, "interval"), generation: k900JsonInt(body, "gen"), status: status
                )
            }

        case "sr_wrst", MessageType.worn.rawValue:
            if let body = parsedBody {
                Bridge.sendWearState(
                    worn: (k900JsonInt(body, "on") ?? 0) != 0,
                    elapsedMs: k900JsonInt(body, "elapsed_ms"),
                    timeoutMs: k900JsonInt(body, "timeout_ms"),
                    enabled: body["enabled"] == nil ? nil : (k900JsonInt(body, "enabled") ?? 0) != 0,
                    armed: body["armed"] == nil ? nil : (k900JsonInt(body, "armed") ?? 0) != 0,
                    inhibited: body["inhibited"] == nil ? nil : (k900JsonInt(body, "inhibited") ?? 0) != 0
                )
            }

        case MessageType.micLevel.rawValue:
            if let body = parsedBody {
                handleMicLevel(
                    rms: k900JsonInt(body, "rms") ?? 0, gateOpen: k900JsonInt(body, "gate_open") ?? 0,
                    speakerElevated: k900JsonInt(body, "speaker_elevated") ?? 0, generation: k900JsonInt(body, "generation") ?? 0
                )
            }

        case "sr_micrms":
            if let body = parsedBody {
                handleMicLevel(
                    rms: k900JsonInt(body, "rms") ?? 0, gateOpen: k900JsonInt(body, "gate") ?? 0,
                    speakerElevated: k900JsonInt(body, "sp") ?? 0, generation: k900JsonInt(body, "gen") ?? 0
                )
            }

        case "sr_shut", MessageType.shuttingDown.rawValue:
            Bridge.log("K900 shutdown command received - glasses shutting down")
            // Mark as killed to prevent reconnection attempts
            // isKilled = true
            // // Clean disconnect without reconnection
            // if let peripheral = connectedPeripheral {
            //     Bridge.log("Disconnecting from glasses due to shutdown")
            //     centralManager?.cancelPeripheralConnection(peripheral)
            // }
            // Notify the system that glasses are intentionally disconnected
            updateConnectionState(ConnTypes.DISCONNECTED)

        case "sr_adota":
            // BES chip OTA progress — K900 path. Emit ota_status only (legacy ota_progress removed).
            if let bodyObj = object {
                let type = bodyObj["type"] as? String ?? ""
                let rawProgress = bodyObj["progress"] as? Int ?? 0

                // Round to nearest 5% for cleaner UI updates
                var progress = ((rawProgress + 2) / 5) * 5
                if progress > 100 { progress = 100 }

                let isTerminalStatus = type == "success" || type == "error" || type == "fail"
                var besOtaProgressVal: Int
                var besOtaErrorMessage: String? = nil

                let failed = type == "error" || type == "fail"
                let succeeded = type == "success"
                if isTerminalStatus {
                    besOtaHeartbeatSuppressedUntil = 0
                } else {
                    // Refresh before progress de-duplication: raw progress proves the BES
                    // transfer is active even when the rounded UI value is unchanged.
                    besOtaHeartbeatSuppressedUntil =
                        ProcessInfo.processInfo.systemUptime + BES_OTA_HEARTBEAT_LEASE_SEC
                }
                // Mentra Live 2: the phone burns the BES over GATT and that leg ends on the
                // burn's own result, so the BES's report is not an update status.
                if isMentraLive2 { break }
                if succeeded {
                    besOtaProgressVal = 100
                } else if failed {
                    besOtaProgressVal = progress
                    besOtaErrorMessage = bodyObj["message"] as? String ?? "BES update failed"
                } else {
                    // A raw update:100 precedes whole-image CRC/apply and is not terminal.
                    besOtaProgressVal = min(progress, 95)
                }

                // Only send if nonterminal display progress changed to a new 5% increment.
                if besOtaProgressVal == lastBesOtaProgress && !isTerminalStatus {
                    break
                }
                lastBesOtaProgress = isTerminalStatus ? -1 : besOtaProgressVal

                Bridge.log(
                    "LIVE: 📱 BES OTA progress via sr_adota - type: \(type), raw: \(rawProgress)%, rounded: \(progress)%, display: \(besOtaProgressVal)%"
                )

                let syntheticStatus = succeeded ? "step_complete" : (failed ? "failed" : "in_progress")
                let sid = cachedOtaSessionId ?? ""
                let totalSteps = cachedOtaTotalSteps > 0 ? cachedOtaTotalSteps : 1
                let currentStep = cachedOtaCurrentStep > 0 ? cachedOtaCurrentStep : 1
                let besOverallPercent = computeBesOverallPercent(besProgress: besOtaProgressVal, stepSequence: cachedOtaStepSequence)
                Bridge.sendOtaStatus(
                    sessionId: sid,
                    totalSteps: totalSteps,
                    currentStep: currentStep,
                    stepType: "bes",
                    phase: "install",
                    stepPercent: besOtaProgressVal,
                    overallPercent: besOverallPercent,
                    status: syntheticStatus,
                    errorMessage: besOtaErrorMessage
                )
            }

        case MessageType.touch.rawValue:
            if let gesture = object.flatMap({ k900JsonInt($0, "gesture") }) {
                handleTouchGesture(gesture)
            }

        case "sr_tpevt":
            // K900 touchpad event - convert to touch_event for frontend
            if let gestureType = object?["type"] as? Int {
                handleTouchGesture(gestureType)
            }

        case "sr_fbvol":
            // The BES took the swipe volume setting; nothing on the phone follows it.
            Bridge.log("LIVE: BES set the swipe volume: \(raw ?? "")")

        case MessageType.log.rawValue:
            Bridge.log("LIVE: BES log #\(parsedBody?["packet_index"] ?? "?"): \(parsedBody?["body"] ?? "")")

        case "sr_log":
            Bridge.log("LIVE: BES log: \(raw ?? "")")

        case "sr_mdfail":
            let body = parsedBody
            Bridge.log("LIVE: BES couldn't deliver \(body?["type"] ?? "?"): \(body?["reason"] ?? "?")")

        default:
            // Bridge.log("Unknown K900 command: \(command)")
            break
        }
    }

    /// Convert a Mentra Live firmware ANCS relay packet into the same native
    /// events used by Android's NotificationListenerService.
    private func processAncsRelay(_ body: [String: Any]) {
        guard let event = body["event"] as? String,
              let uid = (body["uid"] as? NSNumber)?.uint32Value
        else {
            Bridge.log("LIVE: Ignoring malformed ANCS relay packet")
            return
        }

        let notificationId = "ancs-\(uid)"
        let appIdentifier = body["appIdentifier"] as? String ?? ""

        if event == "removed" {
            let removedAppIdentifier = ancsAppIdentifiers.removeValue(forKey: uid) ?? appIdentifier
            Bridge.sendTypedMessage(
                "phone_notification_dismissed",
                body: [
                    "notificationId": notificationId,
                    "notificationKey": notificationId,
                    "packageName": removedAppIdentifier,
                    "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
                ]
            )
            return
        }

        guard event == "added" || event == "modified" else {
            Bridge.log("LIVE: Ignoring unknown ANCS event: \(event)")
            return
        }

        let title = body["title"] as? String ?? ""
        let subtitle = body["subtitle"] as? String ?? ""
        let message = body["message"] as? String ?? ""
        let content = [subtitle, message]
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
        let flags = (body["flags"] as? NSNumber)?.uint8Value ?? 0
        if !appIdentifier.isEmpty {
            ancsAppIdentifiers[uid] = appIdentifier
        }

        Bridge.sendTypedMessage(
            "phone_notification",
            body: [
                "notificationId": notificationId,
                "app": appIdentifier,
                "title": title,
                "content": content,
                "priority": (flags & 0x02) != 0 ? "1" : "0",
                "timestamp": ancsTimestamp(body["date"] as? String),
                "packageName": appIdentifier,
            ]
        )
    }

    private func ancsTimestamp(_ value: String?) -> Int64 {
        guard let value, !value.isEmpty else {
            return Int64(Date().timeIntervalSince1970 * 1000)
        }

        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = .current
        formatter.dateFormat = "yyyyMMdd'T'HHmmss"
        guard let date = formatter.date(from: value) else {
            return Int64(Date().timeIntervalSince1970 * 1000)
        }
        return Int64(date.timeIntervalSince1970 * 1000)
    }

    // commands to send to the glasses:

    func requestWifiScan(scanId: String?) {
        Bridge.log("LIVE: Requesting WiFi scan from glasses")
        var json: [String: Any] = ["type": "request_wifi_scan"]
        if let scanId, !scanId.isEmpty {
            json["scanId"] = scanId
        }
        sendJson(json, wakeUp: true)
    }

    func sendWifiCredentials(_ ssid: String, _ password: String) {
        Bridge.log("LIVE: Sending WiFi credentials for SSID: \(ssid)")

        guard !ssid.isEmpty else {
            Bridge.log("LIVE: Cannot set WiFi credentials - SSID is empty")
            return
        }

        let json: [String: Any] = [
            "type": "set_wifi_credentials",
            "ssid": ssid,
            "password": password,
        ]
        if isMentraLive2 {
            _ = sendLive2(Nodes.asg, .connectWifi, renamed(json, .connectWifi))
            return
        }

        sendJson(json, wakeUp: true)
    }

    func sendHotspotState(_ enabled: Bool) {
        Bridge.log("LIVE: 🔥 Sending hotspot state: \(enabled)")

        let json: [String: Any] = [
            "type": "set_hotspot_state",
            "enabled": enabled,
        ]
        if isMentraLive2 {
            _ = sendLive2(Nodes.asg, .setHotspot, renamed(json, .setHotspot))
            return
        }

        sendJson(json, wakeUp: true)
    }

    @discardableResult func beginBleNotificationSession(source: AnyObject?) -> MentraLiveNotificationIngress.Token? {
        wifiAdbPeerIdentity = nil
        incomingChunkReassembler.clear()
        resetWireNegotiationState()
        commandQueue.removeAll()
        failQueuedDeliveries()
        return notificationIngress.begin(source)
    }

    func endBleNotificationSession() {
        wifiAdbPeerIdentity = nil
        incomingChunkReassembler.clear()
        resetWireNegotiationState()
        commandQueue.removeAll()
        failQueuedDeliveries()
        _ = notificationIngress.begin(nil)
    }

    func receiveBleNotification(_ data: Data, token: MentraLiveNotificationIngress.Token) {
        guard notificationIngress.current(token) else { return }
        let previous = receivingNotification
        receivingNotification = token
        defer { receivingNotification = previous }
        processReceivedData(data)
    }

    private func recordWifiAdbPeerIdentity(_ mac: String) {
        guard let token = receivingNotification, notificationIngress.current(token) else { return }
        wifiAdbPeerIdentity = (mac, token)
    }

    private func currentWifiAdbAdmission(_ admission: WifiAdbAdmission) -> Bool {
        notificationIngress.current(admission.identity.token) && wireSessionGeneration == admission.wireEpoch &&
            wifiAdbPeerIdentity?.mac == admission.identity.mac && wifiAdbLinkReady
    }

    var wifiAdbLinkReady: Bool {
        connectionState == ConnTypes.CONNECTED && connectedPeripheral?.state == .connected && txCharacteristic != nil
    }

    func enqueueWifiAdbState(_ enabled: Bool) -> Bool {
        // Match Wi-Fi forget: public log delegates must not reenter between validation and enqueue.
        sendJson(["type": "set_wifi_adb_state", "enabled": enabled], wakeUp: true, requireAck: true, bridgeLogging: false)
    }

    /// MainActor performs identity validation and queue insertion without suspension.
    func sendWifiAdbState(_ enabled: Bool, expectedBluetoothMac: String) throws {
        if noLive2Message("set_wifi_adb_state") {
            throw BluetoothSdkError(code: "command_send_failed", message: "Mentra Live 2 has no Wi-Fi debugging message.")
        }
        guard expectedBluetoothMac.range(of: "^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$", options: .regularExpression) != nil,
              let identity = wifiAdbPeerIdentity,
              identity.mac.caseInsensitiveCompare(expectedBluetoothMac) == .orderedSame,
              notificationIngress.current(identity.token), wifiAdbLinkReady
        else {
            throw BluetoothSdkError(code: "device_identity_changed", message: "The selected glasses identity or connection changed.")
        }
        let admission = WifiAdbAdmission(identity: identity, wireEpoch: wireSessionGeneration)
        wifiAdbAdmission = admission
        defer { wifiAdbAdmission = nil }
        guard enqueueWifiAdbState(enabled), !admission.refused, admission.queued > 0,
              currentWifiAdbAdmission(admission)
        else {
            throw BluetoothSdkError(code: "command_send_failed", message: "Could not queue Wi-Fi debugging for the selected glasses.")
        }
    }

    func sendWifiAdbState(_ enabled: Bool) {
        if noLive2Message("set_wifi_adb_state") { return }
        Bridge.log("LIVE: 🔧 Sending Wi-Fi ADB state: \(enabled)")

        let json: [String: Any] = [
            "type": "set_wifi_adb_state",
            "enabled": enabled,
        ]

        sendJson(json, wakeUp: true)
    }

    func sendSetSystemTime(_ timestampMs: Int64) {
        Bridge.log("LIVE: ⏰ Sending set_system_time: \(timestampMs)")

        let json: [String: Any] = [
            "type": "set_system_time",
            "timestamp_ms": timestampMs,
        ]

        sendJson(json, wakeUp: true)
    }

    func sendUserEmailToGlasses(_ email: String) {
        Bridge.log("LIVE: Sending user email to glasses for crash reporting")

        guard !email.isEmpty else {
            Bridge.log("LIVE: Cannot send user email - email is empty")
            return
        }

        let json: [String: Any] = [
            "type": "user_email",
            "email": email,
        ]

        sendJson(json, wakeUp: true)
    }

    var incidentLogTransportReady: Bool {
        connectedPeripheral?.state == .connected && txCharacteristic != nil
    }

    func sendIncidentId(_ incidentId: String, apiBaseUrl: String?) throws {
        guard incidentLogTransportReady else {
            throw BluetoothSdkError(code: "glasses_not_connected", message: "Cannot request incident logs because the glasses BLE link is not ready.")
        }
        // Token sync may happen after glasses_ready; never rely on the last pairing's token.
        let coreToken = DeviceStore.shared.get("bluetooth", "core_token") as? String ?? ""
        guard !coreToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw BluetoothSdkError(code: "core_token_unavailable", message: "Cannot request incident logs without the current Core access token.")
        }
        // Logs only ever go to the signed-in Core: there is no default to fall back to.
        var base = (apiBaseUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !base.isEmpty else {
            throw BluetoothSdkError(code: "core_url_unavailable", message: "Cannot request incident logs without the signed-in Core's URL.")
        }
        while base.hasSuffix("/") {
            base = String(base.dropLast())
        }
        let bKey = MentraLive.incidentBleFileBase(incidentId: incidentId, prefix: "B")
        let lKey = MentraLive.incidentBleFileBase(incidentId: incidentId, prefix: "L")
        let now = incidentRelayClock()
        let tokenOwner = MentraLive.coreTokenOwner(coreToken)
        let bRelay = BleIncidentLogRelayEntry(
            fileBaseKey: bKey, incidentId: incidentId, apiBaseUrl: base, kind: .firmware, reservedAt: now,
            tokenOwner: tokenOwner
        )
        let lRelay = BleIncidentLogRelayEntry(
            fileBaseKey: lKey, incidentId: incidentId, apiBaseUrl: base, kind: .logcat, reservedAt: now,
            tokenOwner: tokenOwner
        )
        try reserveIncidentRelays([bRelay, lRelay], now: now)

        let auth: [String: Any] = [
            "type": "auth_token", "coreToken": coreToken,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]
        // MainActor queue insertion preserves auth-before-upload order, including all fragments.
        guard sendJson(auth, wakeUp: true, requireAck: true, bridgeLogging: true),
              sendJson(["type": "upload_incident_logs", "incidentId": incidentId],
                       wakeUp: true, requireAck: true, bridgeLogging: true)
        else {
            releaseIncidentRelay(bRelay)
            releaseIncidentRelay(lRelay)
            throw BluetoothSdkError(code: "incident_dispatch_failed", message: "Could not queue the glasses incident-log request.")
        }
        Bridge.log("LIVE: Queued incidentId to glasses for log upload: \(incidentId) (BLE relay \(bKey), \(lKey))")
    }

    /// The 16-character relay file names keep only 15 characters of the report id, so two reports
    /// can share them. A received file goes to the report registered under its name; refuse a
    /// second report until the owner's Cloud POST is confirmed or its ownership expires.
    private func reserveIncidentRelays(_ relays: [BleIncidentLogRelayEntry], now: TimeInterval) throws {
        for relay in relays {
            if let owner = bleIncidentLogRelays[relay.fileBaseKey],
               owner.incidentId != relay.incidentId,
               now - owner.reservedAt < MentraLive.incidentRelayOwnershipSeconds
            {
                throw BluetoothSdkError(
                    code: "incident_relay_busy",
                    message: "BLE relay \(relay.fileBaseKey) is still owned by report \(owner.incidentId)."
                )
            }
        }
        for relay in relays {
            bleIncidentLogRelays[relay.fileBaseKey] = relay
        }
    }

    private func releaseIncidentRelay(_ relay: BleIncidentLogRelayEntry) {
        if bleIncidentLogRelays[relay.fileBaseKey] === relay {
            bleIncidentLogRelays.removeValue(forKey: relay.fileBaseKey)
        }
    }

    func sendBesCrashReported(incidentKey: String, reportId: String) throws {
        guard incidentLogTransportReady else {
            throw BluetoothSdkError(code: "glasses_not_connected", message: "Cannot report the BES crash because the glasses BLE link is not ready.")
        }
        guard sendJson(["type": "bes_crash_reported", "incidentKey": incidentKey, "reportId": reportId],
                       wakeUp: true, requireAck: true, bridgeLogging: true)
        else {
            throw BluetoothSdkError(code: "bes_crash_dispatch_failed", message: "Could not queue bes_crash_reported to the glasses.")
        }
        Bridge.log("LIVE: Queued bes_crash_reported incidentKey=\(incidentKey) reportId=\(reportId)")
    }

    static func isIncidentRelayFileName(_ fileName: String) -> Bool {
        guard fileName.count == 16, let first = fileName.first, first == "B" || first == "L" else { return false }
        return fileName.dropFirst().allSatisfy { ("a" ... "z").contains($0) || ("0" ... "9").contains($0) || $0 == "_" }
    }

    private static func incidentBleFileBase(incidentId: String, prefix: Character) -> String {
        var compact = incidentId.replacingOccurrences(of: "-", with: "").lowercased()
        if compact.count < 15 {
            compact += String(repeating: "0", count: 15 - compact.count)
        }
        return String(prefix) + String(compact.prefix(15))
    }

    func forgetWifiNetwork(_ ssid: String) {
        forgetWifiNetwork(ssid, requestId: nil, sid: nil)
    }

    @discardableResult func forgetWifiNetwork(_ ssid: String, requestId: String?, sid: String?) -> Bool {
        guard let peripheral = connectedPeripheral, peripheral.state == .connected, txCharacteristic != nil,
              (requestId == nil) == (sid == nil)
        else { return false }
        if let requestId, let sid, requestId.isEmpty || sid.isEmpty { return false }
        transportLog("LIVE: 📶 Sending WiFi forget command for SSID: \(ssid)", bridgeLogging: false)

        guard !ssid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            transportLog("LIVE: Cannot forget WiFi network - SSID is empty", bridgeLogging: false)
            if let requestId {
                Bridge.sendWifiForgetResult(
                    requestId: requestId,
                    sid: sid ?? "",
                    ssid: ssid,
                    protocolVersion: 1,
                    outcome: "failed",
                    legacyDispatched: nil,
                    connected: nil,
                    currentSsid: "",
                    localIp: "",
                    error: "invalid_ssid"
                )
            }
            return false
        }

        var json: [String: Any] = [
            "type": "forget_wifi",
            "ssid": ssid,
        ]
        if let requestId, !requestId.isEmpty {
            json["requestId"] = requestId
        }
        if let sid, !sid.isEmpty {
            json["sid"] = sid
            json["protocolVersion"] = 1
        }

        // The coordinator dispatches while isolated on MainActor. Keep this path native-only so a
        // public log delegate cannot synchronously reset the session before the payload is queued.
        return sendJson(json, wakeUp: true, requireAck: true, bridgeLogging: false)
    }

    @discardableResult func requestSavedWifiNetworks(requestId: String, sid: String) -> Bool {
        guard let peripheral = connectedPeripheral, peripheral.state == .connected, txCharacteristic != nil,
              !requestId.isEmpty, !sid.isEmpty
        else { return false }
        var command: [String: Any] = ["type": "request_saved_wifi_networks", "requestId": requestId]
        command["protocolVersion"] = 1
        if !sid.isEmpty {
            command["sid"] = sid
        }
        return sendJson(
            command,
            wakeUp: true,
            requireAck: true,
            bridgeLogging: false
        )
    }

    func queryGalleryStatus() {
        Bridge.log("LIVE: 📸 Querying gallery status from glasses")

        let json: [String: Any] = [
            "type": "query_gallery_status",
        ]

        sendJson(json, wakeUp: true)
    }

    func sendTouchGestureDefaultBehaviorEnabled(requestId: String, gesture: TouchGesture, enabled: Bool) throws {
        guard connectedPeripheral != nil, txCharacteristic != nil else {
            throw BluetoothSdkError(code: "not_connected", message: "Mentra Live glasses are not connected.")
        }
        try sendTouchGestureDefaultCommand(requestId: requestId, gesture: gesture, enabled: enabled)
    }

    /// Kept separate from readiness admission so tests can replay the real K900 wire exchange.
    func sendTouchGestureDefaultCommand(requestId: String, gesture: TouchGesture, enabled: Bool) throws {
        if isMentraLive2 {
            let body: [String: Any] = ["request_id": requestId, "gesture": gesture.rawValue, "enabled": enabled]
            _ = requestLive2(Nodes.bes, .touchGestureDefault, body) { [weak self] answer in
                self?.emitSettingsAnswer(MessageType.touchGestureDefault.rawValue, request: body, answer)
            }
            return
        }
        let body = try JSONSerialization.data(withJSONObject: [
            "request_id": requestId, "gesture": gesture.rawValue, "enabled": enabled,
        ])
        guard let bodyString = String(data: body, encoding: .utf8),
              sendRawK900Command(["C": "cs_tpdef", "V": 1, "B": bodyString])
        else {
            throw BluetoothSdkError(code: "command_send_failed", message: "Could not encode the touch gesture setting.")
        }
    }

    func sendGalleryServerEnabled(requestId: String, enabled: Bool) {
        sendJson([
            "type": "set_gallery_server_enabled",
            "request_id": requestId,
            "enabled": enabled,
        ], wakeUp: true)
    }

    func sendGalleryMode() {
        let active = DeviceStore.shared.get("bluetooth", "gallery_mode") as? Bool ?? true
        sendGalleryMode(requestId: nil, active: active)
    }

    func sendGalleryMode(requestId: String?, active: Bool) {
        Bridge.log("LIVE: 📸 Sending gallery mode active to glasses: \(active)")

        var json: [String: Any] = [
            "type": "save_in_gallery_mode",
            "active": active,
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]
        if let requestId, !requestId.isEmpty {
            json["request_id"] = requestId
        }

        sendJson(json, wakeUp: true)
    }

    /// Send OTA start command to glasses.
    /// Called when user approves an update (onboarding or background mode).
    /// Triggers glasses to begin download and installation.
    func sendOtaStart(otaVersionUrl: String?) {
        if noLive2Message("ota_start") { return }
        Bridge.log("LIVE: 📱 Sending ota_start command to glasses")

        var json: [String: Any] = [
            "type": "ota_start",
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]
        if let otaVersionUrl = otaVersionUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !otaVersionUrl.isEmpty
        {
            json["ota_version_url"] = otaVersionUrl
        }
        sendJson(json, wakeUp: true)
    }

    func sendOtaQueryStatus() {
        if noLive2Message("ota_query_status") { return }
        Bridge.log("LIVE: 📱 Sending ota_query_status command to glasses")

        let json: [String: Any] = [
            "type": "ota_query_status",
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json, wakeUp: true)
    }

    func keepAwake() {
        Bridge.log("LIVE: 📱 Sending keep_awake command to glasses")

        let json: [String: Any] = [
            "type": "keep_awake",
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json, wakeUp: true)
    }

    // MARK: - Message Handlers

    /// A glasses_ready that echoes a readyId answers a phone_ready exchange. The answer to the
    /// exchange the phone is waiting on, and any answer from a glasses process other than the
    /// one this link last handled (an asg restart resets for every exchange it first sees),
    /// followed a transport reset. Any other answer repeats an exchange that process already
    /// reset for, or one superseded by the pending exchange, whose answer is still to come.
    private func isRepeatedGlassesReady(readyId: String, sid: String?) -> Bool {
        readyId != pendingReadyId && sid == readyGlassesSessionId
    }

    private func resetReadinessExchange() {
        pendingReadyId = nil
        readyGlassesSessionId = nil
    }

    private func handleGlassesReady() {
        pairFlow(
            "glasses_ready",
            "id=\(connectedPeripheral?.identifier.uuidString ?? "-") name=\(connectedPeripheral?.name ?? "-") gatt=\(txCharacteristic != nil)"
        )
        Bridge.log("LIVE: 🎉 Received glasses_ready message - SOC is booted and ready!")

        stopReadinessCheckLoop()
        advertiseFilePayloadCapabilityToBes()
        openL2capFileChannel()
        sendBleMtuConfig()
        // Deferred photos still waited for are asked again: a restart loses what was queued.
        Bridge.sendTypedMessage("glasses_ready", body: [:])

        // Invalidate any version fields from a prior link session so the next version_info
        // cannot leave a stale build number in RN (ASG is source of truth for PackageInfo).
        DeviceStore.shared.apply("glasses", "buildNumber", "")
        DeviceStore.shared.apply("glasses", "appVersion", "")
        // packageName must clear with buildNumber: the OTA guard treats an absent package as
        // "stock, predates the field", so a retained .thirdparty value from a previous session
        // would permanently block OTA for the next (possibly pre-field, possibly restored stock)
        // glasses. Both arrive together in version_info_1, so clearing them together keeps
        // "have a build ⇒ have this session's identity" true.
        DeviceStore.shared.apply("glasses", "packageName", "")
        DeviceStore.shared.apply("glasses", "besFirmwareVersion", "")
        DeviceStore.shared.apply("glasses", "mtkFirmwareVersion", "")
        // Modern ASG builds omit ota_version_url entirely (the phone owns manifest selection),
        // and the chunked parser only writes present fields — clear it here so a URL reported
        // by a previous build cannot leak into this session.
        DeviceStore.shared.apply("glasses", "otaVersionUrl", "")
        Bridge.log("LIVE: Cleared cached version_info fields before refresh")

        // Perform SOC-dependent initialization
        requestBatteryStatus()
        requestWifiStatus()
        versionInfoRequestSession = UUID()
        requestVersionInfoUntilAnswered(session: versionInfoRequestSession!, attempt: 0)
        sendCoreTokenToAsgClient()
        sendStoredUserEmailToAsgClient()

        // Finish any BES log upload that was acknowledged to the glasses but not yet confirmed
        // by Cloud before a previous process ended.
        resumePersistedBesUploads()

        // Send user settings to glasses
        sendUserSettings()

        // Claim LED control and enable gesture reporting
        sendRgbLedControlAuthority(true)
        setTouchEventReporting(true)
        setSwipeVolumeControl(false)

        // Start heartbeat
        startHeartbeat()

        // Restore mic state if it was enabled before reconnect
        if micIntentEnabled {
            if BLOCK_AUDIO_DUPLEX, let monitor = phoneAudioMonitor, monitor.isPlaying() {
                micSuspendedForAudio = true
                Bridge.log(
                    "LIVE: 🎤 Restoring mic intent after reconnect, but phone audio is playing - suspending"
                )
            } else {
                micSuspendedForAudio = false
                Bridge.log("LIVE: 🎤 Restoring mic state after reconnect")
                startMicBeat()
            }
        }

        // handleDeviceReady promotes the pairing target to the default device. Secure glasses
        // own a phone only after a BLE bond and announce it with pairing_info; GATT works
        // unencrypted inside the open window, so readiness alone is not a pairing.
        let readiness = MentraLiveConnectionAttemptPolicy.readinessAtGlassesReady(
            explicitPairing: isExplicitPairingAttempt(),
            selectedCapability: selectedTargetSecureCapability(),
            securePairingInfoThisSession: pairingInfoSeenThisSession,
            securePairingConfirmed: securePairingConfirmed
        )
        switch readiness {
        case .ready:
            markFullyBooted()
        case .awaitOwnerCommit:
            Bridge.log("LIVE: glasses_ready before owner commit — waiting for pairing_info")
            awaitingSecurePairingConfirmation = true
            armSecurePairingWait()
        case .awaitPairingInfo:
            pairFlow("readiness", "capability=unknown action=await_pairing_info waitMs=\(unknownCapabilityPairingInfoWaitMs)")
            armUnknownCapabilityWait()
        }
    }

    private func markFullyBooted() {
        // A session that reached ready means the glasses still admit this phone. Read the
        // attempt kind first: setting fullyBooted runs handleDeviceReady, which clears pending.
        let explicitAttempt = isExplicitPairingAttempt()
        pairingStore.update("session_ready") { $0.onSessionReady(explicitAttempt: explicitAttempt) }
        awaitingSecurePairingConfirmation = false
        cancelSecurePairingWait()
        cancelUnknownCapabilityWait()
        armSecureFirmwareRefresh()
        if !fullyBooted {
            audioSetup.startPhase(
                explicitAttempt ? .pairing(autoAudio: pairingInfoAutoAudio) : .reconnect,
                nowMs: audioSetupNowMs()
            )
        }
        // Publish audioSetup before readiness so the ready update never carries a stale idle.
        refreshAudioSetup(trigger: "session_ready", sessionReady: true)
        fullyBooted = true
        sessionConnected = true
        updateConnectionState(ConnTypes.CONNECTED)
    }

    /// The selected scan row's capability (`pending_device_secure_pairing_capable`); nil when
    /// unknown, for example a target re-listed from saved state.
    private func selectedTargetSecureCapability() -> Bool? {
        DeviceStore.shared.get("bluetooth", "pending_device_secure_pairing_capable") as? Bool
    }

    /// Unknown capability: a secure pairing_info within the wait switches to the secure rule,
    /// none means legacy firmware and the glasses are reported ready.
    private func armUnknownCapabilityWait() {
        cancelUnknownCapabilityWait()
        awaitingPairingInfoForUnknownCapability = true
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.awaitingPairingInfoForUnknownCapability else { return }
            self.unknownCapabilityWaitWorkItem = nil
            self.awaitingPairingInfoForUnknownCapability = false
            self.pairFlow("readiness", "capability=unknown pairing_info=none action=ready_legacy")
            self.markFullyBooted()
        }
        unknownCapabilityWaitWorkItem = work
        DispatchQueue.main.asyncAfter(
            deadline: .now() + .milliseconds(max(unknownCapabilityPairingInfoWaitMs, 0)),
            execute: work
        )
    }

    private func cancelUnknownCapabilityWait() {
        awaitingPairingInfoForUnknownCapability = false
        unknownCapabilityWaitWorkItem?.cancel()
        unknownCapabilityWaitWorkItem = nil
    }

    /// `mentra_live_secure_firmware` follows the current glasses: a ready session that gets no
    /// pairing_info runs legacy firmware (for example after a rollback).
    private func armSecureFirmwareRefresh() {
        guard secureFirmwareRefreshWorkItem == nil, !pairingInfoSeenThisSession else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.secureFirmwareRefreshWorkItem = nil
            guard !self.pairingInfoSeenThisSession else { return }
            self.pairFlow("secure_firmware", "pairing_info=none afterMs=\(self.secureFirmwareRefreshMs) secure=false")
            self.rememberSecureFirmware(false)
        }
        secureFirmwareRefreshWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(secureFirmwareRefreshMs, 0)), execute: work)
    }

    private func cancelSecureFirmwareRefresh() {
        secureFirmwareRefreshWorkItem?.cancel()
        secureFirmwareRefreshWorkItem = nil
    }

    /// Bond confirmation has to arrive on its own. A dismissed pairing sheet, or a bond that
    /// never finishes, must fail the attempt instead of leaving the loading screen up.
    private func armSecurePairingWait() {
        cancelSecurePairingWait()
        // Every parked secure readiness gets this deadline, so the pair can never hang.
        guard MentraLiveConnectionAttemptPolicy.shouldRunSecurePairingWait(
            explicitPairing: isExplicitPairingAttempt(),
            securePairingTarget: isSecurePairingTarget()
        ) else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            guard self.awaitingSecurePairingConfirmation, self.isExplicitPairingAttempt(),
                  !self.securePairingConfirmed
            else { return }
            self.awaitingSecurePairingConfirmation = false
            Bridge.log("LIVE: secure pairing bond wait expired")
            Bridge.sendPairFailureEvent("errors:pairingCouldNotStart")
        }
        securePairingWaitWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 40, execute: work)
    }

    private func cancelSecurePairingWait() {
        securePairingWaitWorkItem?.cancel()
        securePairingWaitWorkItem = nil
    }

    private func isSecurePairingTarget() -> Bool {
        MentraLiveConnectionAttemptPolicy.isSecurePairingTarget(
            selectedCapability: selectedTargetSecureCapability(),
            securePairingInfoThisSession: pairingInfoSeenThisSession
        )
    }

    /// The user is pairing from the scan screen rather than reconnecting a saved owner.
    private func isExplicitPairingAttempt() -> Bool {
        let pendingName = DeviceStore.shared.get("bluetooth", "pending_device_name") as? String ?? ""
        let pendingAddress = DeviceStore.shared.get("bluetooth", "pending_device_address") as? String ?? ""
        return manualDiscoveryActive || !pendingName.isEmpty || !pendingAddress.isEmpty
    }

    private func handleWifiScanResult(_ json: [String: Any]) {
        var networks: [[String: Any]] = []

        // First, check for enhanced format (networks_neo)
        if let networksNeoArray = json["networks_neo"] as? [[String: Any]] {
            networks = networksNeoArray
        }

        let scanComplete = json["scan_complete"] as? Bool ?? json["scanComplete"] as? Bool ?? false
        let scanId = (json["scanId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        Bridge.updateWifiScanResults(networks, scanComplete: scanComplete, scanId: scanId)
    }

    private func handleButtonPress(_ json: [String: Any]) {
        let buttonId = json["buttonId"] as? String ?? "unknown"
        let pressType = json["pressType"] as? String ?? "short"

        Bridge.log("LIVE: Received button press - buttonId: \(buttonId), pressType: \(pressType)")
        Bridge.sendButtonPress(buttonId: buttonId, pressType: pressType)
    }

    private func handleVersionInfo(_ json: [String: Any]) {
        let appVersion = json["app_version"] as? String ?? ""
        let buildNumber = json["build_number"] as? String ?? ""
        let deviceModel = json["device_model"] as? String ?? ""
        let androidVersion = json["android_version"] as? String ?? ""
        let otaVersionUrl = json["ota_version_url"] as? String ?? ""
        let firmwareVersion = json["firmware_version"] as? String ?? ""
        let bluetoothMacAddress = nonEmptyStringValue(json, "bt_mac_address")
        let serialNumber = nonEmptyStringValue(json, "serial_number")

        DeviceStore.shared.apply("glasses", "appVersion", appVersion)
        DeviceStore.shared.apply("glasses", "buildNumber", buildNumber)
        DeviceStore.shared.apply("glasses", "otaVersionUrl", otaVersionUrl)
        DeviceStore.shared.apply("glasses", "firmwareVersion", firmwareVersion)
        if let bluetoothMacAddress {
            recordWifiAdbPeerIdentity(bluetoothMacAddress)
            DeviceStore.shared.apply("glasses", "bluetoothMacAddress", bluetoothMacAddress)
        }
        if let serialNumber {
            DeviceStore.shared.apply("glasses", "serialNumber", serialNumber)
        }
        isNewVersion = (Int(buildNumber) ?? 0) >= 5
        maybeSendWireHandshake()
        DeviceStore.shared.apply("glasses", "deviceModel", deviceModel)
        DeviceStore.shared.apply("glasses", "androidVersion", androidVersion)

        // Detect LC3 audio support: K901+ devices have microphone, K900 does not
        // supportsLC3Audio = deviceModel != "K900"
        // hasMic = supportsLC3Audio

        Bridge.log(
            "Glasses Version - App: \(appVersion), Build: \(buildNumber), Device: \(deviceModel), Android: \(androidVersion), Firmware: \(firmwareVersion), BT MAC available: \(bluetoothMacAddress != nil), OTA URL: \(otaVersionUrl)"
        )
        Bridge.log("LIVE: LC3 Audio Support: \(supportsLC3Audio), Has Mic: \(hasMic)")
        emitVersionInfo(
            appVersion: appVersion, buildNumber: buildNumber, deviceModel: deviceModel,
            androidVersion: androidVersion, otaVersionUrl: otaVersionUrl,
            firmwareVersion: firmwareVersion,
            bluetoothMacAddress: bluetoothMacAddress ?? ""
        )
    }

    private func handleAck(_: [String: Any]) {
        Bridge.log("LIVE: Received ack")
        //    let messageId = json["mId"] as? Int ?? 0
        //    if let pendingMessage = pending, pendingMessage.id == messageId {
        //      pending = nil
        //    }
    }

    // MARK: - LC3 Audio Processing

    /// Process LC3 audio packet received from glasses microphone
    /// Packet format: [0xF1, sequenceNumber, lc3Data...]
    private func processLc3AudioPacket(_ data: Data) {
        guard data.count >= 2 else {
            Bridge.log("LIVE: Invalid LC3 audio packet: too short (\(data.count) bytes)")
            return
        }

        // Check for 0xF1 audio header (same as Android)
        guard data[0] == 0xF1 else {
            Bridge.log("LIVE: Invalid LC3 packet header: 0x\(String(format: "%02X", data[0]))")
            return
        }

        let sequenceNumber = Int(data[1])
        let lc3Data = data.subdata(in: 2 ..< data.count)

        // // Decode LC3 to PCM using existing PcmConverter
        // let pcmConverter = PcmConverter()
        // guard let pcmData = pcmConverter.decode(lc3Data) as? Data, pcmData.count > 0 else {
        //     Bridge.log("LIVE: Failed to decode LC3 data to PCM")
        //     return
        // }

        // // Forward PCM data to DeviceManager for audio events and server transmission (same as Android)
        // DeviceManager.shared.handlePcm(pcmData)

        // Bridge.log(
        //     "LIVE: Processed LC3 audio seq=\(sequenceNumber), \(lc3Data.count) bytes"
        // )
        DeviceManager.shared.handleGlassesMicData(lc3Data, 40, sequenceNumber: sequenceNumber)

        // Bridge.log(
        //     "LIVE: Processed LC3 audio seq=\(sequenceNumber), \(lc3Data.count)→\(pcmData.count) bytes"
        // )
    }

    // MARK: - BLE Photo Transfer Handlers

    private func processBlePhotoReady(_ json: [String: Any]) {
        let bleImgId = json["bleImgId"] as? String ?? ""
        let requestId = json["requestId"] as? String ?? ""
        let compressionDurationMs = json["compressionDurationMs"] as? Int64 ?? 0
        if json["deferred"] as? Bool == true, !bleImgId.isEmpty, !requestId.isEmpty, blePhotoTransfers[bleImgId] == nil {
            // A deferred photo's preview or full photo: the glasses name the file, and a restart or
            // reconnect since the request doesn't matter. A repeated ready message keeps the packets.
            var transfer = BlePhotoTransfer(bleImgId: bleImgId, requestId: requestId, webhookUrl: "")
            transfer.preview = json["preview"] as? Bool == true
            transfer.localFile = !transfer.preview
            transfer.previewWidth = (json["width"] as? NSNumber)?.intValue
            transfer.previewHeight = (json["height"] as? NSNumber)?.intValue
            blePhotoTransfers[bleImgId] = transfer
        }

        Bridge.log(
            "LIVE: 📸 BLE photo ready notification: bleImgId=\(bleImgId), requestId=\(requestId)"
        )

        // Update the transfer with glasses compression duration
        if var transfer = blePhotoTransfers[bleImgId] {
            transfer.glassesCompressionDurationMs = compressionDurationMs
            transfer.bleTransferStartTime = Date() // BLE transfer starts now
            blePhotoTransfers[bleImgId] = transfer
            Bridge.log("LIVE: ⏱️ Glasses compression took: \(compressionDurationMs)ms")
        } else {
            Bridge.log("LIVE: Received ble_photo_ready for unknown transfer: \(bleImgId)")
        }
    }

    private func processBlePhotoComplete(_ json: [String: Any]) {
        let bleRequestId = json["requestId"] as? String ?? ""
        let bleBleImgId = json["bleImgId"] as? String ?? ""
        let bleSuccess = json["success"] as? Bool ?? false

        Bridge.log(
            "LIVE: BLE photo transfer complete - requestId: \(bleRequestId), bleImgId: \(bleBleImgId), success: \(bleSuccess)"
        )

        // Send completion notification back to glasses using unified transfer_complete
        if bleSuccess {
            sendTransferCompleteConfirmation(fileName: bleBleImgId, success: true)
        } else {
            Bridge.log("LIVE: BLE photo transfer failed for requestId: \(bleRequestId)")
            sendTransferCompleteConfirmation(fileName: bleBleImgId, success: false)
        }
    }

    private func handleFileTransferAnnouncement(_ json: [String: Any]) {
        let fileName = json["fileName"] as? String ?? ""
        let totalPackets = json["totalPackets"] as? Int ?? 0
        let fileSize = json["fileSize"] as? Int ?? 0

        guard !fileName.isEmpty, totalPackets > 0 else {
            Bridge.log("LIVE: 📢 Invalid file transfer announcement: \(json)")
            return
        }

        Bridge.log(
            "LIVE: 📢 File transfer announcement: \(fileName), \(totalPackets) packets, \(fileSize) bytes"
        )

        if var existing = activeFileTransfers[fileName] {
            Bridge.log("LIVE: 📢 Restart detected - clearing existing session for \(fileName)")
            Bridge.log(
                "LIVE: 📊 Previous session had \(existing.receivedPackets.count)/\(existing.totalPackets) packets"
            )
            activeFileTransfers.removeValue(forKey: fileName)
        }

        var session = MentraLiveFileTransferSession(
            fileName: fileName, fileSize: fileSize, announcedPackets: totalPackets
        )
        session.isAnnounced = true
        activeFileTransfers[fileName] = session

        let bleImgId = fileName.split(separator: ".").first.map(String.init) ?? ""
        if var bleTransfer = blePhotoTransfers[bleImgId] {
            var bleSession =
                bleTransfer.session
                    ?? MentraLiveFileTransferSession(
                        fileName: fileName, fileSize: fileSize, announcedPackets: totalPackets
                    )
            bleSession.updateAnnouncedPackets(totalPackets)
            bleTransfer.session = bleSession
            blePhotoTransfers[bleImgId] = bleTransfer
        }
    }

    private func handleTransferTimeout(_ json: [String: Any]) {
        let fileName = json["fileName"] as? String ?? ""
        guard !fileName.isEmpty else {
            Bridge.log("LIVE: ⏰ Transfer timeout notification missing fileName: \(json)")
            return
        }

        Bridge.log("LIVE: ⏰ Transfer timeout for: \(fileName)")

        activeFileTransfers.removeValue(forKey: fileName)

        let bleImgId = fileName.split(separator: ".").first.map(String.init) ?? ""
        if let transfer = blePhotoTransfers.removeValue(forKey: bleImgId) {
            Bridge.log("LIVE: 🧹 Cleaned up timed out BLE photo transfer for: \(bleImgId)")
            Bridge.sendPhotoError(
                requestId: transfer.requestId, errorCode: "TRANSFER_TIMEOUT",
                errorMessage: "Transfer timed out for: \(fileName)"
            )
        }
        if bleIncidentLogRelays.removeValue(forKey: bleImgId) != nil {
            Bridge.log("LIVE: 🧹 Cleaned up timed out BLE incident log relay for: \(bleImgId)")
        }
    }

    private func handleTransferFailed(_ json: [String: Any]) {
        let fileName = json["fileName"] as? String ?? ""
        let reason = json["reason"] as? String ?? "unknown"
        let requestId = json["requestId"] as? String ?? ""

        guard !fileName.isEmpty else {
            Bridge.log("LIVE: ❌ Transfer failed notification missing fileName: \(json)")
            Bridge.sendPhotoError(
                requestId: requestId, errorCode: "FILE_NAME_MISSING",
                errorMessage: "Transfer failed fileName is missing"
            )
            return
        }

        Bridge.log("LIVE: ❌ Transfer failed for: \(fileName) (reason: \(reason))")
        let bleImgId = fileName.split(separator: ".").first.map(String.init) ?? ""
        let transfer = blePhotoTransfers[bleImgId]
        let effectiveRequestId = requestId.isEmpty ? transfer?.requestId ?? "" : requestId
        Bridge.sendPhotoError(
            requestId: effectiveRequestId, errorCode: "TRANSFER_FAILED",
            errorMessage: "Transfer failed for: \(fileName) (reason: \(reason))"
        )

        if let session = activeFileTransfers.removeValue(forKey: fileName) {
            Bridge.log(
                "LIVE: 📊 Transfer stats - Received: \(session.receivedPackets.count)/\(session.totalPackets) packets"
            )
        }

        if let transfer = blePhotoTransfers.removeValue(forKey: bleImgId) {
            Bridge.log(
                "LIVE: 🧹 Cleaned up failed BLE photo transfer for: \(bleImgId) (requestId: \(transfer.requestId))"
            )
        }
        if bleIncidentLogRelays.removeValue(forKey: bleImgId) != nil {
            Bridge.log("LIVE: 🧹 Cleaned up failed BLE incident log relay for: \(bleImgId)")
        }
    }

    // requestMissingPackets() removed - no longer used with ACK system
    // Phone now sends transfer_complete with success=false to trigger full retry

    // MARK: - File Transfer Processing

    private func processFilePacket(_ packetInfo: K900ProtocolUtils.FilePacketInfo) {
        //    Bridge.log("📦 Processing file packet: \(packetInfo.fileName) [\(packetInfo.packIndex)/\(((packetInfo.fileSize + K900ProtocolUtils.FILE_PACK_SIZE - 1) / K900ProtocolUtils.FILE_PACK_SIZE - 1))] (\(packetInfo.packSize) bytes)")

        // Check if this is a BLE photo transfer we're tracking
        var bleImgId = packetInfo.fileName
        if let dotIndex = bleImgId.lastIndex(of: ".") {
            bleImgId = String(bleImgId[..<dotIndex])
        }

        if let incidentRelay = bleIncidentLogRelays[bleImgId] {
            if K900ProtocolUtils.shouldLogFilePacket(packetInfo) {
                Bridge.log("LIVE: 📦 BLE incident log relay packet for: \(bleImgId)")
            }

            if incidentRelay.session == nil {
                activeFileTransfers.removeValue(forKey: packetInfo.fileName)
                var session = MentraLiveFileTransferSession(
                    fileName: packetInfo.fileName, fileSize: Int(packetInfo.fileSize), flags: packetInfo.flags
                )
                session.recalculateTotalPackets(actualPackSize: Int(packetInfo.packSize))
                incidentRelay.session = session
                Bridge.log(
                    "LIVE: 📦 Started BLE incident log transfer: \(packetInfo.fileName) (\(packetInfo.fileSize) bytes, \(session.totalPackets) packets)"
                )
            }

            guard var session = incidentRelay.session else { return }

            let added = session.addPacket(Int(packetInfo.packIndex), data: packetInfo.data)
            incidentRelay.session = session

            if added {
                if session.isComplete {
                    if let payload = session.assembleFile() {
                        uploadBleIncidentLogRelay(
                            relay: incidentRelay, fileName: packetInfo.fileName, data: payload
                        )
                    } else {
                        sendTransferCompleteConfirmation(fileName: packetInfo.fileName, success: false)
                        // Keep relay entry for glasses retry after transfer_complete:false.
                        incidentRelay.session = nil
                    }
                } else if session.isFinalPacket(Int(packetInfo.packIndex)) {
                    let missing = session.missingPacketIndices()
                    if !missing.isEmpty {
                        Bridge.log(
                            "LIVE: ❌ BLE incident log transfer incomplete. Missing \(missing.count) packets"
                        )
                        sendTransferCompleteConfirmation(fileName: packetInfo.fileName, success: false)
                        // Keep relay entry for glasses retry after transfer_complete:false.
                        incidentRelay.session = nil
                    }
                }
            }

            return
        }

        if bleImgId.hasPrefix("B") || bleImgId.hasPrefix("L") {}

        if var photoTransfer = blePhotoTransfers[bleImgId] {
            // This is a BLE photo transfer
            if K900ProtocolUtils.shouldLogFilePacket(packetInfo) {
                Bridge.log("📦 BLE photo transfer packet for requestId: \(photoTransfer.requestId)")
            }

            // Get or create session for this transfer
            if photoTransfer.session == nil {
                var session = MentraLiveFileTransferSession(
                    fileName: packetInfo.fileName,
                    fileSize: Int(packetInfo.fileSize), flags: packetInfo.flags
                )
                session.recalculateTotalPackets(actualPackSize: Int(packetInfo.packSize))
                photoTransfer.session = session
                blePhotoTransfers[bleImgId] = photoTransfer
                Bridge.log(
                    "📦 Started BLE photo transfer: \(packetInfo.fileName) (\(packetInfo.fileSize) bytes, \(session.totalPackets) packets)"
                )
            }

            // Add packet to session
            if var session = photoTransfer.session {
                let added = session.addPacket(Int(packetInfo.packIndex), data: packetInfo.data)
                photoTransfer.session = session
                blePhotoTransfers[bleImgId] = photoTransfer

                if added {
                    if session.isComplete {
                        let transferEndTime = Date()
                        let totalDuration =
                            transferEndTime.timeIntervalSince(photoTransfer.phoneStartTime) * 1000
                        let bleTransferDuration =
                            photoTransfer.bleTransferStartTime != nil
                                ? transferEndTime.timeIntervalSince(photoTransfer.bleTransferStartTime!)
                                * 1000 : 0

                        Bridge.log("✅ BLE photo transfer complete: \(packetInfo.fileName)")
                        Bridge.log(
                            "⏱️ Total duration (request to complete): \(Int(totalDuration))ms"
                        )
                        Bridge.log(
                            "⏱️ Glasses compression: \(photoTransfer.glassesCompressionDurationMs)ms"
                        )
                        if bleTransferDuration > 0 {
                            Bridge.log("⏱️ BLE transfer duration: \(Int(bleTransferDuration))ms")
                            Bridge.log(
                                "📊 Transfer rate: \(Int(packetInfo.fileSize) * 1000 / Int(bleTransferDuration)) bytes/sec"
                            )
                        }

                        if let imageData = session.assembleFile() {
                            processAndUploadBlePhoto(photoTransfer, imageData: imageData)
                        }

                        sendTransferCompleteConfirmation(
                            fileName: packetInfo.fileName, success: true
                        )
                        blePhotoTransfers.removeValue(forKey: bleImgId)
                    } else if session.isFinalPacket(Int(packetInfo.packIndex)) {
                        let missingPackets = session.missingPacketIndices()
                        if !missingPackets.isEmpty {
                            Bridge.log(
                                "❌ BLE photo transfer incomplete after final packet. Missing \(missingPackets.count) packets: \(missingPackets)"
                            )
                            Bridge.log("❌ Telling glasses to retry entire transfer")

                            // Tell glasses transfer failed, they will retry. Keep the photo
                            // transfer entry so the retry maps back to the original requestId.
                            sendTransferCompleteConfirmation(
                                fileName: packetInfo.fileName, success: false
                            )
                            photoTransfer.session = nil
                            blePhotoTransfers[bleImgId] = photoTransfer
                        }
                    }
                }
            }

            return
        }

        // Regular file transfer (not a BLE photo)
        var session = activeFileTransfers[packetInfo.fileName]
        if session == nil {
            // New file transfer
            session = MentraLiveFileTransferSession(
                fileName: packetInfo.fileName, fileSize: Int(packetInfo.fileSize), flags: packetInfo.flags
            )
            session?.recalculateTotalPackets(actualPackSize: Int(packetInfo.packSize))
            activeFileTransfers[packetInfo.fileName] = session

            Bridge.log(
                "LIVE: 📦 Started new file transfer: \(packetInfo.fileName) (\(packetInfo.fileSize) bytes, \(session!.totalPackets) packets)"
            )
        }

        // Add packet to session
        if var sess = session {
            let added = sess.addPacket(Int(packetInfo.packIndex), data: packetInfo.data)
            activeFileTransfers[packetInfo.fileName] = sess

            if added {
                if K900ProtocolUtils.shouldLogFilePacket(packetInfo) {
                    Bridge.log(
                        "LIVE: 📦 Packet \(packetInfo.packIndex) received successfully (BES will auto-ACK)"
                    )
                }

                if sess.isComplete {
                    Bridge.log("LIVE: 📦 File transfer complete: \(packetInfo.fileName)")

                    if Self.isIncidentRelayFileName(packetInfo.fileName) {
                        // No relay registered (e.g. the app restarted mid-relay): nothing reached
                        // Cloud, so success would make the glasses mark the incident uploaded.
                        Bridge.log("LIVE: Incident log relay without a registered report: \(packetInfo.fileName)")
                        sendTransferCompleteConfirmation(fileName: packetInfo.fileName, success: false)
                        activeFileTransfers.removeValue(forKey: packetInfo.fileName)
                        return
                    }

                    if let fileData = sess.assembleFile() {
                        saveReceivedFile(
                            fileName: packetInfo.fileName, fileData: fileData,
                            fileType: packetInfo.fileType
                        )
                    }

                    sendTransferCompleteConfirmation(fileName: packetInfo.fileName, success: true)
                    activeFileTransfers.removeValue(forKey: packetInfo.fileName)
                } else if sess.isFinalPacket(Int(packetInfo.packIndex)) {
                    let missingPackets = sess.missingPacketIndices()
                    if !missingPackets.isEmpty {
                        Bridge.log(
                            "LIVE: ❌ File transfer incomplete after final packet. Missing \(missingPackets.count) packets: \(missingPackets)"
                        )
                        Bridge.log("LIVE: ❌ Telling glasses to retry entire transfer")

                        // Tell glasses transfer failed, they will retry
                        sendTransferCompleteConfirmation(
                            fileName: packetInfo.fileName, success: false
                        )
                        activeFileTransfers.removeValue(forKey: packetInfo.fileName)
                    }
                }
            } else {
                Bridge.log("LIVE: 📦 Duplicate or invalid packet: \(packetInfo.packIndex)")
            }
        }
    }

    private func saveReceivedFile(fileName: String, fileData: Data, fileType: UInt8) {
        do {
            // Get or create the directory for saving files
            let documentsDirectory = FileManager.default.urls(
                for: .documentDirectory, in: .userDomainMask
            ).first!
            let saveDirectory = documentsDirectory.appendingPathComponent(FILE_SAVE_DIR)

            if !FileManager.default.fileExists(atPath: saveDirectory.path) {
                try FileManager.default.createDirectory(
                    at: saveDirectory, withIntermediateDirectories: true
                )
            }

            // Generate unique filename with timestamp
            let dateFormatter = DateFormatter()
            dateFormatter.dateFormat = "yyyyMMdd_HHmmss"
            let timestamp = dateFormatter.string(from: Date())

            // Determine file extension based on type
            var fileExtension = ""
            switch fileType {
            case K900ProtocolUtils.CMD_TYPE_PHOTO:
                // For photos, try to preserve the original extension
                if let dotIndex = fileName.lastIndex(of: ".") {
                    fileExtension = String(fileName[dotIndex...])
                } else {
                    fileExtension = ".jpg" // Default to JPEG if no extension
                }
            case K900ProtocolUtils.CMD_TYPE_VIDEO:
                fileExtension = ".mp4"
            case K900ProtocolUtils.CMD_TYPE_AUDIO:
                fileExtension = ".wav"
            default:
                // Try to get extension from original filename
                if let dotIndex = fileName.lastIndex(of: ".") {
                    fileExtension = String(fileName[dotIndex...])
                }
            }

            // Create unique filename
            var baseFileName = fileName
            if let dotIndex = baseFileName.lastIndex(of: ".") {
                baseFileName = String(baseFileName[..<dotIndex])
            }
            let uniqueFileName = "\(baseFileName)_\(timestamp)\(fileExtension)"

            // Save the file
            let fileURL = saveDirectory.appendingPathComponent(uniqueFileName)
            try fileData.write(to: fileURL)

            Bridge.log("LIVE: 💾 Saved file: \(fileURL.path)")

            // Notify about the received file
            notifyFileReceived(filePath: fileURL.path, fileType: fileType)

        } catch {
            Bridge.log("LIVE: Error saving received file: \(fileName), error: \(error)")
        }
    }

    private func notifyFileReceived(filePath: String, fileType: UInt8) {
        // Create event based on file type
        let event: [String: Any] = [
            "type": "file_received",
            "filePath": filePath,
            "fileType": String(format: "0x%02X", fileType),
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]
    }

    func uploadBleIncidentLogRelay(
        relay: BleIncidentLogRelayEntry, fileName: String, data: Data
    ) {
        // A different report now owns this name, so saving or confirming here would mark
        // its file done. Drop the stale completion before it touches Cloud or the glasses.
        if let owner = bleIncidentLogRelays[relay.fileBaseKey], owner.incidentId != relay.incidentId {
            Bridge.log("LIVE: Dropping stale incident relay callback for \(relay.fileBaseKey)")
            return
        }
        if relay.kind == .firmware {
            saveBesUntilMtkArrives(relay: relay, fileName: fileName, data: data)
            return
        }
        postIncidentLog(relay: relay, fileName: fileName, data: data, attemptsLeft: 0) { success, _ in
            self.finishMtkUpload(relay: relay, fileName: fileName, success: success)
        }
    }

    /// The glasses send the BES file first, then wait for transfer_complete before the MTK file.
    /// Keep the BES bytes on the phone and accept the transfer immediately so the MTK log can
    /// arrive and be uploaded first. The BES upload follows that POST.
    private func saveBesUntilMtkArrives(
        relay: BleIncidentLogRelayEntry, fileName: String, data: Data
    ) {
        let held = HeldBesLog(
            relay: relay, fileName: fileName, data: data, savedAt: incidentRelayClock()
        )
        // The glasses drop their copy once they see this confirmation, so persist the bytes
        // before acknowledging ownership. A process death or destroy() during the hold/upload
        // then resumes from disk instead of stranding an already-acknowledged incident. With no
        // durable copy, the glasses keep theirs and retry.
        guard persistHeldBes(held) else {
            relay.session = nil
            sendTransferCompleteConfirmation(fileName: fileName, success: false)
            return
        }
        heldBesLogs[relay.incidentId]?.flush?.cancel()
        let flush = DispatchWorkItem { [weak self] in
            self?.flushHeldBesIfMtkMissing(relay.incidentId)
        }
        held.flush = flush
        heldBesLogs[relay.incidentId] = held
        DispatchQueue.main.asyncAfter(deadline: .now() + besHoldSeconds, execute: flush)
        sendTransferCompleteConfirmation(fileName: fileName, success: true)
        Bridge.log("LIVE: Saved BES log until the MTK log is uploaded: \(relay.incidentId)")
    }

    private func mtkTransferInProgress(_ incidentId: String) -> Bool {
        for relay in bleIncidentLogRelays.values {
            if relay.incidentId != incidentId || relay.kind != .logcat { continue }
            guard let session = relay.session else { return false }
            return !session.isComplete
        }
        return false
    }

    private func flushHeldBesIfMtkMissing(_ incidentId: String) {
        guard let held = heldBesLogs[incidentId], !held.uploadStarted else { return }
        if incidentRelayClock() - held.savedAt < besMtkWaitMaxSeconds, mtkTransferInProgress(incidentId) {
            let again = DispatchWorkItem { [weak self] in
                self?.flushHeldBesIfMtkMissing(incidentId)
            }
            held.flush = again
            DispatchQueue.main.asyncAfter(deadline: .now() + besHoldSeconds, execute: again)
            return
        }
        startHeldBesUpload(incidentId)
    }

    private func finishMtkUpload(
        relay: BleIncidentLogRelayEntry, fileName: String, success: Bool
    ) {
        if !success {
            // Keep the saved BES bytes. The glasses retry the MTK file; it is uploaded first.
            if let existing = bleIncidentLogRelays[relay.fileBaseKey] {
                existing.session = nil
            }
            sendTransferCompleteConfirmation(fileName: fileName, success: false)
            return
        }
        sendTransferCompleteConfirmation(fileName: fileName, success: true)
        // Release only after the glasses' confirmation is queued, so a report that reuses
        // this name is ordered behind the owner's completion.
        releaseIncidentRelay(relay)
        startHeldBesUpload(relay.incidentId)
    }

    private func startHeldBesUpload(_ incidentId: String) {
        guard let held = heldBesLogs[incidentId], !held.uploadStarted else { return }
        held.uploadStarted = true
        held.flush?.cancel()
        held.flush = nil
        // transfer_complete already told the glasses this file arrived, so they will not resend
        // it. Retry a failed Cloud POST on the phone.
        postIncidentLog(
            relay: held.relay, fileName: held.fileName, data: held.data, attemptsLeft: 1
        ) { success, status in
            let rejected = MentraLive.isPermanentIncidentRejection(status)
            if rejected {
                Bridge.log("LIVE: Cloud refused the BES log for \(incidentId): HTTP \(status ?? 0)")
            }
            if success || rejected {
                if self.heldBesLogs[incidentId] === held {
                    self.heldBesLogs.removeValue(forKey: incidentId)
                }
                self.releaseIncidentRelay(held.relay)
                self.deletePersistedBes(incidentId)
            } else {
                Bridge.log("LIVE: BES log upload failed after the MTK log for \(incidentId)")
                // The flush timer is gone and the MTK relay is released, so nothing else will
                // retry this acknowledged artifact. Keep the durable copy and schedule another
                // attempt until Cloud confirms it.
                held.uploadStarted = false
                let retry = DispatchWorkItem { [weak self] in
                    self?.startHeldBesUpload(incidentId)
                }
                held.flush = retry
                DispatchQueue.main.asyncAfter(deadline: .now() + self.besRetrySeconds, execute: retry)
            }
        }
    }

    private func besHeldDir() -> URL? {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        else { return nil }
        let dir = base.appendingPathComponent(besHeldDirName, isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            } catch {
                Bridge.log("LIVE: Failed to create held BES directory: \(error)")
                return nil
            }
        }
        return dir
    }

    private func besHeldFileURL(_ incidentId: String) -> URL? {
        let safe = incidentId.map { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" || $0 == "_" ? $0 : "_" }
        return besHeldDir()?.appendingPathComponent(String(safe) + ".json")
    }

    /// Durably store a held BES log so its Cloud POST can survive process death or destroy().
    private func persistHeldBes(_ held: HeldBesLog) -> Bool {
        guard let url = besHeldFileURL(held.relay.incidentId) else { return false }
        let record: [String: Any] = [
            "incidentId": held.relay.incidentId,
            "fileBaseKey": held.relay.fileBaseKey,
            "apiBaseUrl": held.relay.apiBaseUrl,
            "tokenOwner": held.relay.tokenOwner ?? NSNull(),
            "fileName": held.fileName,
            "bytesBase64": held.data.base64EncodedString(),
        ]
        do {
            let data = try JSONSerialization.data(withJSONObject: record)
            // Write atomically so a reader never observes a partially written record.
            try data.write(to: url, options: .atomic)
            return true
        } catch {
            Bridge.log("LIVE: Failed to persist held BES log for \(held.relay.incidentId): \(error)")
            return false
        }
    }

    private func deletePersistedBes(_ incidentId: String) {
        guard let url = besHeldFileURL(incidentId) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// Re-POST any BES logs that were acknowledged to the glasses but whose Cloud upload never
    /// confirmed before the previous process ended. The glasses no longer hold these, so the
    /// phone is the only source; keep retrying until Cloud accepts each one.
    func resumePersistedBesUploads() {
        guard !isKilled, let dir = besHeldDir() else { return }
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        let tracked = Set(heldBesLogs.values.compactMap { besHeldFileURL($0.relay.incidentId)?.lastPathComponent })
        for file in files where file.pathExtension == "json" && !tracked.contains(file.lastPathComponent) {
            guard resumingBesFiles.insert(file.lastPathComponent).inserted else { continue }
            resumePersistedBesFile(file)
        }
    }

    private func resumePersistedBesFile(_ file: URL) {
        guard !isKilled else {
            resumingBesFiles.remove(file.lastPathComponent)
            return
        }
        guard
            let data = try? Data(contentsOf: file),
            let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let incidentId = record["incidentId"] as? String, !incidentId.isEmpty,
            let apiBaseUrl = record["apiBaseUrl"] as? String, !apiBaseUrl.isEmpty,
            let base64 = record["bytesBase64"] as? String,
            let bytes = Data(base64Encoded: base64)
        else {
            Bridge.log("LIVE: Dropping unreadable persisted BES log: \(file.lastPathComponent)")
            try? FileManager.default.removeItem(at: file)
            resumingBesFiles.remove(file.lastPathComponent)
            return
        }
        let fileName = record["fileName"] as? String ?? file.lastPathComponent
        // A resume is a pure phone→Cloud POST; use an empty relay key so it can never be
        // mistaken for (or dropped by) a live incident relay's ownership guard.
        let relay = BleIncidentLogRelayEntry(
            fileBaseKey: "", incidentId: incidentId, apiBaseUrl: apiBaseUrl, kind: .firmware,
            reservedAt: incidentRelayClock(), tokenOwner: record["tokenOwner"] as? String
        )
        postIncidentLog(relay: relay, fileName: fileName, data: bytes, attemptsLeft: 1) { [weak self] success, status in
            guard let self else { return }
            if success || MentraLive.isPermanentIncidentRejection(status) {
                Bridge.log("LIVE: Resumed BES log upload finished for \(incidentId): HTTP \(status ?? 0)")
                try? FileManager.default.removeItem(at: file)
                self.resumingBesFiles.remove(file.lastPathComponent)
            } else if !self.isKilled {
                Bridge.log("LIVE: Resumed BES log upload failed for \(incidentId)")
                DispatchQueue.main.asyncAfter(deadline: .now() + self.besRetrySeconds) { [weak self] in
                    self?.resumePersistedBesFile(file)
                }
            }
        }
    }

    /// Who a Core access token speaks for, or nil if it isn't a readable token.
    static func coreTokenOwner(_ token: String) -> String? {
        let parts = token.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var payload = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let data = Data(base64Encoded: payload),
              let claims = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return nil }
        return "\(claims["iss"] as? String ?? "")|\(claims["sub"] as? String ?? "")"
    }

    /// Cloud will refuse these bytes every time: missing report, invalid, conflicting or oversized body.
    static func isPermanentIncidentRejection(_ status: Int?) -> Bool {
        guard let status else { return false }
        return [400, 404, 409, 410, 413, 422].contains(status)
    }

    private func postIncidentLog(
        relay: BleIncidentLogRelayEntry,
        fileName: String,
        data: Data,
        attemptsLeft: Int,
        completion: @escaping (Bool, Int?) -> Void
    ) {
        let token = DeviceStore.shared.get("bluetooth", "core_token") as? String ?? ""
        // After a sign-out or Core switch, the current token must not reach the report's Core.
        guard !token.isEmpty,
              MentraLive.coreTokenOwner(token) == relay.tokenOwner,
              var components = URLComponents(string: relay.apiBaseUrl)
        else {
            DispatchQueue.main.async { completion(false, nil) }
            return
        }
        let basePath = components.path.hasSuffix("/")
            ? String(components.path.dropLast())
            : components.path
        components.path = basePath + "/api/client/reports/\(relay.incidentId)/artifacts"
        guard let url = components.url else {
            DispatchQueue.main.async { completion(false, nil) }
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = data

        URLSession.shared.dataTask(with: request) { _, response, error in
            let ok: Bool
            let statusCode: Int?
            if error != nil {
                ok = false
                statusCode = nil
            } else if let http = response as? HTTPURLResponse {
                ok = (200 ..< 300).contains(http.statusCode)
                statusCode = http.statusCode
            } else {
                ok = false
                statusCode = nil
            }
            DispatchQueue.main.async {
                if let owner = self.bleIncidentLogRelays[relay.fileBaseKey],
                   owner.incidentId != relay.incidentId
                {
                    Bridge.log("LIVE: Dropping stale incident relay callback for \(relay.fileBaseKey)")
                    return
                }
                if ok {
                    Bridge.log("LIVE: ✅ Incident log BLE relay uploaded (\(relay.kind))")
                    completion(true, statusCode)
                } else if attemptsLeft > 0, !MentraLive.isPermanentIncidentRejection(statusCode) {
                    self.postIncidentLog(
                        relay: relay, fileName: fileName, data: data, attemptsLeft: attemptsLeft - 1,
                        completion: completion
                    )
                } else {
                    Bridge.log(
                        "LIVE: ❌ Incident log BLE relay upload failed (\(relay.kind)) status=\(statusCode.map(String.init) ?? "none")"
                    )
                    completion(false, statusCode)
                }
            }
        }.resume()
    }

    private func processAndUploadBlePhoto(_ transfer: BlePhotoTransfer, imageData: Data) {
        if transfer.preview {
            let preview = PhotoPreview(
                url: "data:image/jpeg;base64," + imageData.base64EncodedString(),
                width: transfer.previewWidth,
                height: transfer.previewHeight
            )
            Bridge.sendTypedMessage("photo_preview", body: preview.values.merging(["requestId": transfer.requestId]) { $1 })
            return
        }
        if transfer.localFile {
            saveBlePhotoOnPhone(transfer, imageData: imageData)
            return
        }
        Bridge.log("LIVE: Processing BLE photo for upload. RequestId: \(transfer.requestId)")

        BlePhotoUploadService.processAndUploadPhoto(
            imageData: imageData, requestId: transfer.requestId, webhookUrl: transfer.webhookUrl,
            authToken: transfer.authToken
        ) { [weak self] requestId, responseBody in
            self?.sendPhotoTerminalSuccessResponse(
                requestId: requestId,
                uploadUrl: transfer.webhookUrl,
                responseBody: responseBody
            )
        } onError: { requestId, error in
            Bridge.sendPhotoError(
                requestId: requestId,
                errorCode: "PHONE_UPLOAD_FAILED",
                errorMessage: "BLE photo upload failed: \(error)"
            )
        }
    }

    /// Stand-in upload target the glasses are given for a local photo. Never contacted.
    private static let localPhotoTarget = "phone://local-photo"

    /// Keep a BLE photo on the phone as a JPEG file and answer the request with its file URL.
    private func saveBlePhotoOnPhone(_ transfer: BlePhotoTransfer, imageData: Data) {
        Bridge.log("LIVE: Saving BLE photo on the phone. RequestId: \(transfer.requestId)")
        // The caller moves each file out of this cache folder.
        let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("mentra_local_photos", isDirectory: true)
        BlePhotoUploadService.processAndSavePhoto(
            imageData: imageData, requestId: transfer.requestId, directory: directory
        ) { requestId, file, byteCount in
            Bridge.sendPhotoResponse([
                "type": "photo_response",
                "state": "success",
                "success": true,
                "requestId": requestId,
                "uploadUrl": "",
                "photoUrl": file.absoluteString,
                "contentType": "image/jpeg",
                "fileSizeBytes": byteCount,
                "timestamp": Int(Date().timeIntervalSince1970 * 1000),
            ])
        } onError: { requestId, error in
            Bridge.sendPhotoError(
                requestId: requestId,
                errorCode: "PHONE_SAVE_FAILED",
                errorMessage: "Could not save the photo on the phone: \(error)"
            )
        }
    }

    private func sendPhotoTerminalSuccessResponse(
        requestId: String,
        uploadUrl: String,
        responseBody: String
    ) {
        var event: [String: Any] = [
            "type": "photo_response",
            "state": "success",
            "success": true,
            "requestId": requestId,
            "uploadUrl": uploadUrl,
            "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ]
        copyPhotoUploadResponseMetadata(into: &event, responseBody: responseBody)
        Bridge.sendPhotoResponse(event)
    }

    private func copyPhotoUploadResponseMetadata(
        into event: inout [String: Any],
        responseBody: String
    ) {
        guard !responseBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let data = responseBody.data(using: .utf8),
              let response = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return
        }
        for key in ["photoUrl", "statusUrl", "mimeType", "contentType", "bytes", "size"] {
            if let value = response[key], !(value is NSNull) {
                event[key] = value
            }
        }
    }

    private func sendAckToGlasses(messageId: Int) {
        let json: [String: Any] = [
            "type": "msg_ack",
            "mId": messageId,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json, requireAck: false)
    }

    private func sendTransferCompleteConfirmation(fileName: String, success: Bool) {
        let json: [String: Any] = [
            "type": "transfer_complete",
            "fileName": fileName,
            "success": success,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json, wakeUp: true)
        Bridge.log(
            "\(success ? "✅" : "❌") Sent transfer completion confirmation for: \(fileName) (success: \(success))"
        )
    }

    private func sendBleMtuConfig() {
        // No Mentra Live 2 node reads set_ble_mtu.
        if isMentraLive2 { return }
        let effectiveMtu = min(currentMtu, bes2700MtuLimit)
        let json: [String: Any] = [
            "type": "set_ble_mtu",
            "mtu": effectiveMtu,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json)
        Bridge.log(
            "LIVE: Sent BLE MTU config to glasses: negotiated=\(currentMtu), BES2700 limit=\(bes2700MtuLimit), effective=\(effectiveMtu)"
        )
    }

    // MARK: - Sending Data

    func queueSend(_ data: Data, id: String) {
        queueSend(data, id: id, trace: nil)
    }

    func queueSend(_ data: Data, id: String, trace: BleWriteTrace?, onDequeued: (() -> Void)? = nil) {
        enqueueWrite(data, id: id, trace: trace, wireEpoch: nil, onDequeued: onDequeued)
    }

    private func enqueueWrite(
        _ data: Data,
        id: String,
        trace: BleWriteTrace?,
        wireEpoch: Int?,
        onDequeued: (() -> Void)? = nil
    ) {
        if let admission = wifiAdbAdmission {
            guard currentWifiAdbAdmission(admission) else { admission.refused = true; onDequeued?(); return }
            admission.queued += 1
        }
        // Mentra Live 2's messages go as envelopes (`sendLive2`): no K900 string frame goes on GATT.
        if isMentraLive2, data.count >= 7, data[data.startIndex + 2] == K900ProtocolUtils.CMD_TYPE_STRING {
            Bridge.log("LIVE: transport: a K900 frame on Mentra Live 2, dropped")
            onDequeued?()
            return
        }
        let significantQueueSize = SIGNIFICANT_BLE_TRACE_QUEUE_SIZE
        // Insert synchronously on MainActor so fragments and dependent commands retain call order.
        let queueSize = commandQueue.enqueue(PendingMessage(
            data: data, id: id, retries: 0, trace: trace, wireEpoch: wireEpoch, onDequeued: onDequeued
        ))
        if trace != nil, queueSize >= significantQueueSize {
            logBleChunkTrace("queued", trace, extra: [
                "queueSizeAfterAdd": queueSize,
            ])
        }
    }

    private func outgoingBleCommandTraceInfo(_ json: [String: Any]) -> OutgoingBleCommandTraceInfo {
        OutgoingBleCommandTraceInfo(
            commandType: nonBlankString(json["type"]) ?? "unknown",
            requestId: nonBlankString(json["requestId"]),
            appId: nonBlankString(json["appId"]),
            messageId: traceInt64(json["mId"])
        )
    }

    private func createBleWriteTrace(
        commandInfo: OutgoingBleCommandTraceInfo,
        chunkId: String?,
        chunkIndex: Int?,
        totalChunks: Int?,
        payloadBytes: Int?,
        packedBytes: Int,
        wakeup: Bool,
        chunked: Bool
    ) -> BleWriteTrace {
        let sequence = bleWriteTraceSequence
        bleWriteTraceSequence += 1
        return BleWriteTrace(
            sequence: sequence,
            commandType: commandInfo.commandType,
            requestId: commandInfo.requestId,
            appId: commandInfo.appId,
            messageId: commandInfo.messageId,
            chunkId: chunkId,
            chunkIndex: chunkIndex,
            totalChunks: totalChunks,
            payloadBytes: payloadBytes,
            packedBytes: packedBytes,
            wakeup: wakeup,
            chunked: chunked,
            queuedAtMs: Date().timeIntervalSince1970 * 1000
        )
    }

    private func logBleChunkTrace(
        _ stage: String,
        _ trace: BleWriteTrace?,
        extra: [String: Any?] = [:]
    ) {
        logBleTrace(layer: "sdk_ble_chunk", stage: stage, trace: trace, extra: extra)
    }

    private func logBleWriteTrace(
        _ stage: String,
        _ trace: BleWriteTrace?,
        extra: [String: Any?] = [:]
    ) {
        logBleTrace(layer: "sdk_ble_write", stage: stage, trace: trace, extra: extra)
    }

    private func logBleTrace(
        layer: String,
        stage: String,
        trace: BleWriteTrace?,
        extra: [String: Any?] = [:]
    ) {
        guard let trace,
              let warningReason = bleTraceWarningReason(stage: stage, extra: extra)
        else {
            return
        }

        var payload: [String: Any] = [
            "level": "warning",
            "warningReason": warningReason,
            "stage": stage,
            "sequence": trace.sequence,
            "commandType": trace.commandType,
            "packedBytes": trace.packedBytes,
            "wakeup": trace.wakeup,
            "chunked": trace.chunked,
            "queuedAtMs": trace.queuedAtMs,
        ]
        if let requestId = trace.requestId { payload["requestId"] = requestId }
        if let appId = trace.appId { payload["appId"] = appId }
        if let messageId = trace.messageId { payload["messageId"] = messageId }
        if let chunkId = trace.chunkId { payload["chunkId"] = chunkId }
        if let chunkIndex = trace.chunkIndex {
            payload["chunkIndex"] = chunkIndex
            payload["chunkNumber"] = chunkIndex + 1
        }
        if let totalChunks = trace.totalChunks { payload["totalChunks"] = totalChunks }
        if let payloadBytes = trace.payloadBytes { payload["payloadBytes"] = payloadBytes }
        for (key, value) in extra {
            if let value {
                payload[key] = value
            }
        }

        BleTraceLogger.logMap(direction: "phone_to_glasses", layer: layer, type: trace.commandType, payload: payload,
                              forwardToBridge: wifiAdbAdmission == nil)
    }

    private func bleTraceWarningReason(stage: String, extra: [String: Any?]) -> String? {
        if extraValue(extra, "errorClass") != nil || extraValue(extra, "errorMessage") != nil {
            return "ble_write_error"
        }
        if let success = extraValue(extra, "success") as? Bool, !success {
            return "ble_write_failed"
        }
        if let writeAccepted = extraValue(extra, "writeAccepted") as? Bool, !writeAccepted {
            return "ble_write_rejected"
        }
        if traceDouble(extraValue(extra, "queueDelayMs")).map({ $0 >= SIGNIFICANT_BLE_TRACE_DELAY_MS }) == true {
            return "queue_delay"
        }
        if traceDouble(extraValue(extra, "callbackDelayMs")).map({ $0 >= SIGNIFICANT_BLE_TRACE_DELAY_MS }) == true {
            return "write_callback_delay"
        }
        if traceDouble(extraValue(extra, "remainingDelayMs")).map({ $0 >= SIGNIFICANT_BLE_TRACE_DELAY_MS }) == true {
            return "rate_limit_delay"
        }
        if traceDouble(extraValue(extra, "nextProcessDelayMs")).map({ $0 >= SIGNIFICANT_BLE_TRACE_DELAY_MS }) == true {
            return "next_process_delay"
        }
        if extraValue(extra, "retryDelayMs") != nil {
            return "write_retry"
        }
        if stage == "queued",
           traceInt(extraValue(extra, "queueSizeAfterAdd")).map({ $0 >= SIGNIFICANT_BLE_TRACE_QUEUE_SIZE }) == true
        {
            return "queue_depth"
        }
        return nil
    }

    private func extraValue(_ extra: [String: Any?], _ key: String) -> Any? {
        extra[key] ?? nil
    }

    private func nonBlankString(_ value: Any?) -> String? {
        guard let value else { return nil }
        let string: String
        if let value = value as? String {
            string = value
        } else {
            string = String(describing: value)
        }
        return string.isEmpty ? nil : string
    }

    private func traceInt64(_ value: Any?) -> Int64? {
        guard let value else { return nil }
        switch value {
        case let value as Int64:
            return value
        case let value as Int:
            return Int64(value)
        case let value as NSNumber:
            return value.int64Value
        case let value as String:
            return Int64(value)
        default:
            return nil
        }
    }

    private func traceInt(_ value: Any?) -> Int? {
        guard let value else { return nil }
        switch value {
        case let value as Int:
            return value
        case let value as NSNumber:
            return value.intValue
        case let value as String:
            return Int(value)
        default:
            return nil
        }
    }

    private func traceDouble(_ value: Any?) -> Double? {
        guard let value else { return nil }
        switch value {
        case let value as Double:
            return value
        case let value as Int:
            return Double(value)
        case let value as NSNumber:
            return value.doubleValue
        case let value as String:
            return Double(value)
        default:
            return nil
        }
    }

    private func maybeSendWireHandshake() {
        // Only attempt the v2 binary handshake once the glasses have advertised binary support via
        // wire_caps. Older builds that report new version but lack wire_caps stay on the legacy path.
        guard isNewVersion,
              peerWireCapsBinary,
              !wireHandshakeQueued,
              peerWireProtocolVersion < BleWireProtocol.protocolV2
        else { return }
        sendWireHandshake()
    }

    private func sendWireHandshake() {
        guard isNewVersion else { return }
        var flags = BleWireProtocol.flagHandshake
        flags |= BleWireProtocol.flagFirstFrag
        flags |= BleWireProtocol.flagLastFrag
        let payload = Data(BleWireProtocol.handshakePayloadV2.utf8)
        guard let packed = BleWireProtocol.packBinaryFragment(
            flags: flags,
            msgId: 0,
            fragIdx: 0,
            fragCount: 1,
            payload: payload
        ) else {
            return
        }
        Bridge.log("LIVE: Sending BLE wire v2 handshake")
        wireHandshakeQueued = true
        wireHandshakeSentGeneration = wireSessionGeneration
        enqueueWrite(packed, id: "-1", trace: nil, wireEpoch: wireSessionGeneration)
        // The handshake and its reply are fire-and-forget binary frames with no ACK
        // tracking; if either is lost, wireHandshakeQueued would block every future
        // attempt and the session would silently stay on the legacy string wire.
        // Re-arm after a grace period so negotiation can retry, bounded per session
        // so a peer that advertises binary but never answers doesn't get pinged
        // forever (later caps/version triggers may still retry explicitly).
        wireHandshakeAttempts += 1
        let scheduledGeneration = wireSessionGeneration
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.wireHandshakeRetryGraceSeconds) { [weak self] in
            guard let self else { return }
            guard scheduledGeneration == self.wireSessionGeneration else { return }
            if self.wireHandshakeQueued, self.peerWireProtocolVersion < BleWireProtocol.protocolV2 {
                Bridge.log(
                    "LIVE: BLE wire v2 handshake unanswered after \(Self.wireHandshakeRetryGraceSeconds)s " +
                        "(attempt \(self.wireHandshakeAttempts)/\(Self.wireHandshakeMaxAttempts)) - re-arming"
                )
                self.wireHandshakeQueued = false
                if self.wireHandshakeAttempts < Self.wireHandshakeMaxAttempts {
                    self.maybeSendWireHandshake()
                }
            }
        }
    }

    private func activateBinaryWireV2Session(logMessage: String) {
        peerWireProtocolVersion = BleWireProtocol.protocolV2
        useBinaryWireProtocol = true
        wireHandshakeQueued = false
        wireHandshakeAttempts = 0
        peerK900Le = true
        BleJsonCompact.markSessionConnected(epochMs: Int64(Date().timeIntervalSince1970 * 1000))
        Bridge.log(logMessage)
    }

    private func handlePeerWireHandshake() {
        if wireHandshakeSentGeneration != wireSessionGeneration {
            Bridge.log("LIVE: Ignoring wire v2 handshake reply from a previous session epoch")
            return
        }
        activateBinaryWireV2Session(logMessage: "LIVE: Peer confirmed BLE wire protocol v2")
    }

    private func processBinaryWireFrame(_ data: Data) {
        guard let info = BleWireProtocol.extractBinaryFragmentInfo(data) else {
            Bridge.log("LIVE: Failed to parse binary wire frame")
            return
        }

        if BleWireProtocol.isHandshakeV2(info) {
            handlePeerWireHandshake()
            return
        }

        if !useBinaryWireProtocol, isNewVersion {
            activateBinaryWireV2Session(logMessage: "LIVE: Auto-enabled BLE wire v2 from incoming binary frame")
        }

        guard let reassembled = incomingChunkReassembler.addBinaryFragment(
            msgId: info.msgId,
            fragIdx: Int(info.fragIdx),
            fragCount: Int(info.fragCount),
            data: info.payload
        ) else {
            return
        }

        guard let jsonString = String(data: reassembled, encoding: .utf8) else {
            Bridge.log("LIVE: Failed to decode reassembled binary wire payload")
            return
        }

        logWireMetrics(
            payloadBytes: reassembled.count,
            wireBytes: data.count,
            packetCount: Int(info.fragCount),
            protocolVersion: BleWireProtocol.protocolV2,
            direction: "glasses_to_phone",
            bridgeLogging: !BleTraceLogger.isQuietJson(jsonString)
        )
        processJsonMessage(jsonString)
    }

    private func compactWireJson(_ json: [String: Any]) -> [String: Any] {
        guard useBinaryWireProtocol, isNewVersion else { return json }
        return BleJsonCompact.encode(json)
    }

    private func expandCompactWireJson(_ json: [String: Any]) -> [String: Any]? {
        guard useBinaryWireProtocol, isNewVersion else { return json }
        return BleJsonCompact.decodeIfSupported(json)
    }

    private func logWireMetrics(
        payloadBytes: Int,
        wireBytes: Int,
        packetCount: Int,
        protocolVersion: Int,
        direction: String,
        bridgeLogging: Bool = true
    ) {
        transportLog(
            "BLE_TRACE direction=\(direction) proto=v\(protocolVersion) payload=\(payloadBytes) wire=\(wireBytes) packets=\(packetCount)",
            bridgeLogging: bridgeLogging
        )
    }

    private func transportLog(_ message: String, bridgeLogging: Bool) {
        if bridgeLogging {
            Bridge.log(message)
        } else {
            NSLog("%@", message)
        }
    }

    @discardableResult private func sendJsonBinary(
        jsonString: String,
        messageId: Int64,
        trackingId: String,
        wakeUp: Bool,
        requireAck: Bool,
        bridgeLogging: Bool
    ) -> Bool {
        let payload = Data(jsonString.utf8)
        let msgId = UInt16(truncatingIfNeeded: messageId)
        let fragments = MessageChunker.createBinaryFragments(
            payload: payload,
            msgId: msgId,
            wakeUp: wakeUp,
            ackRequested: requireAck && messageId >= 0
        )
        guard !fragments.isEmpty else {
            transportLog("LIVE: Failed to create binary wire fragments", bridgeLogging: bridgeLogging)
            return false
        }

        var totalWireBytes = 0
        for (index, fragment) in fragments.enumerated() {
            guard let packed = BleWireProtocol.packBinaryFragment(
                flags: fragment.flags,
                msgId: fragment.msgId,
                fragIdx: fragment.fragIdx,
                fragCount: fragment.fragCount,
                payload: fragment.payload
            ) else {
                return false
            }
            totalWireBytes += packed.count
            let isFinalChunk = index == fragments.count - 1
            let chunkTrackingId = (requireAck && isFinalChunk) ? trackingId : "-1"
            queueSend(packed, id: chunkTrackingId)

            if index < fragments.count - 1 {
                Thread.sleep(forTimeInterval: 0.05)
            }
        }

        logWireMetrics(
            payloadBytes: payload.count,
            wireBytes: totalWireBytes,
            packetCount: fragments.count,
            protocolVersion: BleWireProtocol.protocolV2,
            direction: "phone_to_glasses",
            bridgeLogging: bridgeLogging
        )
        transportLog(
            "LIVE: Binary v2 queued \(fragments.count) fragments, wireBytes=\(totalWireBytes)",
            bridgeLogging: bridgeLogging
        )
        return true
    }

    /// Sends with wakeup as `GlassesWakeRule` decides for the message.
    func sendJson(
        _ jsonOriginal: [String: Any],
        wakeUp: Bool = true,
        requireAck: Bool = true
    ) {
        sendJson(jsonOriginal, wakeUp: wakeUp, requireAck: requireAck, bridgeLogging: true)
    }

    @discardableResult private func sendJson(
        _ jsonOriginal: [String: Any],
        wakeUp wakeRequested: Bool,
        requireAck: Bool,
        bridgeLogging: Bool
    ) -> Bool {
        let trackedBefore = lastTrackedMessageId
        let queued = enqueueJson(jsonOriginal, wakeUp: wakeRequested, requireAck: requireAck, bridgeLogging: bridgeLogging)
        // A message that never reached the queue won't be acknowledged.
        if !queued, let id = lastTrackedMessageId, id != trackedBefore {
            finishDelivery(id, delivered: false)
        }
        return queued
    }

    private func enqueueJson(
        _ jsonOriginal: [String: Any],
        wakeUp wakeRequested: Bool,
        requireAck: Bool,
        bridgeLogging: Bool
    ) -> Bool {
        // Mentra Live 2: an envelope through the glasses transport, with no mId and no wake flag.
        if isMentraLive2 { return sendLive2Json(jsonOriginal) }
        let wakeUp = wakeRequested && GlassesWakeRule.wakes(jsonOriginal)
        do {
            var json = jsonOriginal
            var messageId: Int64 = -1
            var trackingId = "-1" // -1 means no ACK tracking needed

            if isNewVersion, requireAck {
                messageId = Int64(globalMessageId)
                json["mId"] = globalMessageId
                trackingId = String(globalMessageId)
                globalMessageId += 1
                lastTrackedMessageId = trackingId
                lastTrackedDelivered = nil
            }

            let jsonData = try JSONSerialization.data(withJSONObject: compactWireJson(json))
            if let jsonString = String(data: jsonData, encoding: .utf8) {
                let commandInfo = outgoingBleCommandTraceInfo(json)
                BleTraceLogger.logJson(
                    direction: "phone_to_glasses",
                    layer: "sdk_ble_command",
                    payload: json,
                    bytes: jsonData.count,
                    forwardToBridge: bridgeLogging
                )

                if useBinaryWireProtocol, isNewVersion {
                    return sendJsonBinary(
                        jsonString: jsonString,
                        messageId: messageId,
                        trackingId: trackingId,
                        wakeUp: wakeUp,
                        requireAck: requireAck,
                        bridgeLogging: bridgeLogging
                    )
                }

                // First check if the message needs chunking
                // Create a test C-wrapped version to check size
                var testWrapper: [String: Any] = [K900ProtocolUtils.FIELD_C: jsonString]
                if wakeUp {
                    testWrapper["W"] = 1
                }
                let testData = try JSONSerialization.data(withJSONObject: testWrapper)
                let testWrappedJson = String(data: testData, encoding: .utf8) ?? ""

                // Check if chunking is needed
                if MessageChunker.needsChunking(testWrappedJson) {
                    transportLog("LIVE: Message exceeds threshold, chunking required", bridgeLogging: bridgeLogging)

                    // Create chunks
                    let chunks = MessageChunker.createChunks(
                        originalJson: jsonString, messageId: messageId, wakeUp: wakeUp
                    )
                    guard !chunks.isEmpty else {
                        transportLog(
                            "LIVE: Failed to create BLE chunks within K900 packet limit",
                            bridgeLogging: bridgeLogging
                        )
                        return false
                    }
                    transportLog("LIVE: Sending \(chunks.count) chunks", bridgeLogging: bridgeLogging)

                    // Send each chunk
                    for (index, chunk) in chunks.enumerated() {
                        let chunkData = try JSONSerialization.data(withJSONObject: chunk)
                        if let chunkStr = String(data: chunkData, encoding: .utf8) {
                            // Pack each chunk using the normal K900 protocol
                            let packedData =
                                packJson(
                                    chunkStr,
                                    wakeUp: wakeUp && index == 0,
                                    bridgeLogging: bridgeLogging
                                ) ?? Data() // Only wakeup on first chunk

                            // Queue the chunk for sending
                            // Only track ACK for the final chunk (which has the mId)
                            // All other chunks get "-1" (no ACK tracking)
                            let isFinalChunk = (index == chunks.count - 1)
                            let chunkTrackingId = (requireAck && isFinalChunk) ? trackingId : "-1"
                            let trace = createBleWriteTrace(
                                commandInfo: commandInfo,
                                chunkId: chunk["id"] as? String,
                                chunkIndex: index,
                                totalChunks: chunks.count,
                                payloadBytes: chunkStr.data(using: .utf8)?.count,
                                packedBytes: packedData.count,
                                wakeup: wakeUp && index == 0,
                                chunked: true
                            )
                            logBleChunkTrace("created", trace, extra: [
                                "chunkJsonBytes": chunkStr.data(using: .utf8)?.count,
                                "messageBytes": jsonData.count,
                            ])
                            guard !packedData.isEmpty else { return false }
                            queueSend(packedData, id: chunkTrackingId, trace: trace)

                            // Add small delay between chunks to avoid overwhelming the connection
                            if index < chunks.count - 1 {
                                Thread.sleep(forTimeInterval: 0.05) // 50ms delay between chunks
                            }
                        }
                    }

                    transportLog("LIVE: All chunks queued for transmission", bridgeLogging: bridgeLogging)
                } else {
                    // Normal single message transmission
                    if (json["type"] as? String) == "take_photo" {
                        transportLog(
                            "LIVE: PHOTO PIPELINE BLE handoff — sendJson -> queueSend take_photo",
                            bridgeLogging: bridgeLogging
                        )
                    }
                    // Credentials reach the wire unchanged; diagnostic logs omit their values.
                    let loggedPayload = json["password"] == nil && json["coreToken"] == nil
                        ? jsonString : "<\(commandInfo.commandType) with credentials omitted>"
                    transportLog("LIVE: Sending data to glasses: \(loggedPayload)", bridgeLogging: bridgeLogging)
                    let packedData =
                        packJson(
                            jsonString,
                            wakeUp: wakeUp,
                            bridgeLogging: bridgeLogging
                        ) ?? Data()
                    let trace = createBleWriteTrace(
                        commandInfo: commandInfo,
                        chunkId: nil,
                        chunkIndex: nil,
                        totalChunks: nil,
                        payloadBytes: jsonData.count,
                        packedBytes: packedData.count,
                        wakeup: wakeUp,
                        chunked: false
                    )
                    logBleChunkTrace("created", trace, extra: [
                        "messageBytes": jsonData.count,
                    ])
                    guard !packedData.isEmpty else { return false }
                    queueSend(packedData, id: trackingId, trace: trace)
                }
                return true
            }
        } catch {
            transportLog("LIVE: Error creating JSON: \(error)", bridgeLogging: bridgeLogging)
        }
        return false
    }

    // MARK: - Status Requests

    private func requestBatteryStatus() {
        if isMentraLive2 {
            requestLive2Bes(.battery, [:])
            return
        }
        // cs_batv is a K900 protocol command handled directly by BES2700
        // It doesn't go through MTK Android, so it doesn't use ACK system
        let command: [String: Any] = [
            "C": "cs_batv",
            "V": 1,
            "B": "",
        ]

        if sendRawK900Command(command) {
            Bridge.log("LIVE: Sent cs_batv via queue (BES-handled command)")
        } else {
            Bridge.log("LIVE: Failed to send battery request")
        }
    }

    private func requestWifiStatus() {
        let json: [String: Any] = ["type": "request_wifi_status"]
        if isMentraLive2 {
            _ = sendLive2(Nodes.asg, .reportWifi, renamed(json, .reportWifi))
            return
        }
        sendJson(json, wakeUp: true)
    }

    func requestVersionInfo() {
        requestVersionInfo(requestId: nil)
    }

    /// The glasses_ready that asked for version_info; nil once it is answered or the link drops.
    private var versionInfoRequestSession: UUID?

    /// Asks for version_info until it arrives. Until then the phone can't know whether the service
    /// app ACKs messages, so this request has no ACK to retry on: its answer is the ACK.
    private func requestVersionInfoUntilAnswered(session: UUID, attempt: Int) {
        // The first request goes out as glasses_ready asks for it, before readiness is published;
        // follow-ups stop once this session's version_info arrives (which clears the session).
        if attempt > 0 {
            guard versionInfoRequestSession == session, connectionState == ConnTypes.CONNECTED else { return }
        }
        if attempt > 3 {
            reportDeliveryFailed(commandType: "request_version", messageId: nil, reason: "no_version_info")
            return
        }
        requestVersionInfo()
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            self?.requestVersionInfoUntilAnswered(session: session, attempt: attempt + 1)
        }
    }

    /// A message that never reached the glasses: the SDK's delegate hears it, not only the log.
    private func reportDeliveryFailed(commandType: String, messageId: Int64?, reason: String) {
        Bridge.log("LIVE: ❌ \(commandType)\(messageId.map { " (mId \($0))" } ?? "") not delivered: \(reason)")
        var body: [String: Any] = ["commandType": commandType, "reason": reason]
        if let messageId { body["mId"] = messageId }
        Bridge.sendTypedMessage("message_delivery_failed", body: body)
    }

    func requestVersionInfo(requestId: String?) {
        var json: [String: Any] = ["type": "request_version"]
        if let requestId {
            json["request_id"] = requestId
        }
        if isMentraLive2 {
            _ = requestLive2(Nodes.asg, MessageType.version, [:]) { [weak self] answer in
                self?.handleLive2VersionAnswer(answer, requestId: requestId)
            }
            return
        }
        // Wake ASG so the version request and its response can finish after idle.
        sendJson(json, wakeUp: true)
    }

    /// Mentra Live 2's answer to `version` for `requestId`: its versions, or a refusal.
    func handleLive2VersionAnswer(_ answer: MessageNode.Answer, requestId: String?) {
        if answer.ok { return handleLive2Version(answer.body ?? [:], requestId: requestId) }
        // A refused version request fails its waiter now, rather than at its timeout.
        guard let requestId else { return }
        Bridge.sendTypedMessage(
            "version_info_failed",
            body: ["request_id": requestId, "code": answer.code ?? "", "message": answer.message ?? ""]
        )
    }

    /// Mentra Live 2's versions: `asg` (the ASG client's build), `bes` and `system`. Every Mentra
    /// Live 2 ASG client takes the Wi-Fi forget and saved-networks protocol (version 1), under its
    /// session, and has deferred photos (2), Wi-Fi Direct (1) and hotspot OTA (1): Live 2 starts at
    /// PVT, with no older clients.
    func handleLive2Version(_ body: [String: Any], requestId: String?) {
        versionInfoRequestSession = nil
        let version: (String) -> String? = { (body[$0] as? String) ?? (body[$0] as? NSNumber)?.stringValue }
        var fields: [String: Any] = [
            "version_info_type": "version_info",
            "wifi_forget_result_version": 1,
            "saved_wifi_networks_version": 1,
            "deferred_photos": 2,
            "wifi_direct_version": 1,
            "hotspot_ota_version": 1,
        ]
        if let requestId { fields["request_id"] = requestId }
        if let ses = GlassesTransport.shared.messages.session(Nodes.asg) { fields["sid"] = Self.live2Sid(ses) }
        if let asg = version("asg") {
            fields["build_number"] = asg
            DeviceStore.shared.apply("glasses", "buildNumber", asg)
        }
        // The BES version the glasses proved, or "" until they have: never an earlier one.
        let bes = version("bes") ?? ""
        fields["bes_fw_version"] = bes
        DeviceStore.shared.apply("glasses", "besFirmwareVersion", bes)
        // The SoC's system version: the field every K900 update check reads (OtaUpdateCheckService).
        if let system = version("system") {
            fields["mtk_fw_version"] = system
            DeviceStore.shared.apply("glasses", "mtkFirmwareVersion", system)
            // Device info's "Firmware version" row.
            DeviceStore.shared.apply("glasses", "firmwareVersion", system)
        }
        applyAppCapabilities(fields)
        // One complete answer, as the local version-info accumulator expects it.
        Bridge.sendVersionInfo(fields)
    }

    /// What the glasses' service app supports, from the version_info that speaks for it.
    private func applyAppCapabilities(_ fields: [String: Any]) {
        guard let capabilities = GlassesAppCapabilities(fields: fields) else { return }
        DeviceStore.shared.apply("glasses", "deferredPhotosVersion", capabilities.deferredPhotos)
        DeviceStore.shared.apply("glasses", "hotspotOtaVersion", capabilities.hotspotOta)
    }

    private func sendCoreTokenToAsgClient() {
        Bridge.log("Preparing to send coreToken to ASG client")

        let coreToken = DeviceStore.shared.get("bluetooth", "core_token") as? String ?? ""
        if coreToken.isEmpty {
            Bridge.log("LIVE: No coreToken available to send to ASG client")
            return
        }

        let json: [String: Any] = [
            "type": "auth_token",
            "coreToken": coreToken,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]

        sendJson(json)
    }

    /// Send stored user email to the ASG client for Sentry crash reporting
    private func sendStoredUserEmailToAsgClient() {
        let storedEmail = DeviceStore.shared.store.get("bluetooth", "auth_email") as? String ?? ""

        guard !storedEmail.isEmpty else {
            Bridge.log("LIVE: No stored user email to send to ASG client")
            return
        }

        Bridge.log("LIVE: Sending stored user email to ASG client")
        sendUserEmailToGlasses(storedEmail)
    }

    // MARK: - Power Control Methods

    /**
     * Send shutdown command to the glasses.
     * This will initiate a graceful shutdown of the device.
     */
    @objc func sendShutdown() {
        Bridge.log("LIVE: 🔌 Sending shutdown command to glasses")
        let json: [String: Any] = ["type": "shutdown"]
        sendJson(json)
    }

    /**
     * Send reboot command to the glasses.
     * This will initiate a reboot of the device.
     */
    @objc func sendReboot() {
        Bridge.log("LIVE: 🔄 Sending reboot command to glasses")
        // Mentra Live 2: reboot is the update wire's request; the client replies, then reboots.
        if isMentraLive2 {
            _ = requestLive2(Nodes.asg, .reboot, [:]) { _ in }
            return
        }
        let json: [String: Any] = ["type": "reboot"]
        sendJson(json)
    }

    // MARK: - IMU Methods

    /**
     * Request a single IMU reading from the glasses
     * Power-optimized: sensors turn on briefly then off
     */
    @objc func requestImuSingle() {
        Bridge.log("Requesting single IMU reading")
        let json: [String: Any] = ["type": "imu_single"]
        sendJson(json)
    }

    /**
     * Start IMU streaming from the glasses
     * @param rateHz Sampling rate in Hz (1-100)
     * @param batchMs Batching period in milliseconds (0-1000)
     */
    @objc func startImuStream(rateHz: Int, batchMs: Int) {
        Bridge.log("Starting IMU stream: \(rateHz)Hz, batch: \(batchMs)ms")
        let json: [String: Any] = [
            "type": "imu_stream_start",
            "rate_hz": rateHz,
            "batch_ms": batchMs,
        ]
        sendJson(json)
    }

    /**
     * Stop IMU streaming from the glasses
     */
    @objc func stopImuStream() {
        Bridge.log("Stopping IMU stream")
        let json: [String: Any] = ["type": "imu_stream_stop"]
        sendJson(json)
    }

    /**
     * Subscribe to gesture detection on the glasses
     * Power-optimized: uses accelerometer-only at low rate
     * @param gestures Array of gestures to detect ("head_up", "head_down", "nod_yes", "shake_no")
     */
    @objc func subscribeToImuGestures(_ gestures: [String]) {
        Bridge.log("Subscribing to IMU gestures: \(gestures)")
        let json: [String: Any] = [
            "type": "imu_subscribe_gesture",
            "gestures": gestures,
        ]
        sendJson(json)
    }

    /**
     * Unsubscribe from all gesture detection
     */
    @objc func unsubscribeFromImuGestures() {
        Bridge.log("LIVE: Unsubscribing from IMU gestures")
        let json: [String: Any] = ["type": "imu_unsubscribe_gesture"]
        sendJson(json)
    }

    /**
     * Handle IMU response from glasses
     */
    private func handleImuResponse(_ json: [String: Any]) {
        guard let type = json["type"] as? String else {
            Bridge.log("LIVE: IMU response missing type")
            return
        }

        switch type {
        case "imu_response":
            // Single IMU reading
            handleSingleImuData(json)

        case "imu_stream_response":
            // Stream of IMU readings
            handleStreamImuData(json)

        case "imu_gesture_response":
            // Gesture detected
            handleImuGesture(json)

        case "imu_gesture_subscribed":
            // Gesture subscription confirmed
            if let gestures = json["gestures"] as? [String] {
                Bridge.log("LIVE: IMU gesture subscription confirmed: \(gestures)")
            }

        case "imu_ack":
            // Command acknowledgment
            if let message = json["message"] as? String {
                Bridge.log("LIVE: IMU command acknowledged: \(message)")
            }

        case "imu_error":
            // Error response
            if let error = json["error"] as? String {
                Bridge.log("LIVE: IMU error: \(error)")
            }

        default:
            Bridge.log("LIVE: Unknown IMU response type: \(type)")
        }
    }

    private func handleSingleImuData(_ json: [String: Any]) {
        guard let accel = json["accel"] as? [Double],
              let gyro = json["gyro"] as? [Double],
              let mag = json["mag"] as? [Double],
              let quat = json["quat"] as? [Double],
              let euler = json["euler"] as? [Double]
        else {
            Bridge.log("LIVE: Invalid IMU data format")
            return
        }

        Bridge.log(
            String(
                format:
                "LIVE: IMU Single Reading - Accel: [%.2f, %.2f, %.2f], Euler: [%.1f°, %.1f°, %.1f°]",
                accel[0], accel[1], accel[2],
                euler[0], euler[1], euler[2]
            )
        )

        // Emit event for other components
        let eventBody: [String: Any] = [
            "imu_data": [
                "accel": accel,
                "gyro": gyro,
                "mag": mag,
                "quat": quat,
                "euler": euler,
                "timestamp": Date().timeIntervalSince1970 * 1000,
            ],
        ]
        Bridge.sendTypedMessage("imu_data_event", body: eventBody)
    }

    private func handleStreamImuData(_ json: [String: Any]) {
        guard let readings = json["readings"] as? [[String: Any]] else {
            Bridge.log("LIVE: Invalid IMU stream data format")
            return
        }

        for reading in readings {
            handleSingleImuData(reading)
        }
    }

    private func handleImuGesture(_ json: [String: Any]) {
        guard let gesture = json["gesture"] as? String else {
            Bridge.log("LIVE: Invalid IMU gesture format")
            return
        }

        let timestamp = json["timestamp"] as? Double ?? Date().timeIntervalSince1970 * 1000

        Bridge.log("LIVE: IMU Gesture detected: \(gesture)")

        // Emit event for other components
        let eventBody: [String: Any] = [
            "imu_gesture": [
                "gesture": gesture,
                "timestamp": timestamp,
            ],
        ]
        Bridge.sendTypedMessage("imu_gesture_event", body: eventBody)
    }

    // MARK: - Update Methods

    private func updateBatteryStatus(level: Int, isCharging: Bool) {
        DeviceStore.shared.apply("glasses", "batteryLevel", level)
        DeviceStore.shared.apply("glasses", "charging", isCharging)

        if level >= 0 {
            Bridge.sendBatteryStatus(level: level, charging: isCharging)
        }
    }

    private func handleVoiceActivityDetectionStatus(enabled: Bool) {
        Bridge.log("LIVE: Voice Activity Detection \(enabled ? "enabled" : "disabled")")
        Bridge.sendVoiceActivityDetectionStatus(enabled)
    }

    private func handleSpeakingStatus(speaking: Bool) {
        guard voiceActivityDetectionEnabled else {
            Bridge.log("LIVE: Ignoring speaking status because Voice Activity Detection is disabled")
            return
        }
        Bridge.log("LIVE: Speaking status \(speaking ? "speaking" : "not speaking")")
        Bridge.sendSpeakingStatus(speaking)
    }

    private func handleSwitchStatus(
        switchType: Int, value: Int, timestamp: Int64, resultCode: Int = -1
    ) {
        Bridge.sendSwitchStatus(switchType: switchType, value: value, timestamp: timestamp)
        if switchType == Self.autoPowerOffSwitchType {
            let ok = resultCode == 0
            Bridge.log(
                "LIVE: 🔋 auto power-off sr_swit reply type=\(switchType) switch=\(value)"
                    + " result=\(resultCode) ok=\(ok)"
            )
        }
        if switchType == Self.voiceActivityDetectionSwitchType, value == 0 || value == 1 {
            handleVoiceActivityDetectionStatus(enabled: value == 1)
        }
    }

    private func updateWifiStatus(connected: Bool, ssid: String, ip: String, error: String? = nil) {
        Bridge.log("LIVE: 🌐 Updating WiFi status - connected: \(connected), ssid: \(ssid)")
        DeviceStore.shared.apply("glasses", "wifiConnected", connected)
        DeviceStore.shared.apply("glasses", "wifiSsid", ssid)
        DeviceStore.shared.apply("glasses", "wifiLocalIp", ip)
        emitWifiStatusChange(error: error)
    }

    private func updateHotspotStatus(enabled: Bool, ssid: String, password: String, ip: String, frequency: Int) {
        Bridge.log("LIVE: 🔥 Updating hotspot status - enabled: \(enabled), ssid: \(ssid)")
        DeviceStore.shared.apply("glasses", "hotspotEnabled", enabled)
        DeviceStore.shared.apply("glasses", "hotspotSsid", ssid)
        DeviceStore.shared.apply("glasses", "hotspotPassword", password)
        DeviceStore.shared.apply("glasses", "hotspotGatewayIp", ip) // This is the gateway IP from glasses
        DeviceStore.shared.apply("glasses", "hotspotFrequency", frequency)
        emitHotspotStatusChange()
    }

    private func handleHotspotError(errorMessage: String, timestamp: Int64) {
        Bridge.log("LIVE: 🔥 ❌ Hotspot error: \(errorMessage)")
        emitHotspotError(errorMessage: errorMessage, timestamp: timestamp)
    }

    private func emitHotspotError(errorMessage: String, timestamp: Int64) {
        let eventBody: [String: Any] = [
            "errorMessage": errorMessage,
            "timestamp": timestamp,
        ]
        Bridge.sendTypedMessage("hotspot_error", body: eventBody)
    }

    private func handleGalleryStatus(
        photoCount: Int, videoCount: Int, totalCount: Int,
        totalSize: Int64, hasContent: Bool, cameraBusy: Bool,
        cameraBusyReason: String?
    ) {
        Bridge.log(
            "LIVE: 📸 Received gallery status - photos: \(photoCount), videos: \(videoCount), total size: \(totalSize) bytes"
        )

        // Emit gallery status event like other status events
        var eventBody =
            [
                "type": "gallery_status",
                "photos": photoCount,
                "videos": videoCount,
                "total": totalCount,
                "totalSize": totalSize,
                "hasContent": hasContent,
                "cameraBusy": cameraBusy,
            ] as [String: Any]
        if let cameraBusyReason, !cameraBusyReason.isEmpty {
            eventBody["cameraBusyReason"] = cameraBusyReason
        }
        Bridge.sendTypedMessage("gallery_status", body: eventBody)
    }

    private static func galleryCameraBusy(_ json: [String: Any]) -> Bool {
        if let busy = json["cameraBusy"] as? Bool {
            return busy
        }
        if let busy = json["camera_busy"] as? Bool {
            return busy
        }
        if let reason = json["camera_busy"] as? String {
            let normalized = reason.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return !normalized.isEmpty && normalized != "false"
        }
        return false
    }

    private static func galleryCameraBusyReason(_ json: [String: Any]) -> String? {
        if let reason = json["cameraBusyReason"] as? String, !reason.isEmpty {
            return reason
        }
        if let reason = json["camera_busy"] as? String {
            let normalized = reason.trimmingCharacters(in: .whitespacesAndNewlines)
            return normalized.isEmpty || normalized.lowercased() == "false" ? nil : normalized
        }
        return nil
    }

    // MARK: - Timers

    private func startHeartbeat() {
        // Mentra Live 2 has no heartbeat: the BES pushes its battery.
        guard !isMentraLive2 else { return }
        Bridge.log("LIVE: 💓 Starting heartbeat mechanism")
        heartbeatCounter = 0

        // Ensure timer is created on main thread (required for RunLoop)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.heartbeatTimer?.invalidate()
            self.heartbeatTimer = Timer.scheduledTimer(
                withTimeInterval: self.HEARTBEAT_INTERVAL_MS, repeats: true
            ) { [weak self] _ in
                self?.sendHeartbeat()
            }
        }
    }

    private func stopHeartbeat() {
        Bridge.log("LIVE: 💓 Stopping heartbeat mechanism")

        // Ensure timer is stopped on main thread (same thread it was created on)
        DispatchQueue.main.async { [weak self] in
            self?.heartbeatTimer?.invalidate()
            self?.heartbeatTimer = nil
        }

        heartbeatCounter = 0
    }

    private func startSignalStrengthPolling() {
        Bridge.log("LIVE: 📶 Starting RSSI polling")
        stopSignalStrengthPolling()

        requestSignalStrength()

        let interval = DispatchTimeInterval.milliseconds(Int(SIGNAL_STRENGTH_READ_INTERVAL_MS * 1000))
        signalStrengthTimer = DispatchSource.makeTimerSource(queue: bluetoothQueue)
        signalStrengthTimer?.schedule(
            deadline: .now() + interval,
            repeating: interval
        )
        signalStrengthTimer?.setEventHandler { [weak self] in
            self?.requestSignalStrength()
        }
        signalStrengthTimer?.resume()
    }

    private func stopSignalStrengthPolling() {
        signalStrengthTimer?.cancel()
        signalStrengthTimer = nil
        signalStrengthReadInFlight = false
        Bridge.log("LIVE: 📶 Stopping RSSI polling")
    }

    private func requestSignalStrength() {
        guard let peripheral = connectedPeripheral else { return }
        guard !signalStrengthReadInFlight else {
            Bridge.log("LIVE: 📶 Skipping RSSI read - previous read still pending")
            return
        }

        signalStrengthReadInFlight = true
        peripheral.readRSSI()
    }

    private func updateSignalStrength(_ rssi: Int) {
        let now = Int(Date().timeIntervalSince1970 * 1000)
        DeviceStore.shared.apply("glasses", "signalStrength", rssi)
        DeviceStore.shared.apply("glasses", "signalStrengthUpdatedAt", now)
        Bridge.log("LIVE: 📶 RSSI: \(rssi) dBm")
    }

    private func sendHeartbeat() {
        guard fullyBooted, connectionState == ConnTypes.CONNECTED else {
            Bridge.log("LIVE: Skipping heartbeat - glasses not fully booted or not connected")
            return
        }
        if ProcessInfo.processInfo.systemUptime < besOtaHeartbeatSuppressedUntil {
            Bridge.log("LIVE: Skipping heartbeat while BES OTA owns the UART")
            return
        }

        // Send ping message to glasses hardware (no ACK needed for heartbeats)
        let pingJson: [String: Any] = ["type": "ping"]
        sendJson(pingJson, requireAck: false)

        // Send heartbeat to AsgClientService for connection monitoring
        let serviceHeartbeat: [String: Any] = [
            "type": "service_heartbeat",
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000), // milliseconds
            "heartbeat_counter": heartbeatCounter,
        ]
        sendJson(serviceHeartbeat, requireAck: false)

        heartbeatCounter += 1
        Bridge.log("LIVE: 💓 Heartbeat #\(heartbeatCounter) sent (BLE ping + service heartbeat)")

        // Request battery status periodically
        if heartbeatCounter % BATTERY_REQUEST_EVERY_N_HEARTBEATS == 0 {
            Bridge.log("LIVE: 🔋 Requesting battery status (heartbeat #\(heartbeatCounter))")
            requestBatteryStatus()
        }
    }

    private var readinessCheckDispatchTimer: DispatchSourceTimer?

    private func startReadinessCheckLoop() {
        pairFlow(
            "readiness",
            "start gatt=\(txCharacteristic != nil) id=\(connectedPeripheral?.identifier.uuidString ?? "-") name=\(connectedPeripheral?.name ?? "-")"
        )
        stopReadinessCheckLoop()

        readinessCheckCounter = 0
        clearPhysicalReadiness()
        sessionConnected = false
        glassesSessionId = nil
        streamControlVersion = 0
        // Mentra Live 2 is ready when its message channel is up.
        guard !isMentraLive2 else { return }

        Bridge.log("LIVE: 🔄 Starting glasses SOC readiness check loop")

        readinessCheckDispatchTimer = DispatchSource.makeTimerSource(queue: bluetoothQueue)
        readinessCheckDispatchTimer!.schedule(
            deadline: .now(), repeating: READINESS_CHECK_INTERVAL_MS
        )

        readinessCheckDispatchTimer!.setEventHandler { [weak self] in
            guard let self else { return }

            self.readinessCheckCounter += 1
            let gattReady = self.txCharacteristic != nil
            if self.readinessCheckCounter == 1 || self.readinessCheckCounter % 4 == 0 {
                self.pairFlow(
                    "readiness",
                    "n=\(self.readinessCheckCounter) gatt=\(gattReady) id=\(self.connectedPeripheral?.identifier.uuidString ?? "-")"
                )
            }
            Bridge.log(
                "LIVE: 🔄 Readiness check #\(self.readinessCheckCounter): waiting for glasses SOC to boot gatt=\(gattReady)"
            )

            // The timer fires on bluetoothQueue; the pending readiness exchange is main-actor state.
            // A tick queued just before glasses_ready stopped the loop must not start a new exchange.
            let check = self.readinessCheckCounter
            DispatchQueue.main.async { [weak self] in
                guard let self, self.readinessCheckDispatchTimer != nil else { return }
                self.sendPhoneReady(reason: "readiness check #\(check)")
            }
        }

        readinessCheckDispatchTimer!.resume()
    }

    private func stopReadinessCheckLoop() {
        let wasRunning = readinessCheckDispatchTimer != nil
        readinessCheckDispatchTimer?.cancel()
        readinessCheckDispatchTimer = nil
        if wasRunning {
            pairFlow(
                "readiness",
                "stop n=\(readinessCheckCounter) gatt=\(txCharacteristic != nil) id=\(connectedPeripheral?.identifier.uuidString ?? "-")"
            )
        }
        Bridge.log("LIVE: 🔄 Stopped glasses SOC readiness check loop")
    }

    private func startConnectionTimeout() {
        connectionTimeoutTimer?.invalidate()
        connectionTimeoutTimer = Timer.scheduledTimer(
            withTimeInterval: Double(CONNECTION_TIMEOUT_MS) / 1_000_000_000, repeats: false
        ) { [weak self] _ in
            guard let self else { return }

            if self.isConnecting, self.connectionState != ConnTypes.CONNECTED {
                self.pairFlow(
                    "connect_timeout",
                    "id=\(self.connectedPeripheral?.identifier.uuidString ?? "-") name=\(self.connectedPeripheral?.name ?? "-") state=\(self.connectionState)"
                )
                Bridge.log("LIVE: Connection timeout - closing GATT connection")
                self.isConnecting = false

                if let peripheral = self.connectedPeripheral {
                    self.centralManager?.cancelPeripheralConnection(peripheral)
                }
                // Released, so the reconnect below starts afresh and the cancel's late callback is ignored.
                self.connectedPeripheral = nil
                self.connectingPeripheral = nil

                self.handleReconnection()
            }
        }
    }

    private func stopConnectionTimeout() {
        connectionTimeoutTimer?.invalidate()
        connectionTimeoutTimer = nil
    }

    private func stopAllTimers() {
        stopHeartbeat()
        stopSignalStrengthPolling()
        stopReadinessCheckLoop()
        stopConnectionTimeout()
        stopMicBeat() // Stop LC3 audio micbeat
        resetPendingAckState(reason: "transport timers stopped")
        reconnectionWorkItem?.cancel()
        reconnectionWorkItem = nil
    }

    // MARK: - Event Emission

    /// A selected pairing target can stop advertising once GATT connects, before readiness
    /// promotes it to the default device. Re-emit only that explicit pending target; an
    /// established owner's connected glasses have no pending identity and remain hidden.
    private func emitConnectedPendingDeviceForPairingScan() {
        guard manualDiscoveryActive, let peripheral = connectedPeripheral,
              let name = peripheral.name,
              MentraLivePendingPairingTarget.shouldRecover(
                  isConnected: peripheral.state == .connected,
                  connectedName: name,
                  connectedIdentifier: peripheral.identifier.uuidString,
                  pendingName: DeviceStore.shared.get("bluetooth", "pending_device_name") as? String ?? "",
                  pendingIdentifier: DeviceStore.shared.get("bluetooth", "pending_device_address") as? String ?? ""
              )
        else {
            return
        }

        Bridge.log("LIVE: Pairing scan: recovering connected pending target \(name) (\(peripheral.identifier))")
        emitDiscoveredDevice(
            name,
            identifier: peripheral.identifier.uuidString,
            pairingMode: true,
            pairingCode: nil,
            securePairingCapable: DeviceStore.shared.get(
                "bluetooth",
                "pending_device_secure_pairing_capable"
            ) as? Bool
        )
    }

    private func discoveredAdvertisementName(
        _ peripheral: CBPeripheral,
        advertisementData: [String: Any]
    ) -> String? {
        if let name = peripheral.name, !name.isEmpty { return name }
        if let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String, !name.isEmpty {
            return name
        }
        return nil
    }

    /// Returns true when this advertisement changed the row the scan screen is showing.
    @discardableResult
    private func cacheAdvPairing(
        _ name: String,
        pairingMode: Bool,
        pairingCode: String?,
        securePairingCapable: Bool
    ) -> Bool {
        let next = CachedAdvPairing(
            pairingMode: pairingMode,
            pairingCode: pairingCode,
            securePairingCapable: securePairingCapable
        )
        if discoveredAdvPairing[name] == next {
            return false
        }
        discoveredAdvPairing[name] = next
        return true
    }

    /// Drops glasses that are not in pairing mode from the search results, once per change, so the
    /// next pairable advertisement lists them again.
    private func unlistNotPairable(_ name: String) {
        if cacheAdvPairing(name, pairingMode: false, pairingCode: nil, securePairingCapable: true) {
            guard let model = discoveredModelName(name) else { return }
            Bridge.removeDiscoveredDevice(model, name)
        }
    }

    private func emitDiscoveredDeviceFromCache(
        _ name: String,
        identifier: String = "",
        rssi: Int? = nil
    ) {
        let cached = discoveredAdvPairing[name]
        emitDiscoveredDevice(
            name,
            identifier: identifier,
            rssi: rssi,
            pairingMode: cached?.pairingMode,
            pairingCode: cached?.pairingCode,
            securePairingCapable: cached?.securePairingCapable
        )
    }

    private func emitDiscoveredDevice(
        _ name: String,
        identifier: String = "",
        rssi: Int? = nil,
        pairingMode: Bool? = nil,
        pairingCode: String? = nil,
        securePairingCapable: Bool? = nil
    ) {
        guard let model = discoveredModelName(name) else { return }
        Bridge.sendDiscoveredDevice(
            model,
            name,
            deviceAddress: identifier,
            rssi: rssi,
            pairingMode: pairingMode,
            pairingCode: pairingCode,
            securePairingCapable: securePairingCapable
        )
    }

    private func emitStopScanEvent() {
        // Use the standardized typed message function
        let body = [
            "deviceModel": "Mentra Live",
        ]
        Bridge.sendTypedMessage("compatible_glasses_search_stop", body: body)
    }

    // private func emitBatteryLevelEvent(level: Int, charging: Bool) {
    //   let eventBody: [String: Any] = [
    //     "battery_level": level,
    //     "is_charging": charging
    //   ]
    //   emitEvent("BatteryLevelEvent", body: eventBody)
    // }

    private func emitWifiStatusChange(error: String? = nil) {
        Bridge.sendWifiStatusChange(connected: wifiConnected, ssid: wifiSsid, localIp: wifiLocalIp, error: error)
    }

    private func emitHotspotStatusChange() {
        guard let status = HotspotStatus.fromStoreFields(
            enabled: hotspotEnabled,
            ssid: hotspotSsid,
            password: hotspotPassword,
            localIp: hotspotGatewayIp,
            frequency: hotspotFrequency
        ) else {
            return
        }
        Bridge.sendTypedMessage("hotspot_status_change", body: status.values)
    }

    private func emitRtmpStreamStatus(_ json: [String: Any]) {
        Bridge.sendTypedMessage("stream_status", body: json)
    }

    private func emitPhotoStatus(_ json: [String: Any]) {
        Bridge.sendPhotoStatus(json)
    }

    private func emitCameraStatus(_ json: [String: Any]) {
        Bridge.sendCameraStatus(json)
    }

    private func emitPhotoResponse(_ json: [String: Any]) {
        Bridge.sendPhotoResponse(json)
    }

    private func emitButtonPress(buttonId: String, pressType: String, timestamp: Int64) {
        let eventBody: [String: Any] = [
            "device_model": "Mentra Live",
            "button_id": buttonId,
            "press_type": pressType,
            "timestamp": timestamp,
        ]

        // emitEvent("onCoreEvent", body: eventBody)
    }

    private func emitVersionInfo(
        appVersion: String, buildNumber: String, deviceModel: String, androidVersion: String,
        otaVersionUrl: String, firmwareVersion: String, bluetoothMacAddress: String
    ) {
        let eventBody: [String: Any] = [
            "app_version": appVersion,
            "build_number": buildNumber,
            "device_model": deviceModel,
            "android_version": androidVersion,
            "ota_version_url": otaVersionUrl,
            "firmware_version": firmwareVersion,
            "bt_mac_address": bluetoothMacAddress,
        ]

        Bridge.sendVersionInfo(eventBody)
    }

    // MARK: - Cleanup

    private func destroy() {
        // Nothing waiting for these glasses may reach the next ones.
        GlassesTransport.shared.peer(nil)
        pairFlow(
            "destroy",
            "name=\(connectedPeripheral?.name ?? "-") id=\(connectedPeripheral?.identifier.uuidString ?? "-") scanning=\(isScanning)"
        )

        isKilled = true
        for held in heldBesLogs.values {
            held.flush?.cancel()
        }
        heldBesLogs.removeAll()
        // The pairing state outlives the manager; only its timer belongs to this instance.
        cancelPairingPauseTimer()
        unpairFlushWorkItem?.cancel()
        unpairFlushWorkItem = nil
        unpairFlushPending = false

        // Stop scanning
        if isScanning {
            stopScan()
            emitStopScanEvent()
        }

        // Stop phone audio monitor
        phoneAudioMonitor?.stopMonitoring()
        Bridge.log("LIVE: 🎵 Phone audio monitor stopped")

        // Stop all timers
        stopAllTimers()
        resetWireNegotiationState()
        resetReadinessExchange()
        commandQueue.removeAll() // stale writes die with the session
        failQueuedDeliveries()
        closeL2capChannels()

        // Disconnect BLE
        cancelPendingReconnect(reason: "destroy")
        if let peripheral = connectedPeripheral {
            centralManager?.cancelPeripheralConnection(peripheral)
        }

        clearPhysicalReadiness()
        DeviceStore.shared.apply("glasses", "connected", false)
        DeviceStore.shared.apply("glasses", "wifiConnected", false)
        DeviceStore.shared.apply("glasses", "wifiSsid", "")
        DeviceStore.shared.apply("glasses", "wifiLocalIp", "")
        DeviceStore.shared.apply("glasses", "hotspotEnabled", false)
        DeviceStore.shared.apply("glasses", "hotspotSsid", "")
        DeviceStore.shared.apply("glasses", "hotspotPassword", "")
        DeviceStore.shared.apply("glasses", "hotspotGatewayIp", "")
        DeviceStore.shared.apply("glasses", "hotspotFrequency", 0)

        connectedPeripheral = nil
        discoveredPeripherals.removeAll()
        discoveredAdvPairing.removeAll()
        centralManager?.delegate = nil
        centralManager = nil

        updateConnectionState(ConnTypes.DISCONNECTED)
        resetSecurePairingSession()
        stopObservingAudioSetupInputs()
    }
}

// MARK: - Audio setup

extension MentraLive {
    nonisolated static func monotonicNowMs() -> Int {
        Int(ProcessInfo.processInfo.systemUptime * 1000)
    }

    private static let audioSetupInputKeys: Set<String> = [
        "fullyBooted", "bluetoothClassicConnected", "bluetoothClassicProfilesConnected", "bluetoothAudioRouted",
    ]

    /// Readiness (from any writer, including `sr_hrt ready=0`) and the phone's three audio
    /// signals re-evaluate the state in the same update that changed them.
    fileprivate func observeAudioSetupInputs() {
        guard audioSetupStoreListenerId == nil else { return }
        audioSetup.startPhase(.reconnect, nowMs: audioSetupNowMs())
        audioSetupStoreListenerId = DeviceStore.shared.store.addListener { [weak self] category, changes in
            MainActor.assumeIsolated {
                guard category == "glasses",
                      changes.keys.contains(where: { MentraLive.audioSetupInputKeys.contains($0) })
                else { return }
                self?.refreshAudioSetup(trigger: "status")
            }
        }
        refreshAudioSetup(trigger: "init")
    }

    fileprivate func stopObservingAudioSetupInputs() {
        if let id = audioSetupStoreListenerId {
            DeviceStore.shared.store.removeListener(id)
            audioSetupStoreListenerId = nil
        }
        audioSetupDeadlineWorkItem?.cancel()
        audioSetupDeadlineWorkItem = nil
    }

    /// The phone's view: the Classic bond, a connected HFP input or a matching Bluetooth output.
    private func phoneAudioUp() -> Bool {
        ["bluetoothClassicConnected", "bluetoothClassicProfilesConnected", "bluetoothAudioRouted"].contains {
            DeviceStore.shared.get("glasses", $0) as? Bool == true
        }
    }

    /// The BLE session ended. Its `classic_link` report no longer applies.
    fileprivate func endAudioSetupSession() {
        audioSetup.endSession()
        #if !os(macOS)
            AudioSessionMonitor.glassesReportClassicLink = false
        #endif
        refreshAudioSetup(trigger: "disconnect")
    }

    /// Feeds `GlassesAudioSetupPolicy`, arms one timer for its next deadline and publishes on change.
    /// Only the active driver publishes; a manager being created or torn down stays quiet.
    fileprivate func refreshAudioSetup(trigger: String, sessionReady: Bool? = nil) {
        guard (DeviceManager.shared.sgc as AnyObject?) === self else {
            audioSetupDeadlineWorkItem?.cancel()
            audioSetupDeadlineWorkItem = nil
            return
        }
        let nowMs = audioSetupNowMs()
        let decision = audioSetup.evaluate(
            sessionReady: sessionReady ?? fullyBooted,
            phoneAudioUp: phoneAudioUp(),
            nowMs: nowMs
        )
        audioSetupDeadlineWorkItem?.cancel()
        audioSetupDeadlineWorkItem = nil
        if let deadlineMs = decision.nextDeadlineMs {
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.audioSetupDeadlineWorkItem = nil
                self.refreshAudioSetup(trigger: "deadline")
            }
            audioSetupDeadlineWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(deadlineMs - nowMs, 0)), execute: work)
        }
        guard DeviceStore.shared.publishAudioSetup(decision.state) else { return }
        Bridge.log(
            "PAIRFLOW: audio_setup state=\(decision.state.name) phase=\(audioSetup.phase.logName) afterMs=\(nowMs - audioSetup.phaseStartedAtMs) trigger=\(trigger) glassesReport=\(audioSetup.glassesReportsClassicLink ? "a2dp:\(audioSetup.glassesA2dp),hfp:\(audioSetup.glassesHfp)" : "none") phoneAudio=\(phoneAudioUp())"
        )
    }
}

// MARK: - K900 Protocol Utilities

extension MentraLive {
    /**
     * Pack raw byte data with K900 BES2700 protocol format
     * Format: ## + command_type + length(2bytes) + data + $$
     */
    private func packDataCommand(_ data: Data?, cmdType: UInt8) -> Data? {
        guard let data else { return nil }

        let dataLength = data.count

        // Command structure: ## + type + length(2 bytes) + data + $$
        var result = Data(capacity: dataLength + 7) // 2(start) + 1(type) + 2(length) + data + 2(end)

        // Start code ##
        result.append(contentsOf: K900ProtocolUtils.CMD_START_CODE)

        // Command type
        result.append(cmdType)

        // Length (2 bytes, big-endian)
        result.append(UInt8((dataLength >> 8) & 0xFF)) // MSB first
        result.append(UInt8(dataLength & 0xFF)) // LSB second

        // Copy the data
        result.append(data)

        // End code $$
        result.append(contentsOf: K900ProtocolUtils.CMD_END_CODE)

        return result
    }

    /**
     * Heuristically detect the K900 STRING length field's endianness for a received frame. Mirrors
     * the firmware and Android codec: a length is plausible when it is non-zero, within the 512-byte
     * cap, and the full framed command fits inside the buffer; when both fit, prefer the one landing
     * on the trailing `$$`, then the smaller. Returns (length, isLittleEndian) or nil.
     */
    private func k900DetectStringLength(_ bytes: [UInt8]) -> (length: Int, isLe: Bool)? {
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
     * Parse a `wire_caps` object from a version_info/glasses_ready message and update the negotiated
     * per-link endianness and binary support. Missing wire_caps leaves the legacy defaults (BE, no
     * binary) untouched so older glasses keep working.
     */
    /// Drop every negotiated wire-session artifact and bump the session generation so
    /// scheduled callbacks from the old session stand down. Called on BLE disconnect and on
    /// glasses_ready: the glasses run onTransportReset() before sending glasses_ready, so a
    /// mid-link ASG restart (no BLE disconnect) resets THEIR side to legacy framing - the
    /// phone must treat every glasses_ready as a new wire epoch and renegotiate (bounded by
    /// the per-session handshake attempt cap) instead of trusting stale v2-active state.
    private func resetWireNegotiationState() {
        incomingChunkReassembler.clear()
        peerWireProtocolVersion = 0
        useBinaryWireProtocol = false
        wireHandshakeQueued = false
        wireHandshakeAttempts = 0
        wireSessionGeneration += 1
        peerK900Le = false
        peerWireCapsBinary = false
        peerFilePayloadV2 = false
        peerWearTuning = false
        peerMicTuning = false
        micTuningGeneration = 0
        BleJsonCompact.resetSession()
        wireHandshakeSentGeneration = -1
    }

    /// ANCS notification IDs live for the BLE link, not the wire epoch. A
    /// glasses_ready message may reset wire negotiation without disconnecting,
    /// so clear this state only when the BLE session itself ends.
    private func resetAncsRelayState() {
        ancsAppIdentifiers.removeAll()
        ancsRelayEnableRequested = false
    }

    /// Sends phone_ready to (re)start the glasses-driven readiness flow.
    private func sendPhoneReady(reason: String) {
        let readyId = pendingReadyId ?? UUID().uuidString
        pendingReadyId = readyId
        pairFlow("phone_ready", "reason=\(reason) gatt=\(txCharacteristic != nil) id=\(connectedPeripheral?.identifier.uuidString ?? "-")")
        Bridge.log(
            "LIVE: 📱 Sending phone_ready to glasses (\(reason), exchange \(readyId)) - waiting for glasses_ready response"
        )
        let readyMsg: [String: Any] = [
            "type": "phone_ready",
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
            "readyId": readyId,
        ]
        sendJson(readyMsg, wakeUp: true)
    }

    /// Tracks the glasses process session id (`sid`) and re-runs the phone-driven readiness
    /// flow when it changes under a live BLE link. The BES holds the link across asg_client
    /// restarts (APK OTA, crash recovery), so a restarted glasses process is invisible to
    /// transport state; the sid is the explicit protocol signal.
    ///
    /// Tri-state by design (retro-compat with pre-sid glasses builds): no `sid` key = legacy
    /// glasses, do nothing; sid appearing on an ESTABLISHED session (upgrade OTA from a
    /// pre-sid build) or differing from the recorded one = restart; same sid = no action.
    /// A restart is a LOGICAL session reset: send phone_ready immediately (bypassing the
    /// sr_hrt heartbeat's stale-readiness suppression); the returning glasses_ready runs
    /// the full existing remote-wire-reset flow. Keep the physical connection intact,
    /// but mark readiness pending until that new wire epoch has been established.
    private func handleGlassesSessionId(_ json: [String: Any]) {
        guard let sid = json["sid"] as? String, !sid.isEmpty else { return }
        let previous = glassesSessionId
        if sid == previous { return }
        glassesSessionId = sid
        if previous == nil, !readinessCompletedThisBleSession {
            // First sid of a fresh BLE session before readiness completes: the normal
            // pairing/readiness flow is already running - just record it.
            return
        }
        Bridge.log(
            "LIVE: 🔁 Glasses session changed (\(previous ?? "<pre-sid build>") -> \(sid)) - " +
                "asg restarted under a live link, re-running readiness"
        )
        // Emit the existing connected-but-not-ready status without invoking the
        // physical-disconnect side effects of DeviceStore.apply(fullyBooted: false).
        DeviceStore.shared.set("glasses", "fullyBooted", false)
        updateOwnLink()
        sendPhoneReady(reason: "glasses session changed")
        Bridge.sendTypedMessage(
            "glasses_session_changed",
            body: ["previous_sid": previous ?? "", "sid": sid]
        )
    }

    private func parsePeerWireCaps(_ json: [String: Any]) {
        guard let caps = json["wire_caps"] as? [String: Any] else { return }
        if (caps["k900_le"] as? Bool) == true {
            if !peerK900Le {
                peerK900Le = true
                Bridge.log("LIVE: wire_caps negotiated k900 endian=LE")
            }
        }
        if caps.keys.contains("binary") {
            peerWireCapsBinary = (caps["binary"] as? Bool) == true
        }
        if caps.keys.contains("file_payload_v2") {
            peerFilePayloadV2 = (caps["file_payload_v2"] as? Bool) == true
        }
        if caps.keys.contains("wear_tuning"), !peerWearTuning {
            let supported = (caps["wear_tuning"] as? Bool) == true
                || ((caps["wear_tuning"] as? NSNumber)?.intValue ?? 0) != 0
            if supported {
                peerWearTuning = true
                Bridge.log("LIVE: wire_caps wear_tuning supported")
                // Nothing to push: wear reporting starts off on the glasses
                // and stays off until the tuning screen asks for it. One read
                // per link: the flag is cleared on every wire epoch, but the
                // glasses only forget tuning on BLE disconnect.
                if !wearTuningQueriedThisLink {
                    wearTuningQueriedThisLink = true
                    requestWearTuning()
                }
            }
        }
        if caps.keys.contains("mic_tuning"), !peerMicTuning {
            let supported = (caps["mic_tuning"] as? Bool) == true
                || ((caps["mic_tuning"] as? NSNumber)?.intValue ?? 0) != 0
            if supported {
                peerMicTuning = true
                // Caps can land after the on-connect batch already ran, which
                // would have skipped the tuning send.
                Bridge.log("LIVE: wire_caps mic_tuning supported")
                sendMicTuningSetting()
            }
        }
    }

    private func advertiseFilePayloadCapabilityToBes() {
        guard !isMentraLive2, peerFilePayloadV2 else { return }
        let body = "{\"max\":\(K900ProtocolUtils.FILE_PACK_SIZE)}"
        let command: [String: Any] = ["C": "cs_file_payload", "B": body]
        if sendRawK900Command(command) {
            Bridge.log(
                "LIVE: 📦 Advertised file payload ceiling \(K900ProtocolUtils.FILE_PACK_SIZE) to BES"
            )
        }
    }

    /**
     * Pack raw byte data with K900 BES2700 protocol format for phone-to-device communication
     * Format: ## + command_type + length(2bytes) + data + $$
     * Uses little-endian byte order for length field
     */
    private func packDataToK900(_ data: Data?, cmdType: UInt8, littleEndian: Bool = false) -> Data? {
        guard let data else { return nil }

        let dataLength = data.count

        // Command structure: ## + type + length(2 bytes) + data + $$
        var result = Data(capacity: dataLength + 7) // 2(start) + 1(type) + 2(length) + data + 2(end)

        // Start code ##
        result.append(contentsOf: K900ProtocolUtils.CMD_START_CODE)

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
        result.append(contentsOf: K900ProtocolUtils.CMD_END_CODE)

        return result
    }

    /**
     * Pack a JSON string for phone-to-K900 device communication
     * 1. Wrap with C-field: {"C": jsonData}
     * 2. Then pack with BES2700 protocol using little-endian: ## + type + length + {"C": jsonData} + $$
     */
    private func packJson(
        _ jsonData: String?,
        wakeUp: Bool = false,
        bridgeLogging: Bool = true
    ) -> Data? {
        guard let jsonData else { return nil }

        do {
            // First wrap with C-field
            var wrapper: [String: Any] = [K900ProtocolUtils.FIELD_C: jsonData]
            if wakeUp {
                wrapper["W"] = 1 // Add W field as seen in MentraLiveSGC (optional)
            }

            // Convert to string
            let jsonData = try JSONSerialization.data(withJSONObject: wrapper)
            guard let wrappedJson = String(data: jsonData, encoding: .utf8) else { return nil }

            // Then pack with BES2700 protocol format using the negotiated endianness
            let jsonBytes = wrappedJson.data(using: .utf8)!
            return packDataToK900(
                jsonBytes,
                cmdType: K900ProtocolUtils.CMD_TYPE_STRING,
                littleEndian: peerK900Le
            )

        } catch {
            transportLog(
                "Error creating JSON wrapper for K900: \(error)",
                bridgeLogging: bridgeLogging
            )
            return nil
        }
    }

    /**
     * Create a C-wrapped JSON object ready for protocol formatting
     * Format: {"C": content}
     */
    private func createCWrappedJson(_ content: String) -> String? {
        do {
            let wrapper: [String: Any] = [K900ProtocolUtils.FIELD_C: content]
            let jsonData = try JSONSerialization.data(withJSONObject: wrapper)
            return String(data: jsonData, encoding: .utf8)
        } catch {
            Bridge.log("Error creating C-wrapped JSON: \(error)")
            return nil
        }
    }

    /**
     * Check if data follows the K900 BES2700 protocol format
     * Verifies if data starts with ## markers
     */
    private func isK900ProtocolFormat(_ data: Data?) -> Bool {
        guard let data, data.count >= 7 else { return false }

        let bytes = [UInt8](data)
        return bytes[0] == K900ProtocolUtils.CMD_START_CODE[0]
            && bytes[1] == K900ProtocolUtils.CMD_START_CODE[1]
    }

    // MARK: - Glasses media volume (K900)

    private func k900JsonInt(_ json: [String: Any], _ key: String) -> Int? {
        if let v = json[key] as? Int { return v }
        if let n = json[key] as? NSNumber { return n.intValue }
        return nil
    }

    /// Parse K900 `B` field as dictionary or JSON string.
    private func k900ParseBody(_ body: Any?) -> [String: Any]? {
        if let d = body as? [String: Any] { return d }
        if let s = body as? String,
           let data = s.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        {
            return obj
        }
        return nil
    }

    private func cancelGlassesMediaVolumeTimeout() {
        glassesMediaVolumeTimeoutWorkItem?.cancel()
        glassesMediaVolumeTimeoutWorkItem = nil
    }

    /// Starts the reply timeout once the volume command has left the send queue.
    private func startGlassesMediaVolumeTimeoutOnceSent() {
        glassesMediaVolumeLock.lock()
        let waiting = glassesMediaVolumeGetCompletion != nil || glassesMediaVolumeSetCompletion != nil
        glassesMediaVolumeLock.unlock()
        if waiting {
            scheduleGlassesMediaVolumeTimeout()
        }
    }

    private func scheduleGlassesMediaVolumeTimeout() {
        cancelGlassesMediaVolumeTimeout()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.glassesMediaVolumeLock.lock()
            let getC = self.glassesMediaVolumeGetCompletion
            let setC = self.glassesMediaVolumeSetCompletion
            self.glassesMediaVolumeGetCompletion = nil
            self.glassesMediaVolumeSetCompletion = nil
            self.glassesMediaVolumeLock.unlock()
            let err = NSError(
                domain: "MentraLive",
                code: -1001,
                userInfo: [NSLocalizedDescriptionKey: "glasses_volume_timeout"]
            )
            if let getC {
                DispatchQueue.main.async { getC(.failure(err)) }
            }
            if let setC {
                DispatchQueue.main.async { setC(.failure(err)) }
            }
        }
        glassesMediaVolumeTimeoutWorkItem = work
        bluetoothQueue.asyncAfter(deadline: .now() + Self.glassesMediaVolumeTimeoutSec, execute: work)
    }

    private func failPendingGlassesVolumeGet(_ error: Error) {
        cancelGlassesMediaVolumeTimeout()
        glassesMediaVolumeLock.lock()
        let c = glassesMediaVolumeGetCompletion
        glassesMediaVolumeGetCompletion = nil
        glassesMediaVolumeLock.unlock()
        if let c {
            DispatchQueue.main.async { c(.failure(error)) }
        }
    }

    private func failPendingGlassesVolumeSet(_ error: Error) {
        cancelGlassesMediaVolumeTimeout()
        glassesMediaVolumeLock.lock()
        let c = glassesMediaVolumeSetCompletion
        glassesMediaVolumeSetCompletion = nil
        glassesMediaVolumeLock.unlock()
        if let c {
            DispatchQueue.main.async { c(.failure(error)) }
        }
    }

    /// The BES heartbeat: SOC readiness, then the battery level and charging bit.
    private func handleHeartbeat(ready readyResponse: Int, percentage: Int, charging chargingBit: Bool?) {
        // Without a charging bit, keep the last known state instead of defaulting to not-charging.
        let charging = chargingBit ?? self.charging

        // SOC is still booting
        if readyResponse == 0 {
            Bridge.log("LIVE: K900 SOC not ready (ready=0)")
            fullyBooted = false
            Bridge.sendTypedMessage("glasses_not_ready", body: [:])

            // Check for low battery during pairing
            if percentage > 0, percentage <= 20 {
                Bridge.sendPairFailureEvent("errors:pairingBatteryTooLow")
                return
            }
        }

        // Update battery status if we have valid data
        if percentage > 0 {
            updateBatteryStatus(level: percentage, isCharging: charging)
        }

        if readyResponse == 1 {
            Bridge.log("K900 SOC ready")
            // Only send phone_ready if we haven't already established connection
            // This prevents re-initialization on every heartbeat after initial connection
            // The ready flag is reset on disconnect/reconnect, so this won't prevent proper reconnection
            if !fullyBooted {
                sendPhoneReady(reason: "SOC ready")
            }
        }
    }

    /// A BES touchpad gesture, as a touch_event for the frontend.
    private func handleTouchGesture(_ gestureType: Int) {
        guard let gestureName = mapK900GestureType(gestureType) else {
            Bridge.log("Unknown K900 gesture type: \(gestureType)")
            return
        }
        Bridge.log("LIVE: 👆 K900 touchpad event - Type: \(gestureType) -> \(gestureName)")
        Bridge.sendTouchEvent(
            deviceModel: deviceModel,
            gestureName: gestureName,
            timestamp: Int64(Date().timeIntervalSince1970 * 1000)
        )
    }

    /// The mic level readout, unless measured under a config we have already replaced.
    private func handleMicLevel(rms: Int, gateOpen: Int, speakerElevated: Int, generation: Int) {
        guard generation >= micTuningGeneration else { return }
        Bridge.sendMicRms(rms: rms, gateOpen: gateOpen != 0, speakerElevated: speakerElevated != 0, generation: generation)
    }

    private func handleSrGetvol(volume vol: Int, status: Int) {
        glassesMediaVolumeLock.lock()
        let waiting = glassesMediaVolumeGetCompletion != nil
        glassesMediaVolumeLock.unlock()

        guard waiting else {
            Bridge.log("LIVE: sr_getvol received with no pending request (status=\(status), vol=\(vol))")
            return
        }

        guard vol >= 0, vol <= 15 else {
            Bridge.log("LIVE: sr_getvol invalid vol=\(vol)")
            failPendingGlassesVolumeGet(
                NSError(
                    domain: "MentraLive",
                    code: -1002,
                    userInfo: [NSLocalizedDescriptionKey: "glasses_volume_invalid_response"]
                )
            )
            return
        }

        Bridge.log("LIVE: sr_getvol received vol=\(vol) (0-15), statusCode=\(status)")

        cancelGlassesMediaVolumeTimeout()
        glassesMediaVolumeLock.lock()
        let c = glassesMediaVolumeGetCompletion
        glassesMediaVolumeGetCompletion = nil
        glassesMediaVolumeLock.unlock()
        if let c {
            DispatchQueue.main.async {
                c(.success(["level": vol, "statusCode": status]))
            }
        }
    }

    private func handleSrVol(status replyStatus: Int?) {
        let status = replyStatus ?? -1

        glassesMediaVolumeLock.lock()
        let waiting = glassesMediaVolumeSetCompletion != nil
        glassesMediaVolumeLock.unlock()

        guard waiting else {
            Bridge.log("LIVE: sr_vol received with no pending request (status=\(status))")
            return
        }

        cancelGlassesMediaVolumeTimeout()
        glassesMediaVolumeLock.lock()
        let c = glassesMediaVolumeSetCompletion
        glassesMediaVolumeSetCompletion = nil
        glassesMediaVolumeLock.unlock()
        if let c {
            DispatchQueue.main.async {
                c(.success(["statusCode": status]))
            }
        }
    }

    private func sendGlassesMediaVolumeGetCommand() -> Bool {
        if isMentraLive2 {
            defer { startGlassesMediaVolumeTimeoutOnceSent() }
            return requestLive2Bes(.volume, [:])
        }
        let command: [String: Any] = [
            "C": "cs_getvol",
            "V": 1,
            "B": "",
        ]
        return sendRawK900Command(command, wakeUp: true, onDequeued: startGlassesMediaVolumeTimeoutOnceSent)
    }

    private func sendGlassesMediaVolumeSetCommand(level: Int) -> Bool {
        let clamped = max(0, min(15, level))
        if isMentraLive2 {
            defer { startGlassesMediaVolumeTimeoutOnceSent() }
            return requestLive2Bes(.setVolume, ["volume": clamped])
        }
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: ["vol": clamped])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else { return false }
            let command: [String: Any] = [
                "C": "cs_vol",
                "V": 1,
                "B": bodyString,
            ]
            return sendRawK900Command(command, wakeUp: true, onDequeued: startGlassesMediaVolumeTimeoutOnceSent)
        } catch {
            Bridge.log("LIVE: Error encoding cs_vol body: \(error)")
            return false
        }
    }

    /// Read glasses media step volume (0–15) via K900 `cs_getvol` / `sr_getvol`.
    func getGlassesMediaVolume(completion: @escaping (Result<[String: Any], Error>) -> Void) {
        glassesMediaVolumeLock.lock()
        if glassesMediaVolumeGetCompletion != nil || glassesMediaVolumeSetCompletion != nil {
            glassesMediaVolumeLock.unlock()
            completion(
                .failure(
                    NSError(
                        domain: "MentraLive",
                        code: -1003,
                        userInfo: [NSLocalizedDescriptionKey: "glasses_volume_busy"]
                    )
                )
            )
            return
        }
        glassesMediaVolumeGetCompletion = completion
        glassesMediaVolumeLock.unlock()

        guard GlassesTransport.shared.reachable() else {
            failPendingGlassesVolumeGet(
                NSError(
                    domain: "MentraLive",
                    code: -1004,
                    userInfo: [NSLocalizedDescriptionKey: "glasses_not_ready"]
                )
            )
            return
        }

        if !sendGlassesMediaVolumeGetCommand() {
            failPendingGlassesVolumeGet(
                NSError(
                    domain: "MentraLive",
                    code: -1005,
                    userInfo: [NSLocalizedDescriptionKey: "glasses_volume_send_failed"]
                )
            )
        }
    }

    /// Set glasses media step volume (0–15) via K900 `cs_vol` / `sr_vol`.
    func setGlassesMediaVolume(level: Int, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        glassesMediaVolumeLock.lock()
        if glassesMediaVolumeGetCompletion != nil || glassesMediaVolumeSetCompletion != nil {
            glassesMediaVolumeLock.unlock()
            completion(
                .failure(
                    NSError(
                        domain: "MentraLive",
                        code: -1003,
                        userInfo: [NSLocalizedDescriptionKey: "glasses_volume_busy"]
                    )
                )
            )
            return
        }
        glassesMediaVolumeSetCompletion = completion
        glassesMediaVolumeLock.unlock()

        guard GlassesTransport.shared.reachable() else {
            failPendingGlassesVolumeSet(
                NSError(
                    domain: "MentraLive",
                    code: -1004,
                    userInfo: [NSLocalizedDescriptionKey: "glasses_not_ready"]
                )
            )
            return
        }

        if !sendGlassesMediaVolumeSetCommand(level: level) {
            failPendingGlassesVolumeSet(
                NSError(
                    domain: "MentraLive",
                    code: -1005,
                    userInfo: [NSLocalizedDescriptionKey: "glasses_volume_send_failed"]
                )
            )
        }
    }

    private func sendRawK900Command(
        _ command: [String: Any],
        wakeUp: Bool = false,
        onDequeued: (() -> Void)? = nil
    ) -> Bool {
        if isMentraLive2 {
            Bridge.log("LIVE: K900 command \(command["C"] ?? "?") isn't a Mentra Live 2 message, dropped")
            return false
        }
        do {
            var payload = command
            if wakeUp {
                payload["W"] = 1
            }
            let commandData = try JSONSerialization.data(withJSONObject: payload)
            guard
                let packet = packDataToK900(
                    commandData,
                    cmdType: K900ProtocolUtils.CMD_TYPE_STRING,
                    littleEndian: peerK900Le
                )
            else {
                Bridge.log("LIVE: Failed to pack raw K900 command")
                return false
            }
            queueSend(packet, id: "-1", trace: nil, onDequeued: onDequeued)
            return true
        } catch {
            Bridge.log("LIVE: Error building raw K900 command: \(error)")
            return false
        }
    }

    private func sendRgbLedControlAuthority(_ claimControl: Bool) {
        // Mentra Live 2's ASG client drives the LED itself.
        guard !isMentraLive2 else { return }
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: ["on": claimControl])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode RGB LED authority body")
                return
            }

            let command: [String: Any] = [
                "C": "android_control_led",
                "V": 1,
                "B": bodyString,
            ]

            if sendRawK900Command(command, wakeUp: true) {
                rgbLedAuthorityClaimed = claimControl
                Bridge.log("LIVE: RGB LED authority \(claimControl ? "claimed" : "released")")
            } else {
                Bridge.log("LIVE: Failed to send RGB LED authority command")
                if !claimControl {
                    rgbLedAuthorityClaimed = false
                }
            }
        } catch {
            Bridge.log("LIVE: Error encoding RGB LED authority payload: \(error)")
        }
    }

    private func setTouchEventReporting(_ enable: Bool) {
        if isMentraLive2 {
            setLive2Switch("touch_reports", enable)
            return
        }
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: [
                "type": 26, "switch": enable,
            ])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode touch event control payload")
                return
            }

            let command: [String: Any] = [
                "C": "cs_swit",
                "V": 1,
                "B": bodyString,
            ]

            if sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Touch event reporting \(enable ? "enabled" : "disabled")")
            } else {
                Bridge.log("LIVE: Failed to send touch event reporting command")
            }
        } catch {
            Bridge.log("LIVE: Error encoding touch event control payload: \(error)")
        }
    }

    private func setSwipeVolumeControl(_ enable: Bool) {
        guard !isMentraLive2 else { return }
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: ["switch": enable])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode swipe volume payload")
                return
            }

            let command: [String: Any] = [
                "C": "cs_fbvol",
                "V": 1,
                "B": bodyString,
            ]

            if sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Swipe volume control \(enable ? "enabled" : "disabled")")
            } else {
                Bridge.log("LIVE: Failed to send swipe volume command")
            }
        } catch {
            Bridge.log("LIVE: Error encoding swipe volume payload: \(error)")
        }
    }

    func sendRgbLedControl(
        requestId: String,
        packageName: String?,
        action: String,
        color: String?,
        onDurationMs: Int,
        offDurationMs: Int,
        count: Int
    ) {
        guard GlassesTransport.shared.reachable() else {
            Bridge.log("LIVE: Cannot handle RGB LED control - glasses not connected")
            Bridge.sendRgbLedControlResponse(
                requestId: requestId, success: false, error: "glasses_not_connected"
            )
            return
        }

        if !rgbLedAuthorityClaimed {
            sendRgbLedControlAuthority(true)
        }

        var command: [String: Any] = [
            "requestId": requestId,
        ]

        if let packageName, !packageName.isEmpty {
            command["packageName"] = packageName
        }

        switch action {
        case "on":
            let ledIndex = ledIndex(for: color)
            command["type"] = "rgb_led_control_on"
            command["led"] = ledIndex
            command["ontime"] = onDurationMs
            command["offtime"] = offDurationMs
            command["count"] = count
        case "off":
            command["type"] = "rgb_led_control_off"
        default:
            Bridge.log("LIVE: Unsupported RGB LED action: \(action)")
            Bridge.sendRgbLedControlResponse(
                requestId: requestId, success: false, error: "unsupported_action"
            )
            return
        }

        Bridge.log("LIVE: Forwarding RGB LED command to glasses: \(command)")
        sendJson(command, wakeUp: true)
    }

    private func ledIndex(for color: String?) -> Int {
        guard let color else { return 0 }
        switch color.lowercased() {
        case "red": return 0
        case "green": return 1
        case "blue": return 2
        case "orange": return 3
        case "white": return 4
        default:
            return 0
        }
    }

    private func parseTimestamp(_ value: Any?) -> Int64 {
        if let int64 = value as? Int64 {
            return int64
        }
        if let intValue = value as? Int {
            return Int64(intValue)
        }
        if let doubleValue = value as? Double {
            return Int64(doubleValue)
        }
        return Int64(Date().timeIntervalSince1970 * 1000)
    }

    private func emitSettingsAck(_ json: [String: Any]) {
        var body = json
        if let requestId = body["request_id"], body["requestId"] == nil {
            body["requestId"] = requestId
        }
        if let roiPosition = body["roi_position"], body["roiPosition"] == nil {
            body["roiPosition"] = roiPosition
        }
        if let errorCode = body["error_code"], body["errorCode"] == nil {
            body["errorCode"] = errorCode
        }
        if let errorMessage = body["error_message"], body["errorMessage"] == nil {
            body["errorMessage"] = errorMessage
        }
        if let hardwareApplied = body["hardware_applied"], body["hardwareApplied"] == nil {
            body["hardwareApplied"] = hardwareApplied
        }
        body.removeValue(forKey: "request_id")
        body.removeValue(forKey: "roi_position")
        body.removeValue(forKey: "error_code")
        body.removeValue(forKey: "error_message")
        body.removeValue(forKey: "hardware_applied")
        if body["timestamp"] == nil {
            body["timestamp"] = Int64(Date().timeIntervalSince1970 * 1000)
        }
        Bridge.sendSettingsAck(body)
    }

    private func emitVideoRecordingStatus(_ json: [String: Any]) {
        var body = json
        if let requestId = body["request_id"], body["requestId"] == nil {
            body["requestId"] = requestId
        }
        if let details = body["error_details"], body["details"] == nil {
            body["details"] = details
        }
        body.removeValue(forKey: "request_id")
        body.removeValue(forKey: "error_details")
        if body["timestamp"] == nil {
            body["timestamp"] = Int64(Date().timeIntervalSince1970 * 1000)
        }
        Bridge.sendVideoRecordingStatus(body)
    }

    /**
     * Check if a JSON string is already properly formatted for K900 protocol
     */
    private func isCWrappedJson(_ jsonStr: String) -> Bool {
        do {
            guard let data = jsonStr.data(using: .utf8) else { return false }
            let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]

            // Check for simple C-wrapping {"C": "content"} - only one field
            if let json, json.keys.contains(K900ProtocolUtils.FIELD_C), json.count == 1 {
                return true
            }

            // Check for full K900 format {"C": "command", "V": val, "B": body}
            if let json,
               json.keys.contains(K900ProtocolUtils.FIELD_C),
               json.keys.contains(K900ProtocolUtils.FIELD_V),
               json.keys.contains(K900ProtocolUtils.FIELD_B)
            {
                return true
            }

            return false
        } catch {
            return false
        }
    }

    /**
     * Extract payload from K900 protocol formatted data received from device
     * Uses little-endian byte order for length field
     */
    private func extractPayloadFromK900(_ protocolData: Data?) -> Data? {
        guard let protocolData,
              isK900ProtocolFormat(protocolData),
              protocolData.count >= 7
        else {
            return nil
        }

        let bytes = [UInt8](protocolData)

        // Extract length (little-endian for device-to-phone)
        let length = Int(bytes[3]) | (Int(bytes[4]) << 8)

        if length + 7 > protocolData.count {
            return nil // Invalid length
        }

        // Extract payload
        return protocolData.subdata(in: 5 ..< (5 + length))
    }

    private func sendUserSettings() {
        Bridge.log("Sending user settings to glasses")

        // Send button video recording settings
        sendButtonVideoRecordingSettings()

        // Send button max recording time
        let maxTime = intValue(DeviceStore.shared.get("bluetooth", "button_max_recording_time")) ?? 10
        sendButtonMaxRecordingTime(maxTime)

        // Send button photo settings
        sendButtonPhotoSettings()

        // Send camera FOV setting (K900 / Mentra Live)
        sendCameraFovSetting()

        // Send gallery mode state (camera app running status)
        sendGalleryMode()

        // Send glasses-side Voice Activity Detection setting.
        sendVoiceActivityDetectionSetting()

        // Send glasses-side loudness / Barrier gate setting.
        sendLoudnessGateSetting()

        // Send glasses-side auto power-off setting.
        sendAutoPowerOffSetting()

        // Send mic tuning. With nothing authorized this sends a reset, which is
        // what returns a freshly connected pair of glasses to stock behaviour.
        sendMicTuningSetting()
    }

    /// Mic tuning fields: the app's name, which Mentra Live's cs_mictun body uses too, and Mentra
    /// Live 2's.
    private static let micTuningFields: [(name: String, live2: String)] = [
        ("gain", "gain"), ("open", "open"), ("close", "close"), ("attack", "attack"),
        ("hang", "hangover_frames"), ("sp_open", "speaker_open_threshold"),
        ("sp_close", "speaker_close_threshold"), ("sp_hold", "speaker_holdoff_frames"),
    ]

    /// Push the effective mic tuning to the glasses.
    ///
    /// The store holds only what the engine has authorized for this process; a
    /// missing value means "no tuning", which is sent as an explicit reset
    /// rather than silently skipped. That is what keeps a persisted super-mode
    /// value from surviving into a session where super mode is off.
    func sendMicTuningSetting() {
        guard connectedPeripheral != nil, txCharacteristic != nil else {
            Bridge.log("LIVE: Cannot send mic tuning - BLE write path not ready")
            return
        }
        if !peerMicTuning {
            Bridge.log("LIVE: mic_tuning cap not advertised; sending cs_mictun anyway")
        }

        var body: [String: Any] = [:]
        if let fields = DeviceStore.shared.get("bluetooth", "mic_tuning") as? [String: Any] {
            for field in Self.micTuningFields {
                if let number = fields[field.name] as? NSNumber {
                    body[isMentraLive2 ? field.live2 : field.name] = number.intValue
                }
            }
        }
        if body.isEmpty {
            body["reset"] = 1
        }

        // Key order is fixed so equal bodies serialize identically.
        let serialized = body.keys.sorted().map { "\($0)=\(body[$0]!)" }.joined(separator: ",")
        if serialized == lastSentMicTuningBody {
            Bridge.log("LIVE: 🎚️ Mic tuning unchanged this link, not resending: \(serialized)")
            return
        }

        Bridge.log("LIVE: 🎚️ Sending mic tuning to glasses: \(body)")
        sendMicTuningCommand("cs_mictun", .setMicTuning, body: body)
        lastSentMicTuningBody = serialized
    }

    /// Ask the glasses what tuning they are actually running (sr_micst).
    func requestMicTuningState() {
        guard connectedPeripheral != nil, txCharacteristic != nil else {
            Bridge.log("LIVE: Cannot send cs_micst - BLE write path not ready")
            return
        }
        if !peerMicTuning {
            Bridge.log("LIVE: mic_tuning cap not advertised; sending cs_micst anyway")
        }
        sendMicTuningCommand("cs_micst", .micTuning, body: [:])
    }

    /// Enable or disable the sr_micrms readout.
    func setMicRmsTelemetry(_ enabled: Bool) {
        // Every Mentra Live 2 BES has it.
        guard connectedPeripheral != nil, txCharacteristic != nil, peerMicTuning || isMentraLive2 else { return }
        sendMicTuningCommand("cs_micrms", .micLevel, body: ["on": enabled ? 1 : 0])
    }

    /// Read the current wear state (sr_wrst). Always available.
    @objc func queryWearState() {
        sendWearCommandIfReady("cs_wrst", .worn, body: [:])
    }

    /// Turn wear reporting on or off for this session.
    ///
    /// Deliberately not the NV-backed cs_swit type 1: the glasses must forget
    /// this on disconnect, and any later switch write would re-persist a wear
    /// bit that had been enabled once.
    @objc func setWearReporting(_ enabled: Bool) {
        sendWearCommandIfReady("cs_weartun", .setWearTuning, body: ["enabled": enabled ? 1 : 0])
    }

    /// Move the debounce vote. Negative means "leave this one alone".
    @objc func setWearTuning(intervalMs: Int, count: Int, majority: Int) {
        var body: [String: Any] = [:]
        if intervalMs >= 0 { body[isMentraLive2 ? "interval_ms" : "interval"] = intervalMs }
        if count >= 0 { body["count"] = count }
        if majority >= 0 { body["majority"] = majority }
        guard !body.isEmpty else { return }
        sendWearCommandIfReady("cs_weartun", .setWearTuning, body: body)
    }

    /// Ask what the poll loop is actually running (sr_weartun).
    @objc func requestWearTuning() {
        sendWearCommandIfReady("cs_wearst", .wearTuning, body: [:])
    }

    /// Restore firmware defaults and disable reporting. Distinct from sending
    /// the default vote values, which would leave reporting on.
    @objc func resetWearTuning() {
        sendWearCommandIfReady("cs_weartun", .setWearTuning, body: ["reset": 1])
    }

    private func sendWearCommandIfReady(_ name: String, _ type: MessageType, body: [String: Any]) {
        guard connectedPeripheral != nil, txCharacteristic != nil else {
            Bridge.log("LIVE: Cannot send \(name) - BLE write path not ready")
            return
        }
        if !peerWearTuning && name != "cs_wrst" {
            Bridge.log("LIVE: wear_tuning cap not advertised; sending \(name) anyway")
        }
        sendMicTuningCommand(name, type, body: body)
    }

    /// `name` with `body` on Mentra Live, request `type` on Mentra Live 2.
    private func sendMicTuningCommand(_ name: String, _ type: MessageType, body: [String: Any]) {
        if isMentraLive2 {
            requestLive2Bes(type, body)
            return
        }
        do {
            let bodyData = try JSONSerialization.data(withJSONObject: body)
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode \(name) payload")
                return
            }
            let command: [String: Any] = ["C": name, "V": 1, "B": bodyString]
            if !sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Failed to send \(name)")
            }
        } catch {
            Bridge.log("LIVE: Error encoding \(name) payload: \(error)")
        }
    }

    /// Post-clamp tuning the glasses report as in force. Forwarded verbatim so
    /// the screen can show the applied value next to the requested one.
    private func handleMicTuningState(_ body: [String: Any], live2: Bool) {
        var state: [String: Any] = [:]
        for field in Self.micTuningFields {
            if let number = body[live2 ? field.live2 : field.name] as? NSNumber {
                state[field.name] = number.intValue
            }
        }
        let generation = (body[live2 ? "generation" : "gen"] as? NSNumber)?.intValue ?? 0
        state["generation"] = generation
        state["overridden"] = ((body[live2 ? "overridden" : "ovr"] as? NSNumber)?.intValue ?? 0) != 0
        micTuningGeneration = generation
        Bridge.sendMicTuningState(state)
    }

    /// What the wear poll loop is actually running. A rejected patch comes back
    /// with the unchanged values and a non-zero result code, so the screen can
    /// show that the request did not take.
    private func handleWearTuningState(_ body: [String: Any], intervalMs: Int?, generation: Int?, status: Int?) {
        let state: [String: Any] = [
            "enabled": (k900JsonInt(body, "enabled") ?? 0) != 0,
            "interval": intervalMs ?? 0,
            "count": k900JsonInt(body, "count") ?? 0,
            "majority": k900JsonInt(body, "majority") ?? 0,
            "generation": generation ?? 0,
            "accepted": (status ?? 0) == 0,
        ]
        Bridge.sendWearTuningState(state)
    }

    func sendVoiceActivityDetectionSetting() {
        let enabled = DeviceStore.shared.get("bluetooth", "voice_activity_detection_enabled") as? Bool
            ?? BluetoothSdkDefaults.voiceActivityDetectionEnabled
        Bridge.log("LIVE: 🎤 Sending Voice Activity Detection setting to glasses: \(enabled)")

        guard connectedPeripheral != nil, txCharacteristic != nil else {
            Bridge.log("Cannot send Voice Activity Detection setting - BLE write path not ready")
            return
        }
        if isMentraLive2 {
            setLive2Switch("voice_activity", enabled)
            Bridge.sendVoiceActivityDetectionStatus(enabled)
            return
        }

        do {
            let bodyData = try JSONSerialization.data(withJSONObject: [
                "type": Self.voiceActivityDetectionSwitchType,
                "switch": enabled ? 1 : 0,
            ])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode Voice Activity Detection payload")
                return
            }
            let command: [String: Any] = [
                "C": "cs_swit",
                "V": 1,
                "B": bodyString,
            ]
            if sendRawK900Command(command, wakeUp: true) {
                Bridge.sendVoiceActivityDetectionStatus(enabled)
            } else {
                Bridge.log("LIVE: Failed to send Voice Activity Detection setting command")
            }
        } catch {
            Bridge.log("LIVE: Error encoding Voice Activity Detection payload: \(error)")
        }
    }

    func sendLoudnessGateSetting() {
        let enabled = DeviceStore.shared.get("bluetooth", "loudness_gate_enabled") as? Bool
            ?? BluetoothSdkDefaults.loudnessGateEnabled
        Bridge.log("LIVE: 🎚️ Sending loudness/Barrier gate setting to glasses: \(enabled)")

        guard connectedPeripheral != nil, txCharacteristic != nil else {
            Bridge.log("Cannot send loudness gate setting - BLE write path not ready")
            return
        }
        if isMentraLive2 {
            setLive2Switch("loudness_gate", enabled)
            return
        }

        do {
            let bodyData = try JSONSerialization.data(withJSONObject: [
                "type": Self.loudnessGateSwitchType,
                "switch": enabled ? 1 : 0,
            ])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode loudness gate payload")
                return
            }
            let command: [String: Any] = [
                "C": "cs_swit",
                "V": 1,
                "B": bodyString,
            ]
            if !sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Failed to send loudness gate setting command")
            }
        } catch {
            Bridge.log("LIVE: Error encoding loudness gate payload: \(error)")
        }
    }

    func sendAutoPowerOffSetting() {
        let enabled = DeviceStore.shared.get("bluetooth", "auto_power_off_enabled") as? Bool
            ?? BluetoothSdkDefaults.autoPowerOffEnabled
        Bridge.log(
            "LIVE: 🔋 Sending auto power-off setting to glasses: enabled=\(enabled)"
                + " (cs_swit type=\(Self.autoPowerOffSwitchType))"
        )

        guard connectedPeripheral != nil, txCharacteristic != nil else {
            Bridge.log("LIVE: Cannot send auto power-off setting - BLE write path not ready")
            return
        }
        if isMentraLive2 {
            setLive2Switch("auto_power_off", enabled)
            return
        }

        do {
            let bodyData = try JSONSerialization.data(withJSONObject: [
                "type": Self.autoPowerOffSwitchType,
                "switch": enabled ? 1 : 0,
            ])
            guard let bodyString = String(data: bodyData, encoding: .utf8) else {
                Bridge.log("LIVE: Failed to encode auto power-off payload")
                return
            }
            let command: [String: Any] = [
                "C": "cs_swit",
                "V": 1,
                "B": bodyString,
            ]
            if !sendRawK900Command(command, wakeUp: true) {
                Bridge.log("LIVE: Failed to send auto power-off setting command")
            } else {
                Bridge.log(
                    "LIVE: 🔋 Queued auto power-off cs_swit type=\(Self.autoPowerOffSwitchType)"
                        + " switch=\(enabled ? 1 : 0)"
                )
            }
        } catch {
            Bridge.log("LIVE: Error encoding auto power-off payload: \(error)")
        }
    }

    func sendButtonVideoRecordingSettings() {
        let settings =
            DeviceStore.shared.get("bluetooth", "button_video_settings") as? [String: Any] ?? [
                "width": 1280,
                "height": 720,
                "fps": 30,
            ]
        let width = settings["width"] as? Int ?? 1280
        let height = settings["height"] as? Int ?? 720
        let fps = settings["fps"] as? Int ?? 30

        // Use defaults if not set
        let finalWidth = width > 0 ? width : 1280
        let finalHeight = height > 0 ? height : 720
        let finalFps = fps > 0 ? fps : 30

        sendButtonVideoRecordingSettings(requestId: nil, width: finalWidth, height: finalHeight, fps: finalFps)
    }

    func sendButtonVideoRecordingSettings(requestId: String?, width: Int, height: Int, fps: Int) {
        Bridge.log("Sending button video recording settings: \(width)x\(height)@\(fps)fps")

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot send button video recording settings - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "button_video_recording_setting",
            "params": [
                "width": width,
                "height": height,
                "fps": fps,
            ],
        ]
        if let requestId, !requestId.isEmpty {
            json["request_id"] = requestId
        }
        sendJson(json, wakeUp: true)
    }

    func sendButtonMaxRecordingTime() {
        let maxTime = intValue(DeviceStore.shared.get("bluetooth", "button_max_recording_time")) ?? 10
        sendButtonMaxRecordingTime(requestId: nil, minutes: maxTime)
    }

    func sendButtonMaxRecordingTime(requestId: String?, minutes maxTime: Int) {
        Bridge.log("Sending button max recording time: \(maxTime) minutes")

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot send button max recording time - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "button_max_recording_time",
            "minutes": maxTime,
        ]
        if let requestId, !requestId.isEmpty {
            json["request_id"] = requestId
        }
        sendJson(json, wakeUp: true)
    }

    func sendButtonPhotoSettings() {
        let legacyZslMfnr = DeviceStore.shared.get("bluetooth", "button_photo_zsl_mfnr") as? Bool
        let size = (DeviceStore.shared.get("bluetooth", "button_photo_size") as? String).flatMap { rawSize in
            rawSize.isEmpty ? nil : PhotoSize(normalizedRawValue: rawSize)
        }
        let mfnr = DeviceStore.shared.get("bluetooth", "button_photo_mfnr") as? Bool ?? legacyZslMfnr
        let zsl = DeviceStore.shared.get("bluetooth", "button_photo_zsl") as? Bool ?? legacyZslMfnr
        let noiseReduction = DeviceStore.shared.get("bluetooth", "button_photo_noise_reduction") as? Bool
        let edgeEnhancement = DeviceStore.shared.get("bluetooth", "button_photo_edge_enhancement") as? Bool
        let ispDigitalGain = intValue(DeviceStore.shared.get("bluetooth", "button_photo_isp_digital_gain"))
        let ispAnalogGain = DeviceStore.shared.get("bluetooth", "button_photo_isp_analog_gain") as? String
        let aeExposureDivisor = intValue(DeviceStore.shared.get("bluetooth", "button_photo_ae_exposure_divisor"))
        let isoCap = intValue(DeviceStore.shared.get("bluetooth", "button_photo_iso_cap"))
        let compressStr = DeviceStore.shared.get("bluetooth", "button_photo_compress") as? String
        if let compressStr, PhotoCompression(rawValue: compressStr) == nil {
            Bridge.log("LIVE: Invalid stored photo compression: \(compressStr)")
            return
        }
        let sound = DeviceStore.shared.get("bluetooth", "button_photo_sound") as? Bool

        let settings = PhotoCaptureDefaults(
            size: size,
            mfnr: mfnr,
            zsl: zsl,
            noiseReduction: noiseReduction,
            edgeEnhancement: edgeEnhancement,
            ispDigitalGain: ispDigitalGain,
            ispAnalogGain: ispAnalogGain,
            aeExposureDivisor: aeExposureDivisor,
            isoCap: isoCap,
            compress: compressStr.flatMap(PhotoCompression.init(rawValue:)),
            sound: sound,
            resetCaptureTuning: false
        )

        sendButtonPhotoSettings(requestId: nil, settings: settings)
    }

    func sendButtonPhotoSettings(requestId: String?, size: String) {
        sendButtonPhotoSettings(requestId: requestId, settings: PhotoCaptureDefaults(size: PhotoSize(normalizedRawValue: size)))
    }

    func sendButtonPhotoSettings(requestId: String?, settings: PhotoCaptureDefaults) {
        var details = settings.size.map { "size=\($0.rawValue)" } ?? "size=unchanged"
        if let mfnr = settings.mfnr {
            details += ", mfnr=\(mfnr)"
        }
        if let zsl = settings.zsl {
            details += ", zsl=\(zsl)"
        }
        if let noiseReduction = settings.noiseReduction {
            details += ", noiseReduction=\(noiseReduction)"
        }
        if let edgeEnhancement = settings.edgeEnhancement {
            details += ", edgeEnhancement=\(edgeEnhancement)"
        }
        if let ispDigitalGain = settings.ispDigitalGain {
            details += ", ispDigitalGain=\(ispDigitalGain)"
        }
        if let ispAnalogGain = settings.ispAnalogGain {
            details += ", ispAnalogGain=\(ispAnalogGain)"
        }
        if let aeExposureDivisor = settings.aeExposureDivisor {
            details += ", aeExposureDivisor=\(aeExposureDivisor)"
        }
        if let isoCap = settings.isoCap {
            details += ", isoCap=\(isoCap)"
        }
        if let compress = settings.compress {
            details += ", compress=\(compress)"
        }
        if let sound = settings.sound {
            details += ", sound=\(sound)"
        }
        Bridge.log("Sending button photo setting: \(details)")

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot send button photo settings - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "button_photo_setting",
        ]
        if let size = settings.size {
            json["size"] = size.rawValue
        }
        if let requestId, !requestId.isEmpty {
            json["request_id"] = requestId
        }
        if let mfnr = settings.mfnr {
            json["mfnr"] = mfnr
        }
        if let zsl = settings.zsl {
            json["zsl"] = zsl
        }
        if let noiseReduction = settings.noiseReduction {
            json["noiseReduction"] = noiseReduction
        }
        if let edgeEnhancement = settings.edgeEnhancement {
            json["edgeEnhancement"] = edgeEnhancement
        }
        if let ispDigitalGain = settings.ispDigitalGain {
            json["ispDigitalGain"] = ispDigitalGain
        }
        if let ispAnalogGain = settings.ispAnalogGain, !ispAnalogGain.isEmpty {
            json["ispAnalogGain"] = ispAnalogGain
        }
        if let aeExposureDivisor = settings.aeExposureDivisor, aeExposureDivisor > 1 {
            json["aeExposureDivisor"] = aeExposureDivisor
        }
        if let isoCap = settings.isoCap, isoCap > 0 {
            json["isoCap"] = isoCap
        }
        if let compress = settings.compress {
            json["compress"] = compress.rawValue
        }
        if let sound = settings.sound {
            json["sound"] = sound
        }
        if settings.resetCaptureTuning == true {
            json["resetCaptureTuning"] = true
        }
        sendJson(json, wakeUp: true)
    }

    func sendCameraFovSetting() {
        let settings = DeviceStore.shared.get("bluetooth", "camera_fov") as? [String: Any] ?? ["fov": 118, "roi_position": 0]
        let fov = settings["fov"] as? Int ?? CameraFov.defaultFov
        let roiPosition = settings["roi_position"] as? Int ?? 0
        sendCameraFovSetting(requestId: nil, fov: fov, roiPosition: roiPosition)
    }

    func sendCameraFovSetting(requestId: String?, fov: Int, roiPosition: Int) {
        Bridge.log("Sending camera FOV setting: fov=\(fov), roiPosition=\(roiPosition)")

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot send camera FOV setting - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "camera_fov_setting",
            "params": [
                "fov": fov,
                "roi_position": roiPosition,
            ],
        ]
        if let requestId, !requestId.isEmpty {
            json["request_id"] = requestId
        }
        sendJson(json, wakeUp: true)
    }

    func sendCameraFovOverride(
        requestId: String,
        leaseId: String,
        fov: Int,
        roiPosition: Int,
        ttlMs: Int
    ) {
        sendJson(
            [
                "type": "camera_fov_override",
                "request_id": requestId,
                "params": [
                    "lease_id": leaseId,
                    "fov": fov,
                    "roi_position": roiPosition,
                    "ttl_ms": ttlMs,
                ],
            ],
            wakeUp: true
        )
    }

    func releaseCameraFovOverride(requestId: String, leaseId: String) {
        sendJson(
            [
                "type": "camera_fov_override_release",
                "request_id": requestId,
                "params": ["lease_id": leaseId],
            ],
            wakeUp: true
        )
    }

    func sendCameraTuningConfig(requestId: String?, anrOn: Bool, gainOn: Bool) {
        Bridge.log("Sending camera tuning config: anr=\(anrOn), gain=\(gainOn)")

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot send camera tuning config - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "camera_tuning_config",
            "anr": anrOn,
            "gain": gainOn,
        ]
        if let requestId, !requestId.isEmpty {
            json["request_id"] = requestId
        }
        sendJson(json, wakeUp: true)
    }

    func startVideoRecording(requestId: String, save: Bool, sound: Bool) {
        startVideoRecording(
            requestId: requestId, save: save, sound: sound, width: 0, height: 0, fps: 0,
            maxRecordingTimeMinutes: 0
        )
    }

    // MARK: - SGCManager Protocol Compliance

    func sendButtonMaxRecordingTime(_ minutes: Int) {
        sendButtonMaxRecordingTime(requestId: nil, minutes: minutes)
    }

    func startVideoRecording(
        requestId: String, save: Bool, sound: Bool, width: Int, height: Int, fps: Int,
        maxRecordingTimeMinutes: Int
    ) {
        Bridge.log(
            "Starting video recording on glasses: requestId=\(requestId), save=\(save), sound=\(sound), resolution=\(width)x\(height)@\(fps)fps, maxRecordingTimeMinutes=\(maxRecordingTimeMinutes)"
        )

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot start video recording - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "start_video_recording",
            "requestId": requestId,
            "save": save,
            "sound": sound,
        ]
        // Auto-stop timer; only sent when set (> 0). 0 = record until stopped.
        if maxRecordingTimeMinutes > 0 {
            json["maxRecordingTimeMinutes"] = maxRecordingTimeMinutes
        }

        // Add video settings when any field is overridden. Each field is sent
        // only when > 0; the glasses merge the missing fields onto their saved
        // button-video defaults, so a partial override (e.g. fps-only) still
        // takes effect instead of being dropped here.
        if width > 0 || height > 0 || fps > 0 {
            var settings: [String: Any] = [:]
            if width > 0 { settings["width"] = width }
            if height > 0 { settings["height"] = height }
            if fps > 0 { settings["fps"] = fps }
            json["settings"] = settings
        }
        sendJson(json, wakeUp: true)
    }

    func stopVideoRecording(requestId: String) {
        stopVideoRecording(requestId: requestId, webhookUrl: nil, authToken: nil)
    }

    func queryVideoRecordingStatus(requestId: String) {
        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot query video recording status - not connected")
            return
        }
        sendJson([
            "type": "get_video_recording_status",
            "requestId": requestId,
        ], wakeUp: true)
    }

    func stopVideoRecording(requestId: String, webhookUrl: String?, authToken: String?) {
        Bridge.log(
            "Stopping video recording on glasses: requestId=\(requestId), webhook=\((webhookUrl?.isEmpty ?? true) ? "none" : "set")"
        )

        guard GlassesTransport.shared.reachable() else {
            Bridge.log("Cannot stop video recording - not connected")
            return
        }

        var json: [String: Any] = [
            "type": "stop_video_recording",
            "requestId": requestId,
        ]
        // Webhook upload target, supplied at stop so the token is fresh.
        // Only sent when present; empty webhook = keep video on device.
        if let webhookUrl, !webhookUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            json["webhookUrl"] = webhookUrl
        }
        if let authToken, !authToken.isEmpty {
            json["authToken"] = authToken
        }
        sendJson(json, wakeUp: true)
    }
}

// MARK: - PhoneAudioMonitorListener

extension MentraLive: PhoneAudioMonitorListener {
    /// Handle phone audio playback state changes
    /// Called by PhoneAudioMonitor when phone starts/stops playing audio
    ///
    /// State machine logic:
    /// - When phone starts playing audio: suspend LC3 mic if it was running
    /// - When phone stops playing audio: resume LC3 mic if it was suspended
    func onPhoneAudioStateChanged(isPlaying: Bool) {
        Bridge.log("LIVE: 🎵 Phone audio state changed: \(isPlaying ? "PLAYING" : "STOPPED")")

        if isPlaying {
            // Phone started playing audio - suspend mic if it was running
            if micIntentEnabled && !micSuspendedForAudio {
                Bridge.log("LIVE: 🎤 Phone audio started - suspending LC3 mic to avoid MCU overload")
                stopMicBeat()
                micSuspendedForAudio = true
            }
        } else {
            // Phone stopped playing audio - resume mic if it was suspended
            if micIntentEnabled && micSuspendedForAudio {
                Bridge.log("LIVE: 🎤 Phone audio stopped - resuming LC3 mic")
                micSuspendedForAudio = false
                startMicBeat()
            }
        }
    }
}

/// The BES update channel's way to the link's peripheral: on the main actor, as every other use of it.
private final class MentraLiveBesUpdateGatt: BesUpdateGatt, @unchecked Sendable {
    private weak var live: MentraLive?
    private let peripheral: CBPeripheral
    private let characteristic: CBCharacteristic

    init(live: MentraLive, peripheral: CBPeripheral, characteristic: CBCharacteristic) {
        self.live = live
        self.peripheral = peripheral
        self.characteristic = characteristic
    }

    func queueWrite(_ frame: Data) {
        DispatchQueue.main.async { [peripheral, characteristic] in
            peripheral.writeValue(frame, for: characteristic, type: .withResponse)
        }
    }

    func queueSubscription(_ enable: Bool) {
        DispatchQueue.main.async { [peripheral, characteristic] in
            peripheral.setNotifyValue(enable, for: characteristic)
        }
    }

    func release(_ channel: MentraLiveBesUpdateChannel) {
        DispatchQueue.main.async { [weak live] in
            MainActor.assumeIsolated { live?.releaseBesUpdateChannel(channel) }
        }
    }
}
