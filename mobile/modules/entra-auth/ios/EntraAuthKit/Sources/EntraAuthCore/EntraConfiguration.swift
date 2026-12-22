import Foundation

/// The Microsoft app registration the deployment's manifest names, and the directory it signs in to.
struct EntraConfiguration: Codable, Equatable {
    let clientId: String
    let authorityUrl: String

    init(clientId: String, authorityUrl: String) {
        self.clientId = clientId
        self.authorityUrl = authorityUrl
    }

    /// From JavaScript's `{clientId, authorityUrl}`; nil when either is missing.
    init?(_ values: [String: String]) {
        guard let clientId = values["clientId"], !clientId.isEmpty,
              let authorityUrl = values["authorityUrl"], !authorityUrl.isEmpty
        else { return nil }
        self.init(clientId: clientId, authorityUrl: authorityUrl)
    }
}
