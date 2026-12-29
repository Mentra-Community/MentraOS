@testable import MentraBluetoothSDK
import XCTest

/// Mentra Live's glasses transport: its Bluetooth files into the one receiver.
@MainActor
final class MentraLiveTransportTests: XCTestCase {
    /// One K900 file packet: ## type packSize packIndex fileSize name(16) flags data verify $$.
    private func packet(_ data: Data, index: Int, fileSize: Int, name: String) -> Data {
        var bytes: [UInt8] = [0x23, 0x23, K900Codec.CMD_TYPE_PHOTO]
        bytes += [UInt8(data.count >> 8), UInt8(data.count & 0xFF), UInt8(index >> 8), UInt8(index & 0xFF)]
        bytes += [24, 16, 8, 0].map { UInt8((fileSize >> $0) & 0xFF) }
        bytes += Array(name.utf8) + [UInt8](repeating: 0, count: 16 - name.utf8.count)
        bytes += [0, 0] + [UInt8](data)
        bytes += [UInt8(data.reduce(0) { $0 + Int($1) } & 0xFF), 0x24, 0x24]
        return Data(bytes)
    }

    /// The K900 packets of a file `id`, whose content is the file's records.
    private func packets(_ id: String, _ data: Data) -> [Data] {
        let header = FileRecords.header(id: id, name: "photo/r1", size: Int64(data.count), sha256: IncomingFiles.sha256Hex(data))
        let stream = header + FileRecords.record(FileRecords.data, data)
        return stride(from: 0, to: stream.count, by: 800).enumerated().map { index, at in
            packet(stream.subdata(in: at ..< min(stream.count, at + 800)), index: index, fileSize: stream.count, name: id)
        }
    }

    func testAFilesK900PacketsArriveThroughTheTransportsReceiverAfterOneCutOff() async throws {
        let live = MentraLive()
        let data = Data((0 ..< 2000).map { UInt8($0 & 0xFF) })
        let received = expectation(description: "file")
        GlassesTransport.shared.incomingFiles.onFile = { name, file, _ in
            XCTAssertEqual(name, "photo/r1")
            XCTAssertEqual(try? Data(contentsOf: file), data)
            received.fulfill()
            return true
        }
        let whole = packets("f2", data)
        // The second packet comes twice: the repeat is dropped.
        for packet in packets("f1", data).prefix(2) + whole.prefix(2) + whole.dropFirst() {
            live.processReceivedData(packet)
        }
        await fulfillment(of: [received], timeout: 2)
    }
}
