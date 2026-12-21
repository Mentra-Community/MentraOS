import Foundation
import Network

/// The phone's own internet, as the OS reports its default path.
///
/// Joining the glasses' hotspot takes the phone's one Wi-Fi radio, and that network has no
/// internet: iOS keeps another interface (cellular, wired) as the default route when it has one.
/// So while the phone is on the glasses' Wi-Fi, it has internet when the default path is satisfied
/// over another interface; otherwise, when the default path is satisfied at all.
final class PhoneInternetPath {
    static let shared = PhoneInternetPath()

    private let queue = DispatchQueue(label: "com.mentra.bluetoothsdk.phone-internet")
    private let monitor = NWPathMonitor()
    // Queue only.
    private var path: NWPath?
    private var waiters: [UUID: (NWPath) -> Bool] = [:]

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

    /// Calls `done` once the phone has internet, or with false after `timeoutMs`, or at once when
    /// nothing but the glasses' Wi-Fi is left to carry it.
    func waitForInternet(onGlassesWifi: Bool, timeoutMs: Int, done: @escaping (Bool) -> Void) {
        queue.async {
            let id = UUID()
            var finished = false
            let finish = { (internet: Bool) in
                guard !finished else { return }
                finished = true
                self.waiters[id] = nil
                done(internet)
            }
            let check = { (path: NWPath) -> Bool in
                if Self.internet(path, onGlassesWifi: onGlassesWifi) {
                    finish(true)
                    return true
                }
                if onGlassesWifi, !path.availableInterfaces.contains(where: { $0.type != .wifi && $0.type != .loopback }) {
                    finish(false)
                    return true
                }
                return false
            }
            if let path = self.path, check(path) { return }
            self.waiters[id] = check
            self.queue.asyncAfter(deadline: .now() + .milliseconds(max(0, timeoutMs))) { finish(false) }
        }
    }

    private func update(_ path: NWPath) {
        self.path = path
        for (id, check) in waiters where check(path) {
            waiters[id] = nil
        }
    }

    private static func internet(_ path: NWPath, onGlassesWifi: Bool) -> Bool {
        guard path.status == .satisfied else { return false }
        guard onGlassesWifi else { return true }
        guard let primary = path.availableInterfaces.first else { return false }
        return primary.type != .wifi && primary.type != .loopback
    }
}
