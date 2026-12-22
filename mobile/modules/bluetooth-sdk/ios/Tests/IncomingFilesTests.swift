@testable import MentraBluetoothSDK
import XCTest

final class IncomingFilesTests: XCTestCase {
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
    private var answers: [String?] = []
    private lazy var receiver: IncomingFiles = {
        let receiver = IncomingFiles(clock: clock) { [unowned self] _, _, code in answers.append(code) }
        receiver.onFile = { [unowned self] name, file, _ in
            files.append((name, (try? Data(contentsOf: file)) ?? Data()))
            return true
        }
        return receiver
    }()

    private func records(_ data: Data, name: String = "photo/r1") -> [[UInt8]] {
        var records = [FileRecords.header(id: "f1", name: name, size: Int64(data.count), sha256: IncomingFiles.sha256Hex(data))]
        for at in stride(from: 0, to: data.count, by: 100) {
            records.append(FileRecords.record(FileRecords.data, data.subdata(in: at ..< min(at + 100, data.count))))
        }
        return records.map { [UInt8]($0) }
    }

    func testTheSharedStreamReadsHoweverItIsSplit() throws {
        let cases = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../test-cases/glasses-messages.json")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: cases)) as? [String: Any])
        let file = try XCTUnwrap(json["fileRecords"] as? [String: String])
        let hex = Array(try XCTUnwrap(file["stream"]))
        for at in stride(from: 0, to: hex.count, by: 2) {
            receiver.add("wifi", [try XCTUnwrap(UInt8(String(hex[at ... at + 1]), radix: 16))])
        }
        XCTAssertEqual(answers, [nil])
        XCTAssertEqual(files.first?.0, file["name"])
        XCTAssertEqual(files.first?.1, file["content"].map { Data($0.utf8) })
    }

    func testALostRecordFailsItsFileAndTheNextOneArrives() {
        var broken = records(Data(repeating: 1, count: 300))
        broken.remove(at: 2)
        broken.forEach { receiver.add("bluetooth", $0) }
        records(Data([7])).forEach { receiver.add("bluetooth", $0) }
        XCTAssertEqual(answers, [IncomingFiles.fileSize, nil])
        XCTAssertEqual(files.map(\.1), [Data([7])])
    }

    func testAWrongByteFailsItsSha256() {
        var wrong = records(Data(count: 10))
        wrong[1][9] = 1
        wrong.forEach { receiver.add("wifi", $0) }
        XCTAssertEqual(answers, [IncomingFiles.fileSha256])
    }

    func testAFileOnAnotherLinkMeanwhileIsBusy() {
        let first = records(Data(count: 10))
        receiver.add("bluetooth", first[0])
        first.forEach { receiver.add("wifi", $0) }
        receiver.add("bluetooth", first[1])
        XCTAssertEqual(answers, [IncomingFiles.busy, nil])
    }

    func testAFileThatStallsOrWhoseLinkClosesTimesOut() {
        let header = records(Data(count: 10))[0]
        receiver.add("bluetooth", header)
        clock.advance(IncomingFiles.stallMs)
        receiver.add("wifi", header)
        receiver.linkClosed("wifi")
        XCTAssertEqual(answers, [IncomingFiles.fileTimeout, IncomingFiles.fileTimeout])
    }

    func testSlowRecordingReportsProgressBetweenPercentages() {
        var progress: [Int64] = []
        receiver.onProgress = { _, received, _ in progress.append(received) }
        let parts = records(Data(count: 100000), name: "recording/r")
        receiver.add("bluetooth", parts[0])
        for part in parts[1 ... 8] {
            clock.advance(5000)
            receiver.add("bluetooth", part)
        }
        XCTAssertEqual(progress, [200, 400, 600, 800])
        receiver.linkClosed("bluetooth")
    }

    func testGalleryMediaGoToTheAppAsAFileAndTheRestToTheDevice() throws {
        let transport = GlassesTransport(clock: clock)
        var app: [GlassesTransport.AppFile] = []
        var device: [String] = []
        transport.appFiles = { app.append($0) }
        transport.deviceFiles = { name, _ in device.append(name) }
        let video = Data((0 ..< 200).map { UInt8($0) })
        for name in ["gallery/VID_1/base.mp4", "recording/r1"] {
            app.removeAll()
            records(video, name: name).forEach { transport.incomingFiles.add("wifi", $0) }
            let whole = try XCTUnwrap(app.last)
            XCTAssertEqual(whole.name, name)
            let file = URL(fileURLWithPath: try XCTUnwrap(whole.path))
            XCTAssertEqual(try Data(contentsOf: file), video)
            try FileManager.default.removeItem(at: file)
            XCTAssertEqual(whole.sha256, IncomingFiles.sha256Hex(video))
            XCTAssertEqual(app.dropLast().map(\.received), [100, 200])
        }
        records(video).forEach { transport.incomingFiles.add("wifi", $0) }
        XCTAssertEqual(device, ["photo/r1"])
    }
}
