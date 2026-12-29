import AzureCommunicationCalling
import CoreVideo
import Foundation
import GlassesMedia

/// Fresh Swift sender on ACS iOS RawOutgoingVideoStream + CVPixelBuffer.
/// No RealWear code (they have no iOS equivalent).
final class AcsFrameSender: NSObject {
    private var stream: VirtualOutgoingVideoStream?
    private var running = false
    private var lastSent: CFTimeInterval = 0
    private let sendGate = VideoSendGate()
    private let stateLock = NSLock()

    func attach(_ stream: VirtualOutgoingVideoStream) {
        detach()
        stateLock.lock()
        self.stream = stream
        lastSent = 0
        stateLock.unlock()
        stream.delegate = self
    }

    /// Average of 64 evenly spaced luma bytes, Android's `ChromaProbe` for the Y plane. What the
    /// A/V probe compares against the microphone level to see a clap in frame.
    static func meanLuma(_ pixelBuffer: CVPixelBuffer) -> Int? {
        let samples = 64
        guard CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        let planar = CVPixelBufferIsPlanar(pixelBuffer)
        guard let base = planar ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) : CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }
        let rowBytes = planar ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0) : CVPixelBufferGetBytesPerRow(pixelBuffer)
        let height = planar ? CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) : CVPixelBufferGetHeight(pixelBuffer)
        let size = rowBytes * height
        guard size > 0 else { return nil }
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        let step = max(1, size / samples)
        var sum = 0
        var count = 0
        var index = 0
        while index < size, count < samples {
            sum += Int(bytes[index])
            index += step
            count += 1
        }
        return count == 0 ? nil : sum / count
    }

    /// True when the frame was handed to ACS; false when readiness, pacing or the send gate dropped it.
    @discardableResult
    func send(_ pixelBuffer: CVPixelBuffer) -> Bool {
        stateLock.lock()
        guard running, let stream else {
            stateLock.unlock()
            return false
        }
        let fps = stream.format.framesPerSecond
        let now = CFAbsoluteTimeGetCurrent()
        if lastSent > 0, now - lastSent < 1.0 / Double(max(fps, 1)) {
            stateLock.unlock()
            return false
        }
        guard let token = sendGate.acquire() else {
            stateLock.unlock()
            return false
        }
        lastSent = now
        stateLock.unlock()
        let frame = RawVideoFrameBuffer()
        frame.buffer = pixelBuffer
        frame.streamFormat = stream.format
        frame.timestampInTicks = stream.timestampInTicks
        stream.send(frame: frame) { [sendGate] error in
            // Keep the source pixels alive until ACS finishes reading the frame.
            withExtendedLifetime(pixelBuffer) { frame.dispose() }
            sendGate.release(token)
            if let error { MediaLog.log("ACS-SPIKE send frame failed: \(error)") }
        }
        return true
    }

    /// The size ACS currently expects. A hold frame built at any other size is tagged with the
    /// negotiated format and dropped for a dimension mismatch, so callers render to this.
    func negotiatedSize() -> (width: Int, height: Int)? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let stream else { return nil }
        let width = Int(stream.format.width)
        let height = Int(stream.format.height)
        guard width > 0, height > 0 else { return nil }
        return (width, height)
    }

    func detach() {
        stateLock.lock()
        running = false
        // Drop the delegate on the previous stream so a late STOPPED from a prior
        // call cannot freeze outgoing video for the current meeting.
        let previous = stream
        stream = nil
        sendGate.reset()
        stateLock.unlock()
        previous?.delegate = nil
    }
}

extension AcsFrameSender: VirtualOutgoingVideoStreamDelegate {
    func virtualOutgoingVideoStream(_ virtualOutgoingVideoStream: VirtualOutgoingVideoStream, didChangeState _: VideoStreamStateChangedEventArgs) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard virtualOutgoingVideoStream === stream else { return }
        running = virtualOutgoingVideoStream.state == .started
        MediaLog.log("ACS-SPIKE iOS raw video state=\(virtualOutgoingVideoStream.state)")
    }
}
