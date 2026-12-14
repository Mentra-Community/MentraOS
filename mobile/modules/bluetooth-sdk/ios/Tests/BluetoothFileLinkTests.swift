@testable import MentraBluetoothSDK
import XCTest

final class BluetoothFileLinkTests: XCTestCase {
    private final class ManualClock: MessageClock {
        var time: Int64 = 0
        private var work: [(id: Int, at: Int64, run: () -> Void)] = []
        private var nextId = 0

        func now() -> Int64 {
            time
        }

        func schedule(_ delayMs: Int64, _ work: @escaping () -> Void) -> () -> Void {
            nextId += 1
            let id = nextId
            self.work.append((id, time + delayMs, work))
            return { [weak self] in self?.work.removeAll { $0.id == id } }
        }

        func advance(_ ms: Int64) {
            time += ms
            let due = work.filter { $0.at <= time }
            work.removeAll { $0.at <= time }
            due.forEach { $0.run() }
        }
    }

    private let clock = ManualClock()
    private var files: [(String, Data)] = []
    private lazy var receiver = BluetoothFileLink.Receiver(clock: clock) { [unowned self] _, name, data in
        files.append((name, data))
    }

    private final class Answers {
        var codes: [String?] = []
    }

    private func announce(_ data: [UInt8], size: Int? = nil, sha: String? = nil) -> Answers {
        let answers = Answers()
        let body: [String: Any] = [
            "id": 1, "name": "photo.avif", "size": size ?? data.count,
            "sha256": sha ?? BluetoothFileLink.sha256Hex(Data(data)),
        ]
        receiver.begin(from: "asg", body: body) { answers.codes.append($0) }
        return answers
    }

    func testBytesSplitAcrossSdusReassemble() {
        let data = (0 ..< 1000).map { UInt8($0 & 0xFF) }
        let answers = announce(data)
        receiver.add(Array(data[0 ..< 1]))
        receiver.add(Array(data[1 ..< 512]))
        receiver.add(Array(data[512 ..< 1000]))
        XCTAssertEqual(answers.codes, [nil])
        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(files.first?.0, "photo.avif")
        XCTAssertEqual(files.first?.1, Data(data))
    }

    func testMoreBytesThanTheSizeAnswersFileSize() {
        let data = [UInt8](repeating: 7, count: 10)
        let answers = announce(data, size: 8)
        receiver.add(data)
        XCTAssertEqual(answers.codes, [BluetoothFileLink.fileSize])
        XCTAssertTrue(files.isEmpty)
    }

    func testWrongShaAnswersFileSha256() {
        let data = [UInt8](repeating: 7, count: 10)
        let answers = announce(data, sha: BluetoothFileLink.sha256Hex(Data(count: 10)))
        receiver.add(data)
        XCTAssertEqual(answers.codes, [BluetoothFileLink.fileSha256])
        XCTAssertTrue(files.isEmpty)
    }

    func testSecondRequestWhileBusyAnswersBusy() {
        let data = [UInt8](repeating: 1, count: 10)
        let first = announce(data)
        let second = announce(data)
        XCTAssertEqual(second.codes, [BluetoothFileLink.busy])
        receiver.add(data)
        XCTAssertEqual(first.codes, [nil])
    }

    func testBytesStoppingForTenSecondsAnswersFileTimeout() {
        let data = [UInt8](repeating: 1, count: 10)
        let answers = announce(data)
        receiver.add(Array(data[0 ..< 4]))
        clock.advance(BluetoothFileLink.stallMs - 1)
        XCTAssertTrue(answers.codes.isEmpty)
        clock.advance(1)
        XCTAssertEqual(answers.codes, [BluetoothFileLink.fileTimeout])
        XCTAssertTrue(announce(data).codes.isEmpty)
    }
}
