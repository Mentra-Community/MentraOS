import Foundation

/// How Mentra Live's glasses_ready, sid and sr_hrt messages move the link's readiness.
enum MentraLiveReadiness {
    enum GlassesReadyAdmission: Equatable {
        /// A glasses_ready queued by the link just left for a pairing window.
        case stalePairingPause
        /// It repeats an exchange the glasses process already reset for, or one the pending
        /// exchange superseded.
        case repeated(readyId: String)
        /// A new wire session. `answersPendingExchange`: it echoes the phone_ready the phone waits on.
        case accept(answersPendingExchange: Bool)
    }

    /// A glasses_ready that echoes a readyId answers a phone_ready exchange. The answer to the
    /// exchange the phone is waiting on, and any answer from a glasses process other than the
    /// one this link last handled (an asg restart resets for every exchange it first sees),
    /// followed a transport reset. Any other answer repeats an exchange that process already
    /// reset for, or one superseded by the pending exchange, whose answer is still to come.
    /// Readiness counts only on a live GATT while pairing is paused. Empty ids are no ids.
    static func glassesReadyAdmission(
        pairingPaused: Bool,
        hasConnectedPeripheral: Bool,
        readyId: String?,
        sid: String?,
        pendingReadyId: String?,
        readyGlassesSessionId: String?
    ) -> GlassesReadyAdmission {
        if pairingPaused && !hasConnectedPeripheral {
            return .stalePairingPause
        }
        if let readyId, readyId != pendingReadyId, sid == readyGlassesSessionId {
            return .repeated(readyId: readyId)
        }
        return .accept(answersPendingExchange: readyId != nil && readyId == pendingReadyId)
    }

    enum SessionIdChange: Equatable {
        /// No sid (pre-sid glasses build), or the one already recorded.
        case none
        /// The first sid of a fresh BLE session before readiness completes: the normal
        /// pairing/readiness flow is already running, so just record it.
        case record(sid: String)
        /// The glasses process restarted under a live link: record it and re-run readiness.
        case restarted(previous: String?, sid: String)
    }

    /// Tri-state by design (retro-compat with pre-sid glasses builds): no `sid` = legacy glasses,
    /// nothing to do; a sid appearing on an established session (upgrade OTA from a pre-sid
    /// build) or differing from the recorded one = restart; the same sid = nothing.
    static func sessionIdChange(
        sid: String?,
        previous: String?,
        readinessCompletedThisBleSession: Bool
    ) -> SessionIdChange {
        guard let sid, !sid.isEmpty, sid != previous else { return .none }
        if previous == nil, !readinessCompletedThisBleSession {
            return .record(sid: sid)
        }
        return .restarted(previous: previous, sid: sid)
    }

    enum HeartbeatAction: Equatable {
        /// The SOC is booting and the battery is too low to pair: report that and nothing else.
        case batteryTooLowToPair
        /// The SOC is booting.
        case socBooting(batteryLevel: Int?)
        /// The SOC is ready; `sendPhoneReady` when this link has not booted yet, so that every
        /// later heartbeat does not restart readiness.
        case socReady(batteryLevel: Int?, sendPhoneReady: Bool)
        /// No readiness news.
        case batteryOnly(batteryLevel: Int?)
    }

    /// What one sr_hrt heartbeat means: `ready` is 0 while the SOC boots and 1 once it runs.
    /// A battery level of 0 is no reading.
    static func heartbeatAction(ready: Int, percentage: Int, fullyBooted: Bool) -> HeartbeatAction {
        let batteryLevel = percentage > 0 ? percentage : nil
        switch ready {
        case 0:
            if let batteryLevel, batteryLevel <= 20 { return .batteryTooLowToPair }
            return .socBooting(batteryLevel: batteryLevel)
        case 1:
            return .socReady(batteryLevel: batteryLevel, sendPhoneReady: !fullyBooted)
        default:
            return .batteryOnly(batteryLevel: batteryLevel)
        }
    }
}
