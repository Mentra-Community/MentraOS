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

/// Messages on Mentra Live 2's message channel: `[length u16 LE][type][payload]`, the length
/// counting type and payload, at most the BES's `msg_coc`. The payload is bare JSON: 0x30 the ASG
/// client's, 0x50 the BES's. The same on Android and iOS.
enum MessageFraming {
    static let typeBes: UInt8 = 0x50
    static let typeAsg: UInt8 = 0x30

    /// Whether a Mentra Live 2 message goes on GATT rather than the message channel: until the
    /// channel is up, the BES's own commands (`phone_hello`, `pair_select`, `cs_hrt`, …) and the ASG
    /// client's `phone_ready`, which the BES needs over GATT before it offers the channel at all.
    static func isGattBootstrap(type: UInt8, payload: Data, channelUp: Bool) -> Bool {
        guard !channelUp else { return false }
        if type == typeBes { return true }
        let json = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
        return json?["type"] as? String == "phone_ready"
    }

    /// What a K900 string envelope `{"C": …}` from the GATT path becomes on the message channel,
    /// whose type byte already says whose the payload is, so no envelope rides along:
    /// - `C` holding a JSON message: that message, bare, for the ASG client (0x30), or for the BES
    ///   (0x50) when its type is one the BES reads itself;
    /// - any other command name (`cs_…`, `enable_custom_audio_tx`, `android_control_led`): the
    ///   BES's own command object (0x50), as it is minus the GATT wake flag `W`.
    /// Nil when `payload` isn't such an envelope, or carries a GATT chunk: it stays on GATT.
    static func fromEnvelope(_ payload: Data, besTypedCommands: Set<String>) -> (type: UInt8, payload: Data)? {
        guard var envelope = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any],
              let command = envelope["C"] as? String, !command.isEmpty
        else { return nil }
        guard command.hasPrefix("{") else {
            envelope.removeValue(forKey: "W")
            guard let bes = try? JSONSerialization.data(withJSONObject: envelope) else { return nil }
            return (typeBes, bes)
        }
        let bare = Data(command.utf8)
        guard let message = (try? JSONSerialization.jsonObject(with: bare)) as? [String: Any],
              !MessageChunker.isChunkedMessage(message)
        else { return nil }
        return (besTypedCommands.contains(message["type"] as? String ?? "") ? typeBes : typeAsg, bare)
    }

    /// One message's bytes, or nil when type and payload are over `maxMessage`.
    static func encode(type: UInt8, payload: Data, maxMessage: Int) -> Data? {
        let length = 1 + payload.count
        guard length <= maxMessage else { return nil }
        var out = Data([UInt8(length & 0xFF), UInt8((length >> 8) & 0xFF), type])
        out.append(payload)
        return out
    }
}

/// Whole messages out of the message channel's byte stream, wherever it is split. A length of 0
/// or over `maxMessage` means the stream can't be read any further: `add` returns false and the
/// owner closes the channel.
final class MessageReader {
    private let maxMessage: Int
    private let onMessage: (UInt8, Data) -> Void
    private var buffer = [UInt8]()

    init(maxMessage: Int, onMessage: @escaping (UInt8, Data) -> Void) {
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
            onMessage(buffer[pos + 2], Data(buffer[(pos + 3) ..< (pos + 2 + length)]))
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
            guard payloadSize <= K900ProtocolUtils.FILE_PACK_SIZE else {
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

/// When Mentra Live 2's message channel opens again. The BES offers it in its capabilities; once it
/// did, a channel that closes or fails to open while GATT is still up is opened again after a delay,
/// from `firstDelayMs` doubling to `maxDelayMs`, whether or not the BES offers it again first: an
/// offer that comes while the old channel is still closing finds it there and is ignored, so the
/// close itself must bring the channel back. The Kotlin port's `MessageChannelReopen`.
struct MessageChannelReopen {
    static let firstDelayMs = 1000
    static let maxDelayMs = 30000

    /// The BES's last offer: its capabilities with `msg_coc`; nil before one, or once the link is gone.
    private(set) var offer: [String: Any]?
    private var delayMs = MessageChannelReopen.firstDelayMs

    mutating func offered(_ caps: [String: Any]) {
        offer = caps
    }

    /// The channel opened: the next close waits the shortest.
    mutating func opened() {
        delayMs = Self.firstDelayMs
    }

    /// The channel closed, or didn't open, with GATT up: how long until it opens again; nil if never offered.
    mutating func closed() -> Int? {
        guard offer != nil else { return nil }
        defer { delayMs = min(delayMs * 2, Self.maxDelayMs) }
        return delayMs
    }

    /// The link went down: the next connection's BES offers the channel anew.
    mutating func reset() {
        offer = nil
        delayMs = Self.firstDelayMs
    }
}
