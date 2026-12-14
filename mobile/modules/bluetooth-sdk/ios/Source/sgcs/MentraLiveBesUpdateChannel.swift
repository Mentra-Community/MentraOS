import Foundation

/// The BES update channel of the Mentra Live Bluetooth link: the BES's own update service (GATT
/// 6666/7777), which ends at the BES, not at the ASG client. It rides the link's one central and
/// peripheral; nothing else opens a central for the glasses. The iOS twin of
/// MentraLiveBesUpdateChannel.kt.
///
/// Calls block, so a caller runs them off the main thread. A dropped link fails every call in
/// progress and every later one.
protocol BesUpdateChannel: AnyObject {
    /// The largest write the link carries.
    var maxWriteSize: Int { get }
    var isConnected: Bool { get }
    /// Writes `frame` with a response. Returns once the BES took it; throws when it didn't or the link dropped.
    func write(_ frame: Data) throws
    /// The next notification, or nil after `timeout`. Throws once the link has dropped.
    func nextNotification(timeout: TimeInterval) throws -> Data?
    /// Whether the link dropped within `timeout`, as the BES does to reboot.
    func awaitLinkLost(timeout: TimeInterval) -> Bool
    func close()
}

/// How the channel reaches the link's peripheral.
protocol BesUpdateGatt: AnyObject, Sendable {
    func queueWrite(_ frame: Data)
    func queueSubscription(_ enable: Bool)
    /// The channel closed: the link stops routing to it.
    func release(_ channel: MentraLiveBesUpdateChannel)
}

struct BesUpdateChannelError: Error, LocalizedError, Sendable {
    let message: String
    var errorDescription: String? { message }
}

final class MentraLiveBesUpdateChannel: BesUpdateChannel, @unchecked Sendable {
    private enum Completion {
        case written(Error?)
        case subscribed(Error?)
        case lost
    }

    let maxWriteSize: Int
    private let gatt: BesUpdateGatt
    private let operationTimeout: TimeInterval
    private let condition = NSCondition()
    private var completions: [Completion] = []
    private var notifications: [Data] = []
    private var linkLost = false
    private var subscribed = false
    private var closed = false

    init(gatt: BesUpdateGatt, maxWriteSize: Int, operationTimeout: TimeInterval = 8) {
        self.gatt = gatt
        self.maxWriteSize = maxWriteSize
        self.operationTimeout = operationTimeout
    }

    var isConnected: Bool {
        condition.lock(); defer { condition.unlock() }
        return !linkLost
    }

    /// Subscribes to the BES's notifications.
    func open() throws {
        gatt.queueSubscription(true)
        guard case let .subscribed(error) = try waitFor("enable notifications") else { return }
        if let error {
            throw BesUpdateChannelError(message: "Enabling BES update notifications failed: \(error.localizedDescription)")
        }
        condition.lock(); subscribed = true; condition.unlock()
    }

    func write(_ frame: Data) throws {
        guard frame.count <= maxWriteSize else {
            throw BesUpdateChannelError(message: "A \(frame.count)-byte frame is larger than one write (\(maxWriteSize))")
        }
        guard isConnected else { throw BesUpdateChannelError(message: "The Bluetooth link dropped") }
        gatt.queueWrite(frame)
        if case let .written(error) = try waitFor("write"), let error {
            throw BesUpdateChannelError(message: "The BES refused a write: \(error.localizedDescription)")
        }
    }

    func nextNotification(timeout: TimeInterval) throws -> Data? {
        let deadline = Date().addingTimeInterval(timeout)
        condition.lock()
        defer { condition.unlock() }
        while notifications.isEmpty {
            if !condition.wait(until: deadline) { return nil }
        }
        let next = notifications.removeFirst()
        if next.isEmpty { throw BesUpdateChannelError(message: "The Bluetooth link dropped") }
        return next
    }

    func awaitLinkLost(timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        condition.lock()
        defer { condition.unlock() }
        while !linkLost {
            if !condition.wait(until: deadline) { return linkLost }
        }
        return true
    }

    func close() {
        condition.lock()
        let first = !closed
        closed = true
        let release = subscribed && !linkLost
        condition.unlock()
        guard first else { return }
        // The link outlives the update: hand the BES's update datapath back.
        if release {
            gatt.queueSubscription(false)
            _ = try? waitFor("release notifications", timeout: 3)
        }
        gatt.release(self)
    }

    private func waitFor(_ step: String, timeout: TimeInterval? = nil) throws -> Completion {
        let deadline = Date().addingTimeInterval(timeout ?? operationTimeout)
        condition.lock()
        defer { condition.unlock() }
        while completions.isEmpty {
            if !condition.wait(until: deadline) { throw BesUpdateChannelError(message: "Timed out: \(step)") }
        }
        let result = completions.removeFirst()
        if case .lost = result { throw BesUpdateChannelError(message: "The Bluetooth link dropped during \(step)") }
        return result
    }

    private func push(_ completion: Completion) {
        condition.lock()
        completions.append(completion)
        condition.broadcast()
        condition.unlock()
    }

    // The link's side, from its CoreBluetooth callbacks.

    func onWritten(_ error: Error?) {
        push(.written(error))
    }

    func onSubscribed(_ error: Error?) {
        push(.subscribed(error))
    }

    func onNotification(_ value: Data) {
        guard !value.isEmpty else { return }
        condition.lock()
        notifications.append(value)
        condition.broadcast()
        condition.unlock()
    }

    func onLinkLost() {
        condition.lock()
        defer { condition.unlock() }
        if linkLost { return }
        linkLost = true
        completions.append(.lost)
        notifications.append(Data())
        condition.broadcast()
    }
}
