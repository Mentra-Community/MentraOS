import Foundation

/// The glasses Wi-Fi service: the one owner of the phone-to-glasses Wi-Fi link.
///
/// Photo fetches, gallery sync, hotspot OTA, Mentra Call, the managed relay, miniapps and the
/// glasses transport hold the link here and use the binding it gives them; none of them sends a
/// hotspot command or joins a network itself. The link is shared: the first holder brings it up
/// (Wi-Fi Direct when eligible, then the existing LAN for outgoing traffic, then the glasses'
/// hotspot), compatible holders get the same binding, and the last
/// release takes it down. A link that is up stays up for `releaseLingerMs` after its last
/// release, and a hold meanwhile takes it as it is.
///
/// The link's own state decides when it is lost: the phone leaves the network, the glasses stop
/// answering on it, or they turn their AP off. Bluetooth dropping alone is no loss: the BES
/// restarting after its update drops Bluetooth while the link and its traffic go on. When the link
/// goes down, holders hear `.lost`; the service asks for the link again once the glasses are back
/// and ready, and holders hear `.restored` with the new binding, however long it
/// took: a held link is wanted until its release. A use with a time limit of its own gives its hold back.
///
/// Its state lives on the main actor. The same logic is in Kotlin (`GlassesWifiService.kt`), and
/// both run `test-cases/glasses-wifi.json`.
@MainActor
public final class GlassesWifiService {
    /// How often an enable is re-sent while a join waits: the glasses stop an AP unused for 120 s.
    public static let joinKeepaliveMs: Int64 = 30000
    /// How many times a waiting join follows the glasses to a hotspot they restarted under another name.
    public static let hotspotRenameRejoins = 5
    /// How long after the last release an enabled report is taken as a late enable to undo (OS-2133).
    public static let lateEnableWindowMs: Int64 = 60000
    /// How long a holder needing the phone's internet waits for the OS to bring it back.
    public static let phoneInternetSettleMs: Int64 = 30000
    /// How long a link that is up stays up after its last release, for a hold that follows at once.
    public static let releaseLingerMs: Int64 = 5000
    /// The code a bring-up fails with when only the hotspot is left and it would take the phone's internet.
    public static let hotspotLeavesNoInternet = "HOTSPOT_LEAVES_NO_INTERNET"
    public static let hotspotLeavesNoInternetMessage =
        "Joining the glasses' hotspot would take this phone's only internet connection"
    /// How long a restore that failed waits before asking again.
    public static let restoreRetryMs: Int64 = 5000
    /// How long after a loss a failed restore is tried that often; then every `restoreLateRetryMs`.
    public static let restoreLateMs: Int64 = 3 * 60000
    public static let restoreLateRetryMs: Int64 = 30000

    private static let sessionRefreshCodes: Set<String> = ["wifi_session_restarted", "wifi_session_changed"]
    private static let noAnswer = "timed out waiting for glasses response|glasses did not answer"

    @MainActor
    fileprivate final class Holder {
        let options: GlassesWifiHoldOptions
        var listeners: [(id: Int, listener: @MainActor (GlassesWifiEvent) -> Void)] = []
        /// Completed when the hold is given back before the link came up for it.
        let cancelled = GlassesWifiDeferred<Void>()
        var waiting: GlassesWifiDeferred<GlassesWifiBinding>?

        init(options: GlassesWifiHoldOptions) {
            self.options = options
        }
    }

    private let platform: GlassesWifiPlatform
    private let clock: GlassesWifiClock
    private let scope = GlassesWifiScope()
    private var otaHotspot = false
    private var holders: [Holder] = []

    private var binding: GlassesWifiBinding?
    // The local binding is usable as soon as we join. Only holders that need the phone's
    // internet share this join's remaining recovery time, including holders arriving later.
    private var internetDeadline: Int64?
    private var internetWait: GlassesWifiJob?
    private var bringingUp: GlassesWifiDeferred<GlassesWifiBinding>?
    private var takingDown: GlassesWifiJob?
    /// The teardown waiting out `releaseLingerMs` after the last release, while it waits.
    private var linger: GlassesWifiJob?
    /// The radio of the link up or coming up.
    private var linkType: GlassesWifiKind?
    private var lostAt: Int64?
    private var releasedAt = Int64.min / 2
    private let commands = GlassesWifiLock()
    private var watching = false
    private var restoreJob: GlassesWifiJob?
    private var upListeners: [(id: Int, listener: @MainActor (GlassesWifiBinding?) -> Void)] = []
    private var failureListeners: [(id: Int, listener: @MainActor (WifiDirectJoinFailure) -> Void)] = []
    private var listenerIds = 0
    /// Only a hotspot release opens the late-enable window.
    private var reclaiming = false

    /// `clock` defaults to the wall clock.
    public init(platform: GlassesWifiPlatform, clock: GlassesWifiClock? = nil) {
        self.platform = platform
        self.clock = clock ?? GlassesWifiSystemClock()
    }

    /// The link as it is now, whoever holds it, or nil when it is down.
    public var link: GlassesWifiBinding? { binding }

    /// Hear the link go up (with its binding) and down (nil), whoever holds it: for the glasses
    /// transport, which carries traffic while the link is up but never keeps it up. A restored link
    /// is heard as down, then up with its new binding. Returns a remover.
    @discardableResult
    public func addLinkListener(_ listener: @escaping @MainActor (GlassesWifiBinding?) -> Void) -> () -> Void {
        let id = nextListenerId()
        upListeners.append((id, listener))
        return { [weak self] in MainActor.assumeIsolated { self?.upListeners.removeAll { $0.id == id } } }
    }

    /// Hear every Wi-Fi Direct join that fails while the link is held, once per failed join, before
    /// the holders' hold fails with the same error. The Mentra engine files one incident report each.
    @discardableResult
    public func addWifiDirectJoinFailureListener(_ listener: @escaping @MainActor (WifiDirectJoinFailure) -> Void) -> () -> Void {
        let id = nextListenerId()
        failureListeners.append((id, listener))
        return { [weak self] in MainActor.assumeIsolated { self?.failureListeners.removeAll { $0.id == id } } }
    }

    /// Stops the service's timers and work, for an SDK that shuts down.
    public func close() {
        scope.cancel()
        for holder in holders { holder.waiting?.complete(.failure(CancellationError())) }
    }

    // MARK: Inputs from the platform

    /// The glasses' Bluetooth connection changed.
    public func onGlassesLink(_ link: GlassesWifiGlassesLink) {
        scope.launch { [self] in
            guard watching else { return }
            if !link.connected {
                // A join still waiting cannot finish without the glasses: end it. A link that is up
                // stays: only its own state ends it.
                if bringingUp != nil { fireLeave() }
            } else if lostAt != nil, link.ready {
                scheduleRestore()
            }
        }
    }

    /// The OS reported the phone's Wi-Fi on. A link lost while it was off is asked for again now; the
    /// restore's retry only covers a report that never comes. iOS doesn't report the phone's Wi-Fi,
    /// so only the shared cases call it here.
    public func onPhoneWifiEnabled() {
        scope.launch { [self] in
            if watching, lostAt != nil { scheduleRestore() }
        }
    }

    /// The phone left the glasses' network without being asked to, or the glasses stopped answering on it.
    public func onNetworkLost(_ reason: String?) {
        scope.launch { [self] in
            if watching { lose(reason ?? "the phone left the glasses network") }
        }
    }

    /// The glasses reported their hotspot's state.
    public func onHotspotReport(_ state: String) {
        scope.launch { [self] in
            if watching, linkType == .hotspot, state != "enabled", bringingUp == nil {
                lose("the glasses turned their hotspot off")
            }
            // A hotspot command can wait in the BLE queue past its caller and reach the glasses after
            // the release (OS-2133): turn off a hotspot that comes up with no holder soon after it. An
            // AP the glasses start on their own, long after any phone use, is left alone.
            if reclaiming, state == "enabled", !held(), clock.now() - releasedAt < Self.lateEnableWindowMs {
                log("An enabled hotspot has no holder after a release; turning it off")
                scope.launch { [self] in
                    do {
                        _ = try await setHotspot(false)
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        log("Could not turn off the late hotspot: \(glassesWifiMessage(error))")
                    }
                }
            }
        }
    }

    // MARK: Holding

    /// Hold the glasses Wi-Fi link, bringing it up if nobody holds it yet. Cancelling the calling
    /// task gives the hold back.
    public func hold(_ options: GlassesWifiHoldOptions) async throws -> GlassesWifiHold {
        let holder = Holder(options: options)
        // LAN authenticates requests to the glasses. It cannot carry a server on the phone.
        if options.purpose == .incomingServer, binding?.kind == .lan {
            guard holders.isEmpty else {
                throw GlassesWifiError(stage: .join, code: "LAN_BUSY", message: "Finish the LAN transfer before starting a phone server")
            }
            startTakeDown()
        }
        // A compatible link waiting out its last release is still up.
        stopLinger()
        if let takingDown { try await takingDown.join() }
        // A hotspot join already under way for another holder passed the internet check without
        // this one: check again for a holder that needs the phone's internet.
        if options.needsPhoneInternet, binding == nil, bringingUp != nil, linkType == .hotspot {
            try await refuseHotspotIfItCutsInternet()
        }
        holders.append(holder)
        watching = true
        let current: GlassesWifiBinding
        do {
            let joined: GlassesWifiBinding
            if let binding {
                joined = binding
            } else {
                joined = try await (bringingUp ?? bringUp(holder)).value()
            }
            if options.needsPhoneInternet {
                watchInternet()
                current = try await ready(holder)
            } else {
                current = joined
            }
        } catch {
            // A cancelled hold settles at once, whatever the link is doing; giving it back stops the
            // bring-up when nobody else wants the link. Not awaited: the teardown waits for the
            // bring-up to settle, and the next hold waits for it. Started here, so the holder is gone
            // before the bring-up looks again.
            _ = release(holder)
            holder.cancelled.complete()
            throw error
        }
        log("\(options.consumer) holds the link (\(holders.count) holder(s)) over \(current.kind.rawValue)")
        return Hold(service: self, holder: holder, first: current)
    }

    /// Hold the link only if it is up now (someone else brought it up): for a use that is just as well
    /// served over Bluetooth, like a file fetch, and must not bring the link up itself. Nil when it
    /// is down, coming up or going down.
    public func holdIfUp(_ consumer: String) async throws -> GlassesWifiHold? {
        if (holders.isEmpty && linger == nil) || binding == nil || lostAt != nil || bringingUp != nil || takingDown != nil {
            return nil
        }
        return try await hold(GlassesWifiHoldOptions(consumer: consumer))
    }

    /// An initial hold and later ready calls all end on restore, release or SDK shutdown.
    private func ready(_ holder: Holder) async throws -> GlassesWifiBinding {
        guard !scope.closed, holders.contains(where: { $0 === holder }) else { throw CancellationError() }
        if let binding, !holder.options.needsPhoneInternet || internetDeadline == nil { return binding }
        let wait = holder.waiting ?? GlassesWifiDeferred<GlassesWifiBinding>()
        holder.waiting = wait
        return try await wait.value()
    }

    private final class Hold: GlassesWifiHold {
        private weak var service: GlassesWifiService?
        private let holder: Holder
        private let first: GlassesWifiBinding
        private var released: GlassesWifiJob?

        init(service: GlassesWifiService, holder: Holder, first: GlassesWifiBinding) {
            self.service = service
            self.holder = holder
            self.first = first
        }

        var binding: GlassesWifiBinding { service?.binding ?? first }

        @discardableResult
        func addListener(_ listener: @escaping @MainActor (GlassesWifiEvent) -> Void) -> () -> Void {
            let id = service?.nextListenerId() ?? 0
            holder.listeners.append((id, listener))
            return { [holder] in MainActor.assumeIsolated { holder.listeners.removeAll { $0.id == id } } }
        }

        func ready() async throws -> GlassesWifiBinding {
            guard let service else { throw CancellationError() }
            return try await service.ready(holder)
        }

        func release() async {
            if released == nil {
                released = service?.release(holder) ?? GlassesWifiJob.finished()
            }
            try? await released?.join()
        }
    }

    // MARK: Bringing the link up

    private func purpose() -> GlassesWifiPurpose {
        holders.contains { $0.options.purpose == .incomingServer } ? .incomingServer : .outgoingClient
    }

    private func bringUp(_ first: Holder?) -> GlassesWifiDeferred<GlassesWifiBinding> {
        let attempt = GlassesWifiDeferred<GlassesWifiBinding>()
        bringingUp = attempt
        scope.launch { [self] in
            let result: Result<GlassesWifiBinding, Error>
            do {
                result = try .success(await bringUpSteps(first))
            } catch {
                result = .failure(error)
            }
            if bringingUp === attempt { bringingUp = nil }
            attempt.complete(result)
        }
        if scope.closed {
            if bringingUp === attempt { bringingUp = nil }
            attempt.complete(.failure(CancellationError()))
        }
        return attempt
    }

    private func bringUpSteps(_ first: Holder?) async throws -> GlassesWifiBinding {
        let report: @MainActor (String) -> Void = { line in first?.options.report?(line) }
        // Checked here, once for every holder: a holder that never asked would get the hotspot for want of it.
        // Android's permission: iOS asks for Local Network access during the join, so its platform says yes.
        guard await platform.wifiPermissionGranted() else {
            throw GlassesWifiError(
                stage: .join, code: "WIFI_PERMISSION_DENIED",
                message: "Nearby devices permission is required to join the glasses' Wi-Fi"
            )
        }
        // With the phone's Wi-Fi off it can join neither network. Asking the glasses for their
        // hotspot anyway only takes them off their own Wi-Fi, for as long as a restore keeps asking.
        guard await platform.phoneWifiEnabled() else {
            throw GlassesWifiError(
                stage: .join, code: "SOFTAP_WIFI_DISABLED",
                message: "Phone Wi-Fi is off; turn it on before joining the glasses' Wi-Fi"
            )
        }
        let choice = await platform.chooseLink()
        log("Link selection: \(choice.reason)")
        let hadInternet = await platform.phoneHasInternet()
        let joined = try await connect(choice.kind, first, report)
        try assertWanted()
        let wasLost = lostAt != nil
        internetDeadline = hadInternet && joined.kind != .lan ? clock.now() + Self.phoneInternetSettleMs : nil
        setBinding(joined)
        lostAt = nil
        if wasLost {
            notify(.restored(joined)) { !$0.options.needsPhoneInternet || internetDeadline == nil }
            watchInternet()
        }
        return joined
    }

    /// Refuses the hotspot when joining it would leave this phone with no internet.
    private func refuseHotspotIfItCutsInternet() async throws {
        guard await platform.hotspotLeavesNoInternet() else { return }
        log("the hotspot would leave this phone with no internet; not joining it")
        throw GlassesWifiError(
            stage: .join, code: Self.hotspotLeavesNoInternet, message: Self.hotspotLeavesNoInternetMessage
        )
    }

    private func connect(_ preferred: GlassesWifiKind, _ first: Holder?,
                         _ report: @escaping @MainActor (String) -> Void) async throws -> GlassesWifiBinding {
        if preferred == .wifiDirect {
            linkType = .wifiDirect
            do {
                return try await joinWifiDirect(report)
            } catch let error as GlassesWifiError where error.code == "WIFI_DIRECT_UNAVAILABLE" {
                try await fireLeave().value()
            }
        }
        try assertWanted()
        if purpose() == .outgoingClient {
            linkType = .lan
            let lan: GlassesWifiBinding?
            do {
                lan = try await platform.tryLan(purpose: .outgoingClient)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                throw GlassesWifiError.of(.join, error)
            }
            if let lan {
                // An incoming holder may have arrived while the probe was in flight.
                if purpose() == .outgoingClient { return lan }
                try await fireLeave().value()
            }
        }
        try assertWanted()
        // Checked here, where every route reaches the hotspot (Wi-Fi Direct that turned out unavailable
        // included), for the holders there now: a call or a cloud stream can't go on without the
        // phone's internet, and on a phone (or a Mac) with no cellular, joining the hotspot takes it
        // all, so refuse rather than cut it.
        if holders.contains(where: { $0.options.needsPhoneInternet }) { try await refuseHotspotIfItCutsInternet() }
        linkType = .hotspot
        return try await joinHotspot(first, report)
    }

    /// A restored link and a first hold use the same readiness event. Loss cancels the old watch.
    private func watchInternet() {
        guard let until = internetDeadline, let joined = binding, internetWait == nil,
              holders.contains(where: { $0.options.needsPhoneInternet }) else { return }
        internetWait = scope.launch { [self] in
            let remaining = until - clock.now()
            if remaining > 0, !(await platform.phoneHasInternet()) {
                for holder in holders where holder.options.needsPhoneInternet {
                    holder.options.report?("Waiting for this phone's own internet")
                }
                let online = await platform.awaitPhoneInternet(timeoutMs: remaining)
                try Task.checkCancellation()
                let line = online ? "This phone has its own internet" : "This phone has no internet beside the glasses' Wi-Fi"
                for holder in holders where holder.options.needsPhoneInternet { holder.options.report?(line) }
            }
            try Task.checkCancellation()
            internetDeadline = nil
            notify(.restored(joined)) { $0.options.needsPhoneInternet }
        }
    }

    private func joinHotspot(_ first: Holder?, _ report: @escaping @MainActor (String) -> Void) async throws -> GlassesWifiBinding {
        let status: GlassesWifiHotspot
        do {
            status = try await enableHotspot(report)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw GlassesWifiError.of(.enable, error)
        }
        try assertWanted()
        try await beforeJoin(first, status.ssid ?? "")
        try assertWanted()
        do {
            return try await joinWithRetry(status, first, report)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw GlassesWifiError.of(.join, error)
        }
    }

    /// The join asks the glasses for their group over Bluetooth and joins it, with no prompt.
    private func joinWifiDirect(_ report: @MainActor (String) -> Void) async throws -> GlassesWifiBinding {
        try assertWanted()
        func fail(_ cause: Error) -> GlassesWifiError {
            let error = GlassesWifiError.of(.join, cause)
            // A join given up because nobody wants the link any more is no failure.
            if !holders.isEmpty { failed(error) }
            return error
        }
        let joined: GlassesWifiDirectJoin
        do {
            joined = try await platform.joinWifiDirect(purpose: purpose())
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw fail(error)
        }
        guard let gateway = joined.gateway, !gateway.isEmpty else {
            throw fail(GlassesWifiFailure("The glasses reported no group address"))
        }
        report("Joined the glasses' Wi-Fi Direct group \(joined.ssid)")
        // A group has no password the consumers need: the phone joined it with the one the glasses sent.
        return GlassesWifiBinding(ssid: joined.ssid, password: "", gateway: gateway, phoneIpv4: joined.localAddress,
                                  frequency: nil, kind: .wifiDirect)
    }

    /// One hotspot command at a time, re-sent once when a restarting ASG dropped it. ASG answers a
    /// same-state command with its current status, so a re-send never cycles the AP.
    private func setHotspot(_ enabled: Bool) async throws -> GlassesWifiHotspot {
        try await commands.withLock {
            if enabled { otaHotspot = holders.contains { $0.options.consumer == "hotspot-ota" } }
            do {
                return try await platform.setHotspot(enabled: enabled, forOta: otaHotspot)
            } catch let error as GlassesWifiCodedError where Self.sessionRefreshCodes.contains(error.code) {
                try await clock.sleep(ms: 500)
                return try await platform.setHotspot(enabled: enabled, forOta: otaHotspot)
            }
        }
    }

    private func enableHotspot(_ report: @MainActor (String) -> Void) async throws -> GlassesWifiHotspot {
        var status: GlassesWifiHotspot
        do {
            status = try await setHotspot(true)
        } catch {
            // An unanswered enable may still land: ask again rather than turn it off.
            if error is CancellationError || glassesWifiMessage(error).range(
                of: Self.noAnswer, options: [.regularExpression, .caseInsensitive]
            ) == nil {
                throw error
            }
            report("Glasses did not answer; asking again")
            status = try await setHotspot(true)
        }
        if !status.enabled {
            // A start racing the previous stop reports disabled: turn it off and start again once.
            report("Glasses hotspot did not start; turning it off and trying again")
            do {
                _ = try await setHotspot(false)
            } catch is CancellationError {
                throw CancellationError()
            } catch {}
            try await clock.sleep(ms: 1000)
            status = try await setHotspot(true)
        }
        guard status.enabled, !(status.password ?? "").isEmpty else {
            throw GlassesWifiFailure("The glasses hotspot did not start (state=\(status.state))")
        }
        report("Glasses report hotspot \(status.ssid ?? "") enabled")
        return status
    }

    private func joinWithRetry(_ status: GlassesWifiHotspot, _ first: Holder?, _ report: @MainActor (String) -> Void) async throws
        -> GlassesWifiBinding
    {
        do {
            return try await join(status, first)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            // Leaving the phone's previous Wi-Fi can make the first join fail as Unavailable.
            // Cycle the AP and join again from an idle radio.
            guard "\(codeOf(error) ?? "nil") \(glassesWifiMessage(error))".contains("SOFTAP_UNAVAILABLE") else { throw error }
            if holders.isEmpty { throw error }
            report("Phone couldn't join; cycling the glasses hotspot and trying again")
            _ = try await setHotspot(false)
            let again = try await enableHotspot(report)
            return try await join(again, first)
        }
    }

    /// The first holder's step before the join, such as gallery's one-time explanation. It belongs to
    /// that holder: once it gives the hold back, the bring-up stops waiting for it and goes on for anyone else.
    private func beforeJoin(_ first: Holder?, _ ssid: String) async throws {
        guard let first, let step = first.options.beforeJoin else { return }
        if first.cancelled.isCompleted { return }
        let running = scope.async { try await step(ssid) }
        let either = GlassesWifiDeferred<Void>()
        running.onComplete { either.complete($0) }
        first.cancelled.onComplete { _ in either.complete() }
        do {
            try await either.value()
        } catch {
            if error is CancellationError, Task.isCancelled { throw error }
            if !first.cancelled.isCompleted { throw error }
        }
    }

    /// A bring-up nobody holds any more stops before it starts a join, which has no time limit.
    private func assertWanted() throws {
        if holders.isEmpty { throw GlassesWifiCancelled() }
    }

    private final class Moved {
        var to: GlassesWifiHotspot?
        var leaving: GlassesWifiDeferred<Void>?
    }

    private func join(_ status: GlassesWifiHotspot, _ first: Holder?) async throws -> GlassesWifiBinding {
        var current = status
        var rejoin = 0
        while true {
            try assertWanted()
            // The glasses' hotspot under another name: the join waiting for the old one can never land.
            let moved = Moved()
            let joined = current
            // The join has no time limit, so a person can take their time with the phone's prompt. Keep
            // the AP up meanwhile: a repeated enable restarts the glasses' idle clock, and its answer
            // says whether the AP is still the one being joined.
            let keepAlive = scope.launch { [self] in
                while true {
                    try await clock.sleep(ms: Self.joinKeepaliveMs)
                    scope.launch { [self] in
                        do {
                            let now = try await setHotspot(true)
                            if !now.enabled {
                                fireLeave()
                            } else if moved.to == nil, let ssid = now.ssid, !ssid.isEmpty, let password = now.password,
                                      !password.isEmpty, ssid != joined.ssid || password != joined.password
                            {
                                log("The glasses hotspot is now \(ssid), not \(joined.ssid ?? ""): joining it")
                                moved.to = now
                                moved.leaving = fireLeave()
                            }
                        } catch is CancellationError {
                            throw CancellationError()
                        } catch {
                            log("Keeping the hotspot up during the join failed: \(glassesWifiMessage(error))")
                        }
                    }
                }
            }
            var phoneIpv4: String?
            do {
                defer { keepAlive.cancel() }
                phoneIpv4 = try await platform.joinHotspot(
                    ssid: current.ssid ?? "",
                    password: current.password ?? "",
                    gateway: current.localIp,
                    frequency: current.frequency,
                    purpose: purpose()
                ) { answer in first?.options.onPermissionRequired?(answer) }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                if moved.to == nil || rejoin >= Self.hotspotRenameRejoins { throw error }
            }
            guard let renamed = moved.to else {
                return GlassesWifiBinding(
                    ssid: current.ssid ?? "", password: current.password ?? "", gateway: current.localIp ?? "",
                    phoneIpv4: phoneIpv4, frequency: current.frequency, kind: .hotspot
                )
            }
            // Joined the old name just as it went, or the join was stopped: leave it and join the new one.
            try await moved.leaving?.value()
            if rejoin >= Self.hotspotRenameRejoins {
                throw GlassesWifiFailure("The glasses hotspot kept changing its name (now \(renamed.ssid ?? ""))")
            }
            current = renamed
            rejoin += 1
        }
    }

    // MARK: Giving the link back

    /// Removes the holder now; returns the work its release started, for a caller that waits for it.
    fileprivate func release(_ holder: Holder) -> GlassesWifiJob {
        guard let index = holders.firstIndex(where: { $0 === holder }) else { return .finished() }
        holders.remove(at: index)
        holder.waiting?.complete(.failure(CancellationError()))
        log("\(holder.options.consumer) released the link (\(holders.count) left)")
        if !holders.contains(where: { $0.options.needsPhoneInternet }) {
            internetWait?.cancel()
            internetWait = nil
        }
        if !holders.isEmpty { return .finished() }
        // A link that is up waits a little before it goes down. One still coming up or lost
        // goes down now: giving it back is what stops a bring-up nobody wants any more.
        if binding != nil, bringingUp == nil, lostAt == nil {
            linger = scope.launch { [self] in
                try await clock.sleep(ms: Self.releaseLingerMs)
                linger = nil
                if holders.isEmpty { startTakeDown() }
            }
            return .finished()
        }
        return startTakeDown()
    }

    @discardableResult
    private func startTakeDown() -> GlassesWifiJob {
        stopLinger()
        if let takingDown { return takingDown }
        // The steps before the first wait run now, as Kotlin's undispatched start does.
        unwatch()
        let attempt = bringingUp
        if attempt != nil { fireLeave() }
        let job = scope.launch { [self] in try await takeDown(after: attempt) }
        if !job.isCompleted {
            takingDown = job
            job.done.onComplete { [weak self, weak job] _ in
                guard let self, let job else { return }
                MainActor.assumeIsolated { if self.takingDown === job { self.takingDown = nil } }
            }
        }
        return job
    }

    private func stopLinger() {
        linger?.cancel()
        linger = nil
    }

    private func takeDown(after attempt: GlassesWifiDeferred<GlassesWifiBinding>?) async throws {
        if let attempt { _ = try? await attempt.value() }
        setBinding(nil)
        lostAt = nil
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            platform.leave { [self] error in
                if let error { log("Leaving the glasses network failed: \(glassesWifiMessage(error))") }
                done.resume()
            }
        }
        // Leaving the Wi-Fi Direct group above also told the glasses to remove it, and a bring-up
        // that stopped before choosing a radio asked the glasses for nothing.
        let down = linkType
        linkType = nil
        guard down == .hotspot else { return }
        reclaiming = true
        releasedAt = clock.now()
        // Glasses away now get their AP turned off on return, by the late-hotspot watch, or by their idle stop.
        guard platform.glassesLink().connected else { return }
        for _ in 0 ..< 2 {
            let status: GlassesWifiHotspot?
            do {
                status = try await setHotspot(false)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                status = nil
            }
            if status?.state == "disabled" { return }
            // A just-replaced ASG can drop the first command while its command path settles.
            try await clock.sleep(ms: 500)
        }
        log("The glasses did not confirm their hotspot is off")
    }

    // MARK: Losing and restoring the link

    private func notify(_ event: GlassesWifiEvent, include: (Holder) -> Bool = { _ in true }) {
        for holder in holders where include(holder) {
            if case let .restored(binding) = event {
                holder.waiting?.complete(.success(binding))
                holder.waiting = nil
            }
            for entry in holder.listeners {
                entry.listener(event)
            }
        }
    }

    private func lose(_ reason: String) {
        // Lost while waiting out its last release: nobody is left to restore it for.
        if linger != nil, holders.isEmpty {
            log("The link went down after its last release: \(reason)")
            startTakeDown()
            return
        }
        guard binding != nil, !holders.isEmpty else { return }
        log("The link went down: \(reason)")
        setBinding(nil)
        lostAt = clock.now()
        fireLeave()
        notify(.lost(reason: reason))
        scheduleRestore()
    }

    /// Ask for the link again once the glasses are ready, until it is back or released.
    private func scheduleRestore(_ delayMs: Int64 = 0) {
        restoreJob?.cancel()
        restoreJob = scope.launch { [self] in
            try await clock.sleep(ms: delayMs)
            restoreJob = nil
            try await restore()
        }
    }

    private func restore() async throws {
        guard binding == nil, bringingUp == nil, !holders.isEmpty, let since = lostAt else { return }
        guard platform.glassesLink().ready else { return } // the connection watch calls again
        do {
            _ = try await bringUp(nil).value()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            log("Bringing the link back failed; trying again: \(glassesWifiMessage(error))")
            scheduleRestore(clock.now() - since < Self.restoreLateMs ? Self.restoreRetryMs : Self.restoreLateRetryMs)
        }
    }

    private func unwatch() {
        watching = false
        restoreJob?.cancel()
        restoreJob = nil
    }

    /// Whether anyone holds the link now.
    private func held() -> Bool {
        !holders.isEmpty || takingDown != nil || linger != nil
    }

    /// The link's binding; whoever listens hears it go up and down.
    private func setBinding(_ next: GlassesWifiBinding?) {
        if next == nil {
            internetWait?.cancel()
            internetWait = nil
            internetDeadline = nil
        }
        let changed = (binding == nil) != (next == nil)
        binding = next
        guard changed else { return }
        for entry in upListeners {
            entry.listener(next)
        }
    }

    private func failed(_ error: GlassesWifiError) {
        let failure = WifiDirectJoinFailure(error: error, consumers: holders.map(\.options.consumer))
        for entry in failureListeners {
            entry.listener(failure)
        }
    }

    /// Leave the glasses' network now, without waiting for it.
    @discardableResult
    private func fireLeave() -> GlassesWifiDeferred<Void> {
        let done = GlassesWifiDeferred<Void>()
        platform.leave { [weak self] error in
            if let error { self?.log("Leaving the glasses network failed: \(glassesWifiMessage(error))") }
            done.complete()
        }
        return done
    }

    private func codeOf(_ error: Error) -> String? {
        (error as? GlassesWifiCodedError)?.code ?? (error as? GlassesWifiError)?.code
    }

    fileprivate func nextListenerId() -> Int {
        listenerIds += 1
        return listenerIds
    }

    private func log(_ message: String) {
        Bridge.log("GlassesWifi: \(message)")
    }
}
