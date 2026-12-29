import Foundation
import ImageIO

/// One photo kept on the phone, in stages. `captured()`: the camera is done and free for the next
/// one. `preview()`: the glasses' at most 500 px preview, when the request asked for one
/// (`PhotoRequest.preview`). `photo()`: the full photo as a file. Without a preview, the glasses
/// send it as soon as it is taken; with one, it waits on the glasses until the first call asks for
/// it. `release()`: the full photo isn't needed, and the glasses delete it. Glasses without
/// deferred photos send the whole photo at once; it is then also the preview, if one was asked for.
/// The full photo comes with its `PhotoResponseEvent.thumbnail`, made on the phone.
@MainActor
public final class PhotoCapture {
    struct Glasses {
        let fetch: (PhotoRequest, _ preview: Bool) -> Void
        let release: (String) -> Void
        let forget: (String) -> Void
    }

    public let request: PhotoRequest
    public var requestId: String { request.requestId }
    let createdAt = Date()
    private let deferred: Bool
    private let glasses: Glasses
    private let makeThumbnail: @Sendable (String) -> PhotoThumbnail?
    private var thumbnail: Task<PhotoThumbnail?, Never>?
    private let capturedStage = PendingResponse<Void>(operation: "photo capture")
    private let previewStage = PendingResponse<PhotoPreview>(operation: "photo preview")
    private let photoStage = PendingResponse<PhotoResponseEvent>(operation: "photo")
    /// The glasses were asked for the full photo: with the capture, unless it asked for a preview first.
    private var photoAsked: Bool
    /// A full photo sent without being fetched, and cut off, is fetched once.
    private var mayRefetch: Bool
    /// The file of the photo that arrived, until `photo()` hands it out.
    private var arrived: String?
    /// The glasses answered for it (a status, its preview or a response), or took it themselves (a press): they have it.
    private var answered: Bool

    /// Glasses from this `deferred_photos` version on keep each photo and send what `delivery` asks for once it is taken.
    static let deferredPhotosVersion = 3
    /// The glasses' code for a full photo that did not reach the phone.
    private static let transferFailed = "BLE_TRANSFER_FAILED"
    private static let capturedTimeoutMs = 45000
    // Capture, preview ACK and retries, then the send queue's wait behind other photos.
    private static let stageTimeoutMs = 110_000

    init(
        request: PhotoRequest,
        deferred: Bool,
        glasses: Glasses,
        answered: Bool = false,
        makeThumbnail: @escaping @Sendable (String) -> PhotoThumbnail? = PhotoThumbnails.make
    ) {
        self.request = request
        self.deferred = deferred
        self.glasses = glasses
        self.answered = answered
        self.makeThumbnail = makeThumbnail
        photoAsked = !deferred || !request.preview
        mayRefetch = deferred && !request.preview
        if !request.preview {
            previewStage.reject(BluetoothSdkError(
                code: "preview_not_requested",
                message: "Ask for a preview with preview: true when capturing."
            ))
        }
    }

    /// Returns once the glasses wrote the photo: the camera takes the next request.
    public func captured() async throws {
        try await capturedStage.wait(timeoutMs: Self.capturedTimeoutMs)
    }

    /// The preview, if the request asked for one; else it throws `preview_not_requested`.
    public func preview() async throws -> PhotoPreview {
        try await previewStage.wait(timeoutMs: Self.stageTimeoutMs)
    }

    /// The full photo; `photoUrl` is a `file://` URL in the app's cache folder, the caller's to move,
    /// and `thumbnail` its small copy beside it (nil if the photo couldn't be read), also the caller's.
    public func photo() async throws -> PhotoResponseEvent {
        if !photoAsked {
            photoAsked = true
            glasses.fetch(request, false)
        }
        var event = try await photoStage.wait(timeoutMs: Self.stageTimeoutMs)
        arrived = nil
        guard case let .success(_, _, photoUrl, _, _, _, _) = event.response, let photoUrl, !photoUrl.isEmpty
        else { return event }
        // Made once, off the main actor, when the photo is first asked for: later calls get the same one.
        if thumbnail == nil {
            let make = makeThumbnail
            thumbnail = Task.detached(priority: .userInitiated) { make(photoUrl) }
        }
        event.thumbnail = await thumbnail?.value
        return event
    }

    /// The full photo isn't needed: the glasses delete it. Stages not reached yet fail.
    public func release() {
        glasses.forget(requestId)
        // The glasses keep the photo after sending it, so a released one goes even once fetched.
        if deferred { glasses.release(requestId) }
        fail(BluetoothSdkError(code: "photo_released", message: "The photo was released."))
        // One that arrived and nobody took.
        if let arrived, let url = URL(string: arrived), url.isFileURL { try? FileManager.default.removeItem(at: url) }
        arrived = nil
    }

    var done: Bool { capturedStage.isCompleted && previewStage.isCompleted && photoStage.isCompleted }

    func onStatus(_ event: PhotoStatusEvent) {
        answered = true
        if event.status == "captured" { capturedStage.resolve(()) }
    }

    func onPreview(_ preview: PhotoPreview) {
        answered = true
        // A preview is made from the written capture.
        capturedStage.resolve(())
        previewStage.resolve(preview)
        // A press whose photo still had the last subscription's settings: this one wants the photo itself.
        if !request.preview, !photoStage.isCompleted { glasses.fetch(request, false) }
    }

    func onResponse(_ event: PhotoResponseEvent) {
        answered = true
        switch event.response {
        case let .success(_, _, photoUrl, _, _, _, _):
            capturedStage.resolve(())
            // Before its preview: from older glasses, or a press with the last subscription's settings.
            if !previewStage.isCompleted { previewStage.resolve(Self.previewOf(photoUrl ?? "")) }
            arrived = photoUrl
            photoStage.resolve(event)
        case let .error(_, errorCode, errorMessage, _):
            let error = BluetoothSdkError(code: errorCode ?? "photo_request_failed", message: errorMessage)
            if errorCode == "PREVIEW_FAILED" {
                // Only the preview failed: the capture is written and the photo still on the glasses.
                capturedStage.resolve(())
                previewStage.reject(error)
            } else if !capturedStage.isCompleted {
                fail(error)
            } else if errorCode == Self.transferFailed, mayRefetch {
                mayRefetch = false
                glasses.fetch(request, false)
            } else {
                photoStage.reject(error)
            }
        }
    }

    /// The glasses are back after a reconnect or restart: ask again for what is still awaited. The
    /// glasses keep a written capture across a restart, but what they sent while the link was down
    /// is lost, its `captured` status included: so a capture not known to be written is asked too.
    /// Its preview also says it was written; one the glasses never wrote is answered
    /// `PHOTO_NOT_PENDING` and fails. One the glasses haven't answered for isn't asked: its
    /// take_photo may still be on its way, and a fetch that overtook it would be answered
    /// `PHOTO_NOT_PENDING`, failing a photo about to be taken. Without a preview asked for, the full
    /// photo is.
    func resume() {
        guard deferred, answered else { return }
        if !previewStage.isCompleted { glasses.fetch(request, true) }
        if photoAsked, !photoStage.isCompleted { glasses.fetch(request, false) }
    }

    func fail(_ error: Error) {
        capturedStage.reject(error)
        previewStage.reject(error)
        photoStage.reject(error)
    }

    /// Older glasses send no preview: the whole photo stands in, with its pixel size.
    private static func previewOf(_ url: String) -> PhotoPreview {
        guard let fileUrl = URL(string: url),
              let source = CGImageSourceCreateWithURL(fileUrl as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        else { return PhotoPreview(url: url, width: nil, height: nil) }
        return PhotoPreview(
            url: url,
            width: (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
            height: (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue
        )
    }
}
