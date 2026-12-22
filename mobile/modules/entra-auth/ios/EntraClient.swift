import MSAL

/// MSAL's public client for a deployment's Microsoft app.
enum EntraClient {
    /// The redirect URI MSAL and Intune's SDK both use, registered for each of the app's bundle IDs.
    static var redirectUri: String { "msauth.\(Bundle.main.bundleIdentifier ?? "com.mentra.mentra")://auth" }

    static func create(_ configuration: EntraConfiguration) throws -> MSALPublicClientApplication {
        guard let url = URL(string: configuration.authorityUrl) else {
            throw NSError(domain: "MentraEntraAuth", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "authorityUrl isn't a URL",
            ])
        }
        let config = try MSALPublicClientApplicationConfig(
            clientId: configuration.clientId,
            redirectUri: redirectUri,
            authority: MSALAADAuthority(url: url)
        )
        // Tells Microsoft the app can take app protection, so Conditional Access's "Require app protection policy"
        // answers with remediation instead of refusing the app outright.
        if Intune.available { config.clientApplicationCapabilities = ["protapp"] }
        return try MSALPublicClientApplication(configuration: config)
    }

    static func removeAccounts(_ app: MSALPublicClientApplication) throws {
        for account in try app.allAccounts() { try app.remove(account) }
    }
}
