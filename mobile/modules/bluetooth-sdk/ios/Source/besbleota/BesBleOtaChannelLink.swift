import Foundation

/// The BES OTA protocol's frames over the Mentra Live link's BES update channel: a command is one
/// write, and a reply is one frame, which can span notifications. The iOS twin of
/// BesBleOtaChannelLink.kt.
final class BesBleOtaChannelLink: BesBleOtaLink {
    private let channel: BesUpdateChannel
    private let now: () -> Date
    private var pending = Data()
    let maxWriteSize: Int

    init(_ channel: BesUpdateChannel, now: @escaping () -> Date = Date.init) throws {
        self.channel = channel
        self.now = now
        maxWriteSize = min(channel.maxWriteSize, BesBleOtaProtocol.maxFrameSize)
        try besCheck(
            maxWriteSize >= BesBleOtaProtocol.headerSize + 92,
            "The link's \(channel.maxWriteSize)-byte writes are too small for the OTA configuration"
        )
    }

    func writeData(_ payload: Data) throws {
        try channel.write(BesBleOtaProtocol.frame(0x85, payload))
    }

    func exchange(_ command: UInt8, expecting expected: UInt8, _ payload: Data, step: String) throws -> Data {
        let pair = String(format: "0x%02x/0x%02x", command, expected)
        if command != 0x82 { Bridge.log("BesBleOta: TX \(step) \(pair)") }
        let frame = try BesBleOtaProtocol.frame(command, payload)
        try besCheck(frame.count <= maxWriteSize, "\(step) is larger than one BLE write")
        try channel.write(frame)
        let header = BesBleOtaProtocol.headerSize
        let deadline = now().addingTimeInterval(command == 0x88 ? 30 : 12)
        while true {
            if pending.count >= header {
                let size = Int(BesBleOtaProtocol.leInt(pending, 1))
                try besCheck(size <= BesBleOtaProtocol.maxFrameSize - header, "\(step): invalid OTA frame length")
                if pending.count >= size + header {
                    let frame = Data(pending.prefix(size + header))
                    pending = Data(pending.dropFirst(size + header))
                    let kind = frame[0]
                    let data = frame.subdata(in: header ..< size + header)
                    if kind == 0x8B { continue }
                    if command != 0x82 || kind != expected {
                        let hex = data.map { String(format: "%02x", $0) }.joined(separator: " ")
                        Bridge.log("BesBleOta: RX \(step) \(String(format: "0x%02x", kind)) \(hex)")
                    }
                    try besCheck(
                        kind == expected,
                        "\(step): got \(String(format: "0x%02x", kind)) (status \(data.first.map { String($0) } ?? "none"))"
                    )
                    return data
                }
            }
            let remaining = deadline.timeIntervalSince(now())
            try besCheck(remaining > 0, "\(step): timed out waiting for the BES (\(pair))")
            guard let next = try channel.nextNotification(timeout: remaining) else {
                throw BesBleOtaError(message: "\(step): timed out waiting for the BES (\(pair))")
            }
            pending.append(next)
        }
    }
}
