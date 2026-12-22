import AzureCommunicationCalling
import Foundation

/// One Teams user being rung into a call that is already up, until they join or don't. Session queue only.
final class AddedTeamsUser {
    private let participant: RemoteParticipant
    private let complete: (Result<[String: Any], Error>) -> Void
    private var wasListed = false
    private(set) var settled = false

    init(_ participant: RemoteParticipant, complete: @escaping (Result<[String: Any], Error>) -> Void) {
        self.participant = participant
        self.complete = complete
    }

    /// Where they are now, given the raw IDs of everyone the call lists. ACS can drop them without a last state event.
    func refresh(listed: Set<String>) {
        guard !settled else { return }
        let gone = !listed.contains(participant.identifier.rawId)
        if !gone { wasListed = true }
        if participant.state == .connected {
            settle(.success(["joined": true]))
        } else if participant.state == .disconnected || (wasListed && gone) {
            let reason = participant.callEndReason
            settle(.success([
                "joined": false,
                "endReason_code": Int(reason.code),
                "endReason_subcode": Int(reason.subcode),
            ]))
        }
    }

    /// The call ended, or the wearer left, before they answered.
    func callEnded() {
        settle(.failure(AcsMeetingError("The call ended")))
    }

    private func settle(_ result: Result<[String: Any], Error>) {
        guard !settled else { return }
        settled = true
        complete(result)
    }
}

/// The chat ID ACS wants before it turns a one-to-one Teams call into a group call, as `groupCallThreadId` in
/// AddedTeamsUser.kt: the call's own when it has a chat, else one that names no chat, which Teams takes.
func groupCallThreadId(existing: String?) -> String {
    if let existing, existing.hasSuffix("@thread.v2") { return existing }
    return "19:\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())@thread.v2"
}
