import Foundation

/// A file on a link, the same on every link and in both directions: a header record, then data
/// records until `size` bytes went. The header is the JSON `{id, name, size, sha256 (hex)}`. A
/// record is `[type u8][payload length u32 LE][payload]`, so a file that stopped midway never
/// swallows the next one's header. The Swift twin of the shared Kotlin core's `FileRecords.kt`.
enum FileRecords {
    static let header: UInt8 = 1
    static let data: UInt8 = 2
    /// The bytes a record adds to its payload.
    static let overhead = 5
    static let maxPayload = 64 * 1024

    static func header(id: String, name: String, size: Int64, sha256: String) -> Data {
        let fields: [String: Any] = ["id": id, "name": name, "size": size, "sha256": sha256]
        let json = (try? JSONSerialization.data(withJSONObject: fields, options: .sortedKeys)) ?? Data()
        return record(header, json)
    }

    static func record(_ type: UInt8, _ payload: Data) -> Data {
        var record = Data([type])
        withUnsafeBytes(of: UInt32(payload.count).littleEndian) { record.append(contentsOf: $0) }
        record.append(payload)
        return record
    }

    /// Reads one link's records, wherever the link split them. Not thread safe.
    final class Reader {
        enum Record {
            case header([String: Any])
            case data(ArraySlice<UInt8>)
            /// Bytes that aren't a record: the rest of that delivery is dropped.
            case unreadable(String)
        }

        private var held: [UInt8] = []

        func add(_ bytes: [UInt8]) -> [Record] {
            let all = held.isEmpty ? bytes : held + bytes
            held = []
            var records: [Record] = []
            var at = 0
            while all.count - at >= overhead {
                let type = all[at]
                let length = (0 ..< 4).reduce(0) { $0 | Int(all[at + 1 + $1]) << (8 * $1) }
                guard type == header || type == data, length <= maxPayload else {
                    return records + [.unreadable("a record of type \(type) and \(length) bytes")]
                }
                let payload = at + overhead
                if all.count - payload < length { break }
                let content = all[payload ..< payload + length]
                if type == data {
                    records.append(.data(content))
                } else if let fields = (try? JSONSerialization.jsonObject(with: Data(content))) as? [String: Any] {
                    records.append(.header(fields))
                } else {
                    return records + [.unreadable("a header that isn't JSON")]
                }
                at = payload + length
            }
            held = Array(all[at...])
            return records
        }
    }
}
