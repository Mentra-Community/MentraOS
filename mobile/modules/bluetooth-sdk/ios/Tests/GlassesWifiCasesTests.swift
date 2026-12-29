@testable import MentraBluetoothSDK
import XCTest

/// Runs test-cases/glasses-wifi.json, the cases the Kotlin port runs too (GlassesWifiCasesTest).
@MainActor
final class GlassesWifiCasesTests: XCTestCase {
    /// Virtual time: sleeps wait until `advance` reaches them.
    @MainActor
    private final class VirtualClock: GlassesWifiClock {
        private struct Sleeper {
            let id: Int
            let due: Int64
            let continuation: CheckedContinuation<Void, Error>
        }

        private(set) var time: Int64 = 0
        private var sleepers: [Sleeper] = []
        private var nextId = 0

        func now() -> Int64 { time }

        func sleep(ms: Int64) async throws {
            // As Kotlin's delay(0): no wait, only a cancellation check.
            guard ms > 0 else { return try Task.checkCancellation() }
            nextId += 1
            let id = nextId
            let due = time + max(0, ms)
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    if Task.isCancelled {
                        continuation.resume(throwing: CancellationError())
                    } else {
                        sleepers.append(Sleeper(id: id, due: due, continuation: continuation))
                    }
                }
            } onCancel: {
                Task { @MainActor in self.cancel(id) }
            }
        }

        private func cancel(_ id: Int) {
            guard let index = sleepers.firstIndex(where: { $0.id == id }) else { return }
            sleepers.remove(at: index).continuation.resume(throwing: CancellationError())
        }

        /// Runs every task that can run now.
        func runCurrent() async {
            for _ in 0 ..< 100 { await Task.yield() }
        }

        /// Moves time on by `ms`, waking each sleep due by then in order, and runs what follows each.
        func advance(_ ms: Int64) async {
            let target = time + ms
            while true {
                await runCurrent()
                guard let next = sleepers.enumerated()
                    .filter({ $0.element.due <= target })
                    .min(by: { ($0.element.due, $0.element.id) < ($1.element.due, $1.element.id) })
                else { break }
                sleepers.remove(at: next.offset)
                time = next.element.due
                next.element.continuation.resume()
            }
            time = target
            await runCurrent()
        }
    }

    @MainActor
    private final class FakePlatform: GlassesWifiPlatform {
        var permission = true
        var phoneWifi = true
        var wifiDirect = false
        var internetBefore = true
        var internetAfter = true
        var internetPending = false
        var pendingInternet: [GlassesWifiDeferred<Bool>] = []
        var hotspotCutsInternet = false
        var link = GlassesWifiGlassesLink(connected: true, ready: true)
        var calls: [String] = []
        var hotspotScript: [Any] = []
        var joinScript: [Any] = []
        var lanScript: [Any] = []
        var directScript: [Any] = []
        var pendingHotspots: [GlassesWifiDeferred<GlassesWifiHotspot>] = []
        var pendingJoins: [GlassesWifiDeferred<String?>] = []
        private var joins = 0

        func wifiPermissionGranted() async -> Bool { permission }
        func phoneWifiEnabled() async -> Bool { phoneWifi }
        func chooseLink() async -> GlassesWifiLinkChoice {
            GlassesWifiLinkChoice(kind: wifiDirect ? .wifiDirect : .hotspot, reason: "test")
        }

        func resetInternet(_ online: Bool) {
            joins = 0
            internetBefore = online
        }

        func phoneHasInternet() async -> Bool { joins == 0 ? internetBefore : false }

        func hotspotLeavesNoInternet() async -> Bool { hotspotCutsInternet }

        func awaitPhoneInternet(timeoutMs: Int64) async -> Bool {
            calls.append(timeoutMs == 30000 ? "await internet" : "await internet \(timeoutMs)")
            guard internetPending else { return internetAfter }
            let pending = GlassesWifiDeferred<Bool>()
            pendingInternet.append(pending)
            return (try? await pending.value()) ?? false
        }

        func setHotspot(enabled: Bool, forOta: Bool) async throws -> GlassesWifiHotspot {
            calls.append(enabled ? "hotspot on" : "hotspot off")
            guard !hotspotScript.isEmpty else { return hotspot(enabled ? "enabled" : "disabled") }
            let answer = hotspotScript.removeFirst()
            if answer as? String == "pending" {
                let pending = GlassesWifiDeferred<GlassesWifiHotspot>()
                pendingHotspots.append(pending)
                return try await pending.value()
            }
            if let failure = failure(answer) { throw failure }
            return hotspot(answer)
        }

        func joinHotspot(ssid: String, password _: String, gateway _: String?, frequency _: Int?,
                         purpose: GlassesWifiPurpose, onPermissionRequired _: @escaping @MainActor (String) -> Void) async throws -> String?
        {
            joins += 1
            calls.append("join \(ssid)" + (purpose == .incomingServer ? " incoming" : ""))
            guard !joinScript.isEmpty else { return "192.168.43.20" }
            let answer = joinScript.removeFirst()
            if answer as? String == "pending" {
                let pending = GlassesWifiDeferred<String?>()
                pendingJoins.append(pending)
                return try await pending.value()
            }
            if let failure = failure(answer) { throw failure }
            return answer as? String
        }

        func tryLan(purpose: GlassesWifiPurpose) async throws -> GlassesWifiBinding? {
            guard !lanScript.isEmpty else { return nil }
            calls.append("probe lan")
            let answer = lanScript.removeFirst()
            if let failure = failure(answer) { throw failure }
            var result = answer as? String
            if result == "pending" {
                let pending = GlassesWifiDeferred<String?>()
                pendingJoins.append(pending)
                result = try await pending.value()
            }
            if result == "unavailable" { return nil }
            XCTAssertEqual(result, "ready")
            XCTAssertEqual(purpose, .outgoingClient)
            return GlassesWifiBinding(ssid: "LAN", password: "", gateway: "session.invalid", phoneIpv4: "10.0.0.20", kind: .lan)
        }

        func joinWifiDirect(purpose _: GlassesWifiPurpose) async throws -> GlassesWifiDirectJoin {
            joins += 1
            calls.append("join direct")
            if !directScript.isEmpty, let failure = failure(directScript.removeFirst()) { throw failure }
            return GlassesWifiDirectJoin(ssid: "DIRECT-ML-abcd", localAddress: "192.168.43.50", gateway: "192.168.43.1")
        }

        func leave(_ done: @escaping @MainActor (Error?) -> Void) {
            calls.append("leave")
            let stopped = pendingJoins
            pendingJoins = []
            for join in stopped { join.complete(.failure(GlassesWifiFailure("join stopped"))) }
            done(nil)
        }

        func glassesLink() -> GlassesWifiGlassesLink { link }

        func hotspot(_ answer: Any) -> GlassesWifiHotspot {
            if answer as? String == "enabled" {
                return GlassesWifiHotspot(state: "enabled", ssid: "MentraLive_abc123", password: "pw", localIp: "192.168.43.1")
            }
            if answer as? String == "disabled" { return GlassesWifiHotspot(state: "disabled") }
            guard let object = answer as? [String: Any] else { fatalError("Unknown hotspot answer \(answer)") }
            func text(_ key: String) -> String? { (object[key] as? String).flatMap { $0.isEmpty ? nil : $0 } }
            return GlassesWifiHotspot(state: object["state"] as! String, ssid: text("ssid"), password: text("password"),
                                      localIp: text("localIp") ?? "192.168.43.1")
        }

        private func failure(_ answer: Any) -> Error? {
            guard let object = answer as? [String: Any], let message = object["error"] as? String else { return nil }
            if let code = object["code"] as? String { return GlassesWifiCodedError(code: code, message: message) }
            return GlassesWifiFailure(message)
        }
    }

    @MainActor
    private final class Held {
        var state = "pending"
        var hold: GlassesWifiHold?
        var task: Task<Void, Never>?
        var events: [String] = []
        var beforeJoin: GlassesWifiDeferred<Void>?

        func describe() -> String {
            guard let binding = hold?.binding else { return state }
            return "held \(binding.ssid) \(binding.phoneIpv4 ?? "-")"
        }
    }

    func testSharedCases() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("test-cases/glasses-wifi.json"))
        let file = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let cases = try XCTUnwrap(file["cases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for testCase in cases {
            await run(testCase)
        }
    }

    private func describe(_ event: GlassesWifiEvent) -> String {
        switch event {
        case let .lost(reason): return "lost \(reason)"
        case let .restored(binding): return "restored \(binding.ssid) \(binding.phoneIpv4 ?? "-")"
        }
    }

    private func run(_ testCase: [String: Any]) async {
        let name = testCase["name"] as! String
        let clock = VirtualClock()
        let fake = FakePlatform()
        let service = GlassesWifiService(platform: fake, clock: clock)
        var edges: [String] = []
        var failures: [String] = []
        var holds: [String: Held] = [:]
        var readies: [String: String] = [:]
        service.addLinkListener { link in edges.append(link.map { "up \($0.ssid)" } ?? "down") }
        service.addWifiDirectJoinFailureListener { failure in
            failures.append("\(failure.error.code ?? "-") for \(failure.consumers.joined(separator: ","))")
        }

        func held(_ record: Held, _ hold: GlassesWifiHold?) {
            guard let hold else {
                record.state = "none"
                return
            }
            record.hold = hold
            hold.addListener { [weak self] event in
                guard let self else { return }
                record.events.append(self.describe(event))
            }
        }

        let steps = testCase["steps"] as! [[String: Any]]
        for (index, step) in steps.enumerated() {
            let place = "\(name), step \(index + 1)"
            if let set = step["set"] as? [String: Bool] {
                for (key, value) in set {
                    switch key {
                    case "wifiDirect": fake.wifiDirect = value
                    case "permission": fake.permission = value
                    case "phoneWifi": fake.phoneWifi = value
                    case "internetBefore": fake.internetBefore = value
                    case "internetPending": fake.internetPending = value
                    case "resetInternet": fake.resetInternet(value)
                    case "internetAfter": fake.internetAfter = value
                    case "hotspotCutsInternet": fake.hotspotCutsInternet = value
                    default: XCTFail("\(place): unknown setting \(key)")
                    }
                }
            } else if let answers = step["hotspotAnswers"] as? [Any] {
                fake.hotspotScript += answers
            } else if let answers = step["joinAnswers"] as? [Any] {
                fake.joinScript += answers
            } else if let answers = step["lanAnswers"] as? [Any] {
                fake.lanScript += answers
            } else if let answers = step["directJoinAnswers"] as? [Any] {
                fake.directScript += answers
            } else if let answer = step["answer"] as? String {
                switch answer {
                case "internet": fake.pendingInternet.removeFirst().complete(.success(step["value"] as! Bool))
                case "hotspot": fake.pendingHotspots.removeFirst().complete(.success(fake.hotspot(step["value"]!)))
                case "join": fake.pendingJoins.removeFirst().complete(.success(step["value"] as? String))
                default: XCTFail("\(place): unknown answer")
                }
            } else if let consumer = step["hold"] as? String {
                let record = Held()
                holds[consumer] = record
                var beforeJoin: (@MainActor (String) async throws -> Void)?
                if step["beforeJoin"] as? String == "pending" {
                    beforeJoin = { ssid in
                        fake.calls.append("beforeJoin \(consumer) \(ssid)")
                        let finish = GlassesWifiDeferred<Void>()
                        record.beforeJoin = finish
                        try await finish.value()
                    }
                }
                let options = GlassesWifiHoldOptions(
                    consumer: consumer,
                    purpose: .fromWire(step["purpose"] as? String),
                    beforeJoin: beforeJoin,
                    needsPhoneInternet: step["needsPhoneInternet"] as? Bool ?? false
                )
                record.task = Task { @MainActor in
                    do {
                        held(record, try await service.hold(options))
                    } catch is CancellationError {
                        record.state = "cancelled"
                    } catch let error as GlassesWifiError {
                        record.state = "failed \(error.stage.rawValue) \(error.code ?? "-"): \(error.message)"
                    } catch {
                        record.state = "failed: \(glassesWifiMessage(error))"
                    }
                }
            } else if let consumer = step["holdIfUp"] as? String {
                let record = Held()
                holds[consumer] = record
                Task { @MainActor in held(record, try? await service.holdIfUp(consumer)) }
            } else if let finish = step["finish"] as? String {
                let consumer = finish.replacingOccurrences(of: "beforeJoin ", with: "")
                let deferred = holds[consumer]!.beforeJoin!
                if let error = step["error"] as? String {
                    deferred.complete(.failure(GlassesWifiFailure(error)))
                } else {
                    deferred.complete()
                }
            } else if step["close"] as? Bool == true {
                service.close()
            } else if let consumer = step["cancel"] as? String {
                holds[consumer]!.task!.cancel()
            } else if let consumer = step["release"] as? String {
                let hold = holds[consumer]!.hold!
                Task { @MainActor in await hold.release() }
            } else if let consumer = step["ready"] as? String {
                let hold = holds[consumer]!.hold!
                readies[consumer] = "waiting"
                Task { @MainActor in
                    do {
                        let binding = try await hold.ready()
                        readies[consumer] = "ready \(binding.ssid) \(binding.phoneIpv4 ?? "-")"
                    } catch {
                        readies[consumer] = "failed: \(glassesWifiMessage(error))"
                    }
                }
            } else if let state = step["glasses"] as? String {
                switch state {
                case "ready": fake.link = GlassesWifiGlassesLink(connected: true, ready: true)
                case "connected": fake.link = GlassesWifiGlassesLink(connected: true, ready: false)
                case "disconnected": fake.link = GlassesWifiGlassesLink(connected: false, ready: false)
                default: XCTFail("\(place): unknown glasses state \(state)")
                }
                service.onGlassesLink(fake.link)
            } else if step.keys.contains("networkLost") {
                service.onNetworkLost(step["networkLost"] as? String)
            } else if let report = step["phoneWifi"] as? String {
                XCTAssertEqual(report, "on", "\(place): unknown phoneWifi report")
                fake.phoneWifi = true
                service.onPhoneWifiEnabled()
            } else if let state = step["hotspotReport"] as? String {
                service.onHotspotReport(state)
            } else if let ms = step["advance"] as? Int {
                await clock.advance(Int64(ms))
            } else if let expect = step["expect"] as? [String: Any] {
                if let calls = expect["calls"] as? [String] { XCTAssertEqual(fake.calls, calls, "\(place): calls") }
                if let expected = expect["edges"] as? [String] { XCTAssertEqual(edges, expected, "\(place): edges") }
                if let expected = expect["failures"] as? [String] { XCTAssertEqual(failures, expected, "\(place): failures") }
                if let events = expect["events"] as? [String: [String]] {
                    for (holder, expected) in events {
                        XCTAssertEqual(holds[holder]?.events, expected, "\(place): \(holder) events")
                    }
                }
                if let expected = expect["holds"] as? [String: String] {
                    for (holder, state) in expected {
                        XCTAssertEqual(holds[holder]?.describe(), state, "\(place): \(holder)")
                    }
                }
                if let expected = expect["readies"] as? [String: String] {
                    for (holder, state) in expected {
                        XCTAssertEqual(readies[holder], state, "\(place): \(holder) ready")
                    }
                }
                if let kind = expect["kind"] as? String { XCTAssertEqual(service.link?.kind.rawValue, kind, "\(place): kind") }
                if let expected = expect["link"] as? String {
                    XCTAssertEqual(service.link.map { "up \($0.ssid)" } ?? "down", expected, "\(place): link")
                }
                fake.calls.removeAll()
                edges.removeAll()
                failures.removeAll()
                for record in holds.values { record.events.removeAll() }
            } else {
                XCTFail("\(place): unknown step \(step)")
            }
            // Everything due by now runs: an advance runs what falls due at its end too.
            await clock.runCurrent()
        }
        service.close()
        await clock.runCurrent()
    }
}
