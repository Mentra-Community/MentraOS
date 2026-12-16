import Foundation

/// How incident logs relayed over BLE are named, owned and posted to Core.
enum MentraLiveIncidentPolicy {
    /// Longer than the glasses' bounded relay of one report (BES logs, two file transfers, the
    /// phone POST), so an unreleased name cannot be reused while its report is in flight.
    static let relayOwnershipSeconds: TimeInterval = 600

    static func isRelayFileName(_ fileName: String) -> Bool {
        guard fileName.count == 16, let first = fileName.first, first == "B" || first == "L" else { return false }
        return fileName.dropFirst().allSatisfy { ("a" ... "z").contains($0) || ("0" ... "9").contains($0) || $0 == "_" }
    }

    /// The 16-character relay file name: the prefix and 15 characters of the report id.
    static func bleFileBase(incidentId: String, prefix: Character) -> String {
        var compact = incidentId.replacingOccurrences(of: "-", with: "").lowercased()
        if compact.count < 15 {
            compact += String(repeating: "0", count: 15 - compact.count)
        }
        return String(prefix) + String(compact.prefix(15))
    }

    /// The signed-in Core's URL without its trailing slashes, or nil when there is none.
    static func normalizedCoreBase(_ apiBaseUrl: String?) -> String? {
        var base = (apiBaseUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !base.isEmpty else { return nil }
        while base.hasSuffix("/") {
            base = String(base.dropLast())
        }
        return base
    }

    /// Who a Core access token speaks for, or nil if it isn't a readable token.
    static func coreTokenOwner(_ token: String) -> String? {
        let parts = token.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var payload = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let data = Data(base64Encoded: payload),
              let claims = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return nil }
        return "\(claims["iss"] as? String ?? "")|\(claims["sub"] as? String ?? "")"
    }

    /// Cloud will refuse these bytes every time: missing report, invalid, conflicting or oversized body.
    static func isPermanentRejection(_ status: Int?) -> Bool {
        guard let status else { return false }
        return [400, 404, 409, 410, 413, 422].contains(status)
    }

    /// The file a held BES log is saved under, with anything unsafe in the report id replaced.
    static func heldBesFileName(_ incidentId: String) -> String {
        let safe = incidentId.map { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" || $0 == "_" ? $0 : "_" }
        return String(safe) + ".json"
    }

    /// Where a report's artifacts are posted on its Core.
    static func artifactURL(apiBaseUrl: String, incidentId: String) -> URL? {
        guard var components = URLComponents(string: apiBaseUrl) else { return nil }
        let basePath = components.path.hasSuffix("/")
            ? String(components.path.dropLast())
            : components.path
        components.path = basePath + "/api/client/reports/\(incidentId)/artifacts"
        return components.url
    }
}
