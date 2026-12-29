@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class PhotoCaptureTests: XCTestCase {
    private var calls: [String] = []

    private func capture(preview: Bool = true) -> PhotoCapture {
        PhotoCapture(
            request: PhotoRequest(requestId: "p1", size: .medium, sound: true, preview: preview),
            deferred: true,
            glasses: PhotoCapture.Glasses(
                fetch: { [unowned self] _, preview in calls.append(preview ? "preview" : "fetch") },
                release: { [unowned self] _ in calls.append("release") },
                forget: { [unowned self] _ in calls.append("forget") }
            )
        )
    }

    func testAFetchedPhotoIsStillDeletedFromTheGlassesOnRelease() async throws {
        let capture = capture()
        capture.onStatus(PhotoStatusEvent(values: ["requestId": "p1", "status": "captured"]))
        capture.onResponse(PhotoResponseEvent(values: [
            "requestId": "p1", "state": "success", "photoUrl": "file:///cache/photo.jpg", "timestamp": 1,
        ]))
        _ = try await capture.photo()
        capture.release()
        XCTAssertEqual(calls, ["fetch", "forget", "release"])
    }

    func testAPressTakenWithTheLastSubscriptionsSettingsStillGivesWhatThisOneAskedFor() async throws {
        let whole = capture(preview: false)
        whole.onPreview(PhotoPreview(url: "data:image/jpeg;base64,AA==", width: 500, height: 375))
        XCTAssertEqual(calls, ["fetch"])

        let withPreview = capture()
        withPreview.onResponse(PhotoResponseEvent(values: [
            "requestId": "p1", "state": "success", "photoUrl": "file:///cache/photo.jpg", "timestamp": 1,
        ]))
        let preview = try await withPreview.preview()
        XCTAssertEqual(preview.url, "file:///cache/photo.jpg")
    }

    func testAfterAReconnectOnlyWhatIsStillAwaitedIsAskedAgain() {
        let capture = capture()
        capture.onStatus(PhotoStatusEvent(values: ["requestId": "p1", "status": "captured"]))
        capture.resume()
        capture.onPreview(PhotoPreview(url: "data:image/jpeg;base64,AA==", width: 500, height: 375))
        capture.resume()
        XCTAssertEqual(calls, ["preview"])
    }

    private func status(_ status: String) -> PhotoStatusEvent {
        PhotoStatusEvent(values: ["requestId": "p1", "status": status])
    }

    private func failed(_ errorCode: String) -> PhotoResponseEvent {
        PhotoResponseEvent(values: [
            "requestId": "p1", "state": "error", "errorCode": errorCode, "errorMessage": "-", "timestamp": 1,
        ])
    }

    private func errorCode<T>(_ stage: () async throws -> T) async -> String? {
        do {
            _ = try await stage()
            return nil
        } catch {
            return (error as? BluetoothSdkError)?.code
        }
    }

    func testACaptureWhoseCapturedStatusARestartLostIsAskedForItsPreview() async throws {
        let capture = capture()
        capture.onStatus(status("queued"))
        capture.resume()
        capture.onPreview(PhotoPreview(url: "data:image/jpeg;base64,AA==", width: 500, height: 375))
        try await capture.captured()
        let preview = try await capture.preview()
        XCTAssertEqual(preview.width, 500)
        capture.resume()
        XCTAssertEqual(calls, ["preview"])
    }

    func testACaptureTheGlassesNeverTookFailsOnceAskedAfterARestart() async {
        let capture = capture()
        capture.onStatus(status("queued"))
        capture.resume()
        capture.onResponse(failed("PHOTO_NOT_PENDING"))
        XCTAssertEqual(calls, ["preview"])
        let captured = await errorCode { try await capture.captured() }
        XCTAssertEqual(captured, "PHOTO_NOT_PENDING")
        let preview = await errorCode { try await capture.preview() }
        XCTAssertEqual(preview, "PHOTO_NOT_PENDING")
    }

    func testACaptureTheGlassesHaveNotAnsweredForIsNotAskedOnResume() {
        let capture = capture()
        capture.resume()
        XCTAssertEqual(calls, [])
        capture.onStatus(status("queued"))
        capture.resume()
        XCTAssertEqual(calls, ["preview"])
    }

    func testAFailedPreviewStillMeansTheCaptureIsWritten() async throws {
        let capture = capture()
        capture.onStatus(status("queued"))
        capture.onResponse(failed("PREVIEW_FAILED"))
        try await capture.captured()
        let preview = await errorCode { try await capture.preview() }
        XCTAssertEqual(preview, "PREVIEW_FAILED")
    }

    func testAPhotoWithoutAPreviewComesByItselfAndIsFetchedOnlyWhenItWasCutOff() async throws {
        let capture = capture(preview: false)
        capture.onStatus(status("captured"))
        XCTAssertEqual(calls, [])
        capture.onResponse(failed("BLE_TRANSFER_FAILED"))
        XCTAssertEqual(calls, ["fetch"])
        // The glasses came back after a lost link.
        capture.resume()
        XCTAssertEqual(calls, ["fetch", "fetch"])
        capture.onResponse(PhotoResponseEvent(values: [
            "requestId": "p1", "state": "success", "photoUrl": "file:///cache/photo.jpg", "timestamp": 1,
        ]))
        _ = try await capture.photo()
        XCTAssertEqual(calls, ["fetch", "fetch"])
    }

    func testAPhotoCutOffTwiceFails() async {
        let capture = capture(preview: false)
        capture.onStatus(status("captured"))
        capture.onResponse(failed("BLE_TRANSFER_FAILED"))
        capture.onResponse(failed("BLE_TRANSFER_FAILED"))
        XCTAssertEqual(calls, ["fetch"])
        let photo = await errorCode { try await capture.photo() }
        XCTAssertEqual(photo, "BLE_TRANSFER_FAILED")
    }

    func testWithoutAPreviewAskedForThereIsNone() async {
        let capture = capture(preview: false)
        capture.onStatus(PhotoStatusEvent(values: ["requestId": "p1", "status": "captured"]))
        do {
            _ = try await capture.preview()
            XCTFail("preview() should throw")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "preview_not_requested")
        } catch {
            XCTFail("unexpected \(error)")
        }
    }

    func testTheFullPhotoComesWithItsThumbnailMadeOnce() async throws {
        let made = ThumbnailCalls()
        let capture = PhotoCapture(
            request: PhotoRequest(requestId: "p1", size: .medium, sound: true, preview: false),
            deferred: true,
            glasses: PhotoCapture.Glasses(fetch: { _, _ in }, release: { _ in }, forget: { _ in }),
            makeThumbnail: { url in
                made.append(url)
                return PhotoThumbnail(url: "file:///cache/photo.thumb.jpg", width: 512, height: 384, size: 30000)
            }
        )
        capture.onStatus(PhotoStatusEvent(values: ["requestId": "p1", "status": "captured"]))
        capture.onResponse(PhotoResponseEvent(values: [
            "requestId": "p1", "state": "success", "photoUrl": "file:///cache/photo.jpg", "timestamp": 1,
        ]))
        let photo = try await capture.photo()
        XCTAssertEqual(photo.thumbnail?.url, "file:///cache/photo.thumb.jpg")
        let values = try XCTUnwrap(photo.values["thumbnail"] as? [String: Any])
        XCTAssertEqual(values["fileUri"] as? String, "file:///cache/photo.thumb.jpg")
        XCTAssertEqual(values["width"] as? Int, 512)
        XCTAssertEqual(values["height"] as? Int, 384)
        _ = try await capture.photo()
        XCTAssertEqual(made.urls, ["file:///cache/photo.jpg"])
    }
}

private final class ThumbnailCalls: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [String] = []
    var urls: [String] {
        lock.withLock { calls }
    }

    func append(_ url: String) {
        lock.withLock { calls.append(url) }
    }
}
