@testable import MentraBluetoothSDK
import XCTest

final class GlassesGalleryTests: XCTestCase {
    private final class StillClock: MessageClock {
        func now() -> Int64 { 0 }
        func schedule(_: Int64, _: @escaping () -> Void) -> () -> Void { {} }
    }

    private let transport = GlassesTransport(clock: StillClock())

    private func received(_ name: String, _ content: String) throws -> GlassesTransport.AppFile {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("gallery-\(UUID().uuidString)")
        try Data(content.utf8).write(to: url)
        return GlassesTransport.AppFile(name: "gallery/\(name)", received: 3, size: 3, path: url.path, sha256: "AB12")
    }

    func testListsTheCapturesAndFetchesAFileOverTheTransport() async throws {
        var asked: [String] = []
        let arriving = try received("IMG_1.jpg", "jpg")
        let gallery = GlassesGallery(transport: transport) { [transport] type, _, _, done in
            asked.append(type)
            switch type {
            case "gallery_list":
                done(MessageNode.Answer(body: ["captures": [[
                    "capture_id": "photo-1_IMG_1", "type": "photo", "timestamp": 5, "total_size": 3, "request_id": "photo-1",
                    "files": [["name": "IMG_1.jpg", "size": 3, "role": "primary"]],
                ]]], code: nil, message: nil))
            case "gallery_fetch":
                transport.appFiles?(arriving)
                done(MessageNode.Answer(body: [:], code: nil, message: nil))
            default:
                done(MessageNode.Answer(body: [:], code: nil, message: nil))
            }
        }

        let capture = try await gallery.listCaptures()
        XCTAssertEqual(capture.first?.requestId, "photo-1")
        XCTAssertEqual(capture.first?.files, [GlassesGallery.CaptureFile(name: "IMG_1.jpg", size: 3, role: "primary")])

        let destination = FileManager.default.temporaryDirectory.appendingPathComponent("destination-\(UUID().uuidString).jpg")
        let sha = try await gallery.fetchFile(name: "IMG_1.jpg", size: 3, to: destination)
        XCTAssertEqual(sha, "ab12")
        XCTAssertEqual(try String(contentsOf: destination, encoding: .utf8), "jpg")

        try await gallery.acknowledgeCapture(captureId: "photo-1_IMG_1", ackId: "ack-1")
        XCTAssertEqual(asked, ["gallery_list", "gallery_fetch", "gallery_ack"])
    }

    func testDeletesAFileThatArrivesAfterItsFetchFailed() async throws {
        let gallery = GlassesGallery(transport: transport) { _, _, _, done in
            done(MessageNode.Answer(body: nil, code: "timeout", message: nil))
        }

        let destination = FileManager.default.temporaryDirectory.appendingPathComponent("destination-\(UUID().uuidString).mp4")
        do {
            _ = try await gallery.fetchFile(name: "VID_1.mp4", size: 3, to: destination)
            XCTFail("The fetch should fail")
        } catch {}
        let late = try received("VID_1.mp4", "mp4")
        transport.appFiles?(late)

        XCTAssertFalse(FileManager.default.fileExists(atPath: late.path!))
    }
}
