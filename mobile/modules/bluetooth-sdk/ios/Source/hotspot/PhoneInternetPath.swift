import Foundation
import Network

/// The phone's own internet, as the OS reports its default path.
///
/// Joining the glasses' hotspot takes the phone's one Wi-Fi radio, and that network has no
/// internet: iOS keeps another interface (cellular, wired) as the default route when it has one.
/// So while the phone is on the glasses' Wi-Fi, it has internet when the default path is satisfied
/// over another interface; otherwise, when the default path is satisfied at all.
/// The serial monitor queue owns all mutable state, including registration and cancellation.
final class PhoneInternetPath: @unchecked Sendable {
    static let shared = PhoneInternetPath()

    private let queue = DispatchQueue(label: "com.mentra.bluetoothsdk.phone-internet")
    private let monitor = NWPathMonitor()
    // Queue only.
    private var path: NWPath?
    private var waiters: [UUID: (NWPath?) -> Void] = [:]

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in self?.update(path) }
        monitor.start(queue: queue)
    }

    /// Whether the phone has internet now. `onGlassesWifi`: the phone's Wi-Fi is the glasses'.
    func hasInternet(onGlassesWifi: Bool) -> Bool {
        queue.sync { path.map { Self.internet($0, onGlassesWifi: onGlassesWifi) } ?? false }
    }

    /// Whether the phone would still have internet with its Wi-Fi taken: it has none now (nothing to
    /// lose), or cellular or a cable is there to carry it. A VPN's tunnel (`.other`) rides the Wi-Fi
    /// and doesn't count. Before the OS has reported a path, that isn't known: no.
    func keepsInternetOffWifi() -> Bool {
        queue.sync {
            guard let path else { return false }
            guard path.status == .satisfied else { return true }
            return path.availableInterfaces.contains { $0.type == .cellular || $0.type == .wiredEthernet }
        }
    }

    /// A nil path ends just this wait on timeout or cancellation. All completions run on the
    /// monitor queue, so an old join cannot resume its continuation twice.
    func waitForInternet(onGlassesWifi: Bool, timeoutMs: Int) async -> Bool {
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                queue.async { [self] in
                    waiters[id] = { [self] path in
                        let online = path.map { Self.internet($0, onGlassesWifi: onGlassesWifi) } ?? false
                        if let path, !online,
                           !onGlassesWifi || path.availableInterfaces.contains(where: { $0.type != .wifi && $0.type != .loopback }) {
                            return
                        }
                        waiters[id] = nil
                        continuation.resume(returning: online)
                    }
                    if let path { waiters[id]?(path) }
                    queue.asyncAfter(deadline: .now() + .milliseconds(max(0, timeoutMs))) { self.waiters[id]?(nil) }
                }
                // Also handle cancellation that ran before the registration was queued.
                if Task.isCancelled { queue.async { self.waiters[id]?(nil) } }
            }
        } onCancel: {
            self.queue.async { self.waiters[id]?(nil) }
        }
    }

    private func update(_ path: NWPath) {
        self.path = path
        for check in waiters.values { check(path) }
    }

    private static func internet(_ path: NWPath, onGlassesWifi: Bool) -> Bool {
        guard path.status == .satisfied else { return false }
        guard onGlassesWifi else { return true }
        guard let primary = path.availableInterfaces.first else { return false }
        return primary.type != .wifi && primary.type != .loopback
    }
}
