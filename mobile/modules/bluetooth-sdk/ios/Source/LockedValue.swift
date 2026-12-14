import Foundation

/// A value read and written from several threads.
final class LockedValue<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T

    init(_ value: T) {
        self.value = value
    }

    /// The value now.
    func get() -> T {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    /// Sets `next`, returning the value before.
    @discardableResult
    func swap(_ next: T) -> T {
        lock.lock()
        defer { lock.unlock() }
        let before = value
        value = next
        return before
    }
}
