import Foundation
import ImageIO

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
