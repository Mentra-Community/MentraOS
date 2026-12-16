import CoreBluetooth
import Foundation

/// One LE L2CAP connection-oriented channel to the glasses' BES, under `MentraLive`, the owner
/// of the glasses' Bluetooth link. Its credits are the flow control. CoreBluetooth hands the
/// channel over as a byte stream with no SDU boundaries, so what is in the bytes says where a
/// message ends (`MessageReader` on the message channel, `K900FileFrameAssembler` for file
/// frames), the same as on Android.
///
/// Both streams live on a dedicated thread, so credits go back to the BES whatever React Native
/// and the main thread are doing.
final class MentraLiveL2capChannel: NSObject, StreamDelegate {
    private static let readChunkSize = 4096
    /// Bytes `send` holds while the BES has no credit for them; past that it refuses.
    private static let maxPendingOutput = 64 * 1024

    let name: String
    private let channel: CBL2CAPChannel
    private let onBytes: ([UInt8]) -> Void
    private let onClose: () -> Void
    private let stateLock = NSLock()

    private var worker: Thread?
    private var closed = false
    private var closeNotified = false
    private var pendingOutput = [UInt8]()

    init(
        name: String,
        channel: CBL2CAPChannel,
        onBytes: @escaping ([UInt8]) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.name = name
        self.channel = channel
        self.onBytes = onBytes
        self.onClose = onClose
        super.init()
    }

    func start() {
        guard worker == nil else { return }
        let thread = Thread { [weak self] in
            self?.runLoop()
        }
        thread.name = "MentraLive-L2CAP-\(name)"
        thread.qualityOfService = .userInitiated
        stateLock.lock()
        worker = thread
        stateLock.unlock()
        thread.start()
    }

    /// Queues `data` for the channel, written as the BES gives credits. False once closed, or
    /// when too much is already waiting.
    func send(_ data: Data) -> Bool {
        stateLock.lock()
        guard !closed, let thread = worker, pendingOutput.count + data.count <= Self.maxPendingOutput else {
            stateLock.unlock()
            return false
        }
        pendingOutput.append(contentsOf: data)
        stateLock.unlock()
        perform(#selector(flushOutput), on: thread, with: nil, waitUntilDone: false)
        return true
    }

    func close() {
        stateLock.lock()
        let wasClosed = closed
        closed = true
        pendingOutput = []
        stateLock.unlock()

        guard !wasClosed else { return }
        channel.inputStream?.close()
        channel.outputStream?.close()
    }

    private var isClosed: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return closed
    }

    private func runLoop() {
        guard let input = channel.inputStream, let output = channel.outputStream else {
            notifyClosed()
            return
        }

        input.delegate = self
        output.delegate = self
        input.schedule(in: .current, forMode: .default)
        output.schedule(in: .current, forMode: .default)
        input.open()
        output.open()

        while !isClosed {
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
        }

        input.close()
        output.close()
        input.remove(from: .current, forMode: .default)
        output.remove(from: .current, forMode: .default)
        input.delegate = nil
        output.delegate = nil
        notifyClosed()
    }

    func stream(_ aStream: Stream, handle eventCode: Stream.Event) {
        switch eventCode {
        case .hasBytesAvailable where aStream === channel.inputStream:
            drainInput()
        case .hasSpaceAvailable where aStream === channel.outputStream:
            flushOutput()
        case .endEncountered, .errorOccurred:
            close()
        default:
            break
        }
    }

    /// Writes what the output stream takes now; the rest waits for `.hasSpaceAvailable`.
    @objc private func flushOutput() {
        guard let output = channel.outputStream else { return }
        stateLock.lock()
        defer { stateLock.unlock() }
        while !closed, !pendingOutput.isEmpty, output.hasSpaceAvailable {
            let written = pendingOutput.withUnsafeBufferPointer {
                output.write($0.baseAddress!, maxLength: $0.count)
            }
            if written <= 0 { break }
            pendingOutput = Array(pendingOutput.dropFirst(written))
        }
    }

    private func drainInput() {
        guard let input = channel.inputStream else { return }
        var chunk = [UInt8](repeating: 0, count: Self.readChunkSize)

        while input.hasBytesAvailable, !isClosed {
            let count = input.read(&chunk, maxLength: chunk.count)
            if count > 0 {
                onBytes(Array(chunk.prefix(count)))
            } else if count < 0 {
                close()
                return
            } else {
                break
            }
        }
    }

    private func notifyClosed() {
        stateLock.lock()
        guard !closeNotified else {
            stateLock.unlock()
            return
        }
        closeNotified = true
        stateLock.unlock()
        onClose()
    }
}

/// Messages on Mentra Live 2's message channel: `[length u16 LE][envelope]`, the envelope's UTF-8
/// JSON (design_docs/platform/connectivity/glasses-messages), at most `Envelope.maxBytes`. The
/// same on Android and iOS.
enum MessageFraming {
    /// One message's bytes, or nil when `payload` is over `maxMessage`.
    static func encode(_ payload: Data, maxMessage: Int) -> Data? {
        guard !payload.isEmpty, payload.count <= maxMessage else { return nil }
        var out = Data([UInt8(payload.count & 0xFF), UInt8((payload.count >> 8) & 0xFF)])
        out.append(payload)
        return out
    }
}

/// Whole messages out of the message channel's byte stream, wherever it is split. A length of 0
/// or over `maxMessage` means the stream can't be read any further: `add` returns false and the
/// owner closes the channel.
final class MessageReader {
    private let maxMessage: Int
    private let onMessage: (Data) -> Void
    private var buffer = [UInt8]()

    init(maxMessage: Int, onMessage: @escaping (Data) -> Void) {
        self.maxMessage = maxMessage
        self.onMessage = onMessage
    }

    func add(_ bytes: [UInt8]) -> Bool {
        buffer.append(contentsOf: bytes)
        var pos = 0
        while buffer.count - pos >= 2 {
            let length = Int(buffer[pos]) | (Int(buffer[pos + 1]) << 8)
            guard length >= 1, length <= maxMessage else {
                Bridge.log("LIVE: L2CAP message: length \(length) out of 1...\(maxMessage), the stream is lost")
                buffer = []
                return false
            }
            guard buffer.count - pos - 2 >= length else { break }
            onMessage(Data(buffer[(pos + 2) ..< (pos + 2 + length)]))
            pos += 2 + length
        }
        buffer = Array(buffer.dropFirst(pos))
        return true
    }
}

/// The K900 file frames the glasses send on the data channel, put back together: they keep their
/// GATT framing, ##(2) + type(1) + packSize(2, BE) + packIndex(2) + fileSize(4) + fileName(16) +
/// flags(2) + data(packSize) + verify(1) + $$(2), and may span reads.
final class K900FileFrameAssembler {
    private static let maxBufferSize = 64 * 1024
    private static let frameHeaderSize = 5
    private static let frameOverhead = 32

    private let onFrame: (Data) -> Void
    private var receiveBuffer = [UInt8]()

    init(onFrame: @escaping (Data) -> Void) {
        self.onFrame = onFrame
    }

    func add(_ bytes: [UInt8]) {
        if receiveBuffer.count + bytes.count > Self.maxBufferSize {
            receiveBuffer.removeAll(keepingCapacity: true)
        }
        guard bytes.count <= Self.maxBufferSize else { return }
        receiveBuffer.append(contentsOf: bytes)

        while true {
            guard let start = startMarkerIndex() else {
                if receiveBuffer.last == 0x23 {
                    receiveBuffer = [0x23]
                } else {
                    receiveBuffer.removeAll(keepingCapacity: true)
                }
                return
            }

            if start > 0 {
                receiveBuffer.removeFirst(start)
            }
            guard receiveBuffer.count >= Self.frameHeaderSize else { return }

            let payloadSize = (Int(receiveBuffer[3]) << 8) | Int(receiveBuffer[4])
            guard payloadSize <= K900Codec.FILE_PACK_SIZE else {
                receiveBuffer.removeFirst()
                continue
            }

            let frameSize = Self.frameOverhead + payloadSize
            guard receiveBuffer.count >= frameSize else { return }

            guard receiveBuffer[frameSize - 2] == 0x24,
                  receiveBuffer[frameSize - 1] == 0x24
            else {
                receiveBuffer.removeFirst()
                continue
            }

            onFrame(Data(receiveBuffer.prefix(frameSize)))
            receiveBuffer.removeFirst(frameSize)
        }
    }

    private func startMarkerIndex() -> Int? {
        guard receiveBuffer.count >= 2 else { return nil }
        for index in 0 ..< (receiveBuffer.count - 1)
            where receiveBuffer[index] == 0x23 && receiveBuffer[index + 1] == 0x23
        {
            return index
        }
        return nil
    }
}

/// When Mentra Live 2's message channel opens again: a channel that closes or fails to open while
/// GATT is still up is opened again after a delay, from `firstDelayMs` doubling to `maxDelayMs`.
/// A reopen belongs to the link it was planned on: once that link goes down (`reset`), it is no
/// longer due, so it can't open the channel on a link that is still connecting, nor on the next one.
/// The Kotlin port's `MessageChannelReopen`.
struct MessageChannelReopen {
    static let firstDelayMs = 1000
    static let maxDelayMs = 30000

    /// A planned reopen: open the channel again after `delayMs`, if it is still due then.
    struct Planned {
        let delayMs: Int
        fileprivate let link: Int
    }

    private var delayMs = MessageChannelReopen.firstDelayMs
    /// Counts the links gone down, so a reopen planned on one is never due on another.
    private var link = 0

    /// The channel opened: the next close waits the shortest.
    mutating func opened() {
        delayMs = Self.firstDelayMs
    }

    /// The channel closed, or didn't open, with GATT up: when to open it again.
    mutating func closed() -> Planned {
        defer { delayMs = min(delayMs * 2, Self.maxDelayMs) }
        return Planned(delayMs: delayMs, link: link)
    }

    /// Whether `planned` is still for this link.
    func isDue(_ planned: Planned) -> Bool {
        planned.link == link
    }

    /// The link went down: reopens planned on it are no longer due, and the next connection starts
    /// from the shortest delay.
    mutating func reset() {
        delayMs = Self.firstDelayMs
        link += 1
    }
}
