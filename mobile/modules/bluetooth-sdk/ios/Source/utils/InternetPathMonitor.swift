import Foundation
import Network

/// What about the phone's internet path matters to connections already open on it: whether
/// there is one, which interface carries it, which interfaces exist, and its cost flags.
/// Everything else a path update carries (DNS servers, gateways) is ignored.
struct InternetPathSummary: Equatable, CustomStringConvertible {
    var satisfied: Bool
    /// The interface iOS prefers for internet ("wifi", "cellular", "wired", "loopback", "other"), or "none".
    var primary: String
    /// Every available interface type, sorted and without repeats.
    var available: [String]
    var expensive: Bool
    var constrained: Bool

    init(satisfied: Bool, primary: String, available: [String], expensive: Bool, constrained: Bool) {
        self.satisfied = satisfied
        self.primary = primary
        self.available = Array(Set(available)).sorted()
        self.expensive = expensive
        self.constrained = constrained
    }

    init(path: NWPath) {
        let satisfied = path.status == .satisfied
        self.init(
            satisfied: satisfied,
            primary: satisfied ? path.availableInterfaces.first.map { Self.name($0.type) } ?? "none" : "none",
            available: path.availableInterfaces.map { Self.name($0.type) },
            expensive: path.isExpensive,
            constrained: path.isConstrained
        )
    }

    static func name(_ type: NWInterface.InterfaceType) -> String {
        switch type {
        case .wifi: return "wifi"
        case .cellular: return "cellular"
        case .wiredEthernet: return "wired"
        case .loopback: return "loopback"
        case .other: return "other"
        @unknown default: return "other"
        }
    }

    var description: String {
        "\(satisfied ? "satisfied" : "unsatisfied") primary=\(primary) " +
            "available=\(available.isEmpty ? "none" : available.joined(separator: ",")) " +
            "expensive=\(expensive) constrained=\(constrained)"
    }
}

/// The process's one watch on the phone's default internet path.
///
/// A connection opened on a path the phone has since left can sit dead without ever failing:
/// joining the glasses' hotspot (no internet, so iOS keeps cellular as the default route) drops
/// internet for a moment, and the cloud WebSocket and the speech downloader's pooled connections
/// then wait for timeouts tens of seconds long. When the path changes in a way that matters
/// (`InternetPathSummary`), this resets the speech downloader's connections and tells JavaScript,
/// whose cloud client replaces its WebSocket. A burst of updates is settled for `debounce` first,
/// so one join is one reconnect; a burst that ends where it started still counts, because the
/// connections died during it.
final class InternetPathMonitor {
    static let shared = InternetPathMonitor { old, new, updates in
        let from = old.description
        let to = new.description
        guard new.satisfied else {
            // Nothing can reconnect now; the update that brings internet back is the next change.
            Bridge.log("NETWORK_PATH \(from) -> \(to) (\(updates) updates); no internet, nothing to reconnect")
            return
        }
        Bridge.log("NETWORK_PATH \(from) -> \(to) (\(updates) updates); resetting speech connections, reconnecting cloud")
        PcmUrlLoader.shared.resetConnections(reason: "network path changed")
        Bridge.sendTypedMessage("network_path_changed", body: ["from": from, "to": to])
    }

    static let defaultDebounce: TimeInterval = 0.4

    let queue = DispatchQueue(label: "com.mentra.internet-path")
    private let debounce: TimeInterval
    private let onChange: (InternetPathSummary, InternetPathSummary, Int) -> Void
    private var monitor: NWPathMonitor?

    // Queue only.
    /// The path the last change was reported for (or the first one seen).
    private var settled: InternetPathSummary?
    private var latest: InternetPathSummary?
    /// Updates that differed from the one before them since `settled`.
    private var updates = 0
    private var pending: DispatchWorkItem?

    init(
        debounce: TimeInterval = InternetPathMonitor.defaultDebounce,
        onChange: @escaping (_ old: InternetPathSummary, _ new: InternetPathSummary, _ updates: Int) -> Void
    ) {
        self.debounce = debounce
        self.onChange = onChange
    }

    /// Start watching. Idempotent; the first path seen is the baseline, not a change.
    func start() {
        queue.async {
            guard self.monitor == nil else { return }
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] path in
                self?.observe(InternetPathSummary(path: path))
            }
            self.monitor = monitor
            monitor.start(queue: self.queue)
        }
    }

    /// One path update. Queue only; tests call it on `queue`.
    func observe(_ summary: InternetPathSummary) {
        guard let previous = latest else {
            latest = summary
            settled = summary
            Bridge.log("NETWORK_PATH initial \(summary)")
            return
        }
        guard summary != previous else { return }
        latest = summary
        updates += 1
        pending?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.settle() }
        pending = item
        queue.asyncAfter(deadline: .now() + debounce, execute: item)
    }

    private func settle() {
        pending = nil
        guard let old = settled, let new = latest, updates > 0 else { return }
        let count = updates
        settled = new
        updates = 0
        onChange(old, new, count)
    }
}
