import ExpoModulesCore
import MSAL

public final class MentraEntraAuthModule: Module {
    private var application: MSALPublicClientApplication?
    private var applicationKey: String?

    public func definition() -> ModuleDefinition {
        Name("MentraEntraAuth")

        AsyncFunction("getAccount") { (configuration: [String: String], promise: Promise) in
            do {
                let app = try self.getApplication(configuration)
                try promise.resolve(self.singleAccount(app).map(self.accountMap))
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }

        AsyncFunction("signIn") {
            (configuration: [String: String], scopes: [String], hints: [String: String]?, promise: Promise) in
            do {
                let app = try self.getApplication(configuration)
                guard let viewController = self.appContext?.utilities?.currentViewController() else {
                    promise.reject("ENTRA_NO_VIEW_CONTROLLER", "No foreground view controller is available")
                    return
                }
                let webParameters = MSALWebviewParameters(authPresentationViewController: viewController)
                let parameters = MSALInteractiveTokenParameters(scopes: scopes, webviewParameters: webParameters)
                // The work email typed fills Microsoft's page in; its domain sends a federated company straight on
                // to its own sign-in. They only route the request: the account is whoever signs in.
                if let loginHint = hints?["loginHint"], !loginHint.isEmpty {
                    parameters.loginHint = loginHint
                }
                if let domainHint = hints?["domainHint"], !domainHint.isEmpty {
                    parameters.extraQueryParameters = ["domain_hint": domainHint]
                }
                app.acquireToken(with: parameters) { result, error in
                    if let account = result?.account {
                        do {
                            try self.removeOtherAccounts(app, keeping: account)
                        } catch {
                            promise.reject("ENTRA_CACHE_ERROR", error.localizedDescription)
                            return
                        }
                    }
                    self.resolveToken(result: result, error: error, promise: promise)
                }
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }
        .runOnQueue(.main)

        AsyncFunction("acquireToken") {
            (configuration: [String: String], scopes: [String], forceRefresh: Bool?, promise: Promise) in
            do {
                let app = try self.getApplication(configuration)
                guard let account = try self.singleAccount(app) else {
                    promise.reject("ENTRA_NO_ACCOUNT", "No Microsoft account is signed in")
                    return
                }
                let parameters = MSALSilentTokenParameters(scopes: scopes, account: account)
                parameters.forceRefresh = forceRefresh ?? false
                app.acquireTokenSilent(with: parameters) { result, error in
                    self.resolveToken(result: result, error: error, promise: promise)
                }
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }

        // What the company's device management set for sign-in, in the managed app configuration; empty when none.
        AsyncFunction("getManagedSignInConfiguration") { () -> [String: Any] in
            let managed = UserDefaults.standard.dictionary(forKey: "com.apple.configuration.managed") ?? [:]
            var configuration: [String: Any] = [:]
            if let workEmail = managed["workEmail"] as? String, !workEmail.isEmpty {
                configuration["workEmail"] = workEmail
            }
            if let address = managed["organizationAddress"] as? String, !address.isEmpty {
                configuration["organizationAddress"] = address
            }
            if let hide = managed["hidePersonalSignIn"] as? Bool {
                configuration["hidePersonalSignIn"] = hide
            }
            return configuration
        }

        AsyncFunction("signOut") { (configuration: [String: String], promise: Promise) in
            do {
                let app = try self.getApplication(configuration)
                for account in try app.allAccounts() {
                    try app.remove(account)
                }
                promise.resolve(nil)
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }
    }

    /// The workspace auth contract is intentionally single-account. Refuse an
    /// ambiguous cache instead of silently choosing another employee.
    private func singleAccount(_ app: MSALPublicClientApplication) throws -> MSALAccount? {
        let accounts = try app.allAccounts()
        guard accounts.count <= 1 else {
            throw NSError(domain: "MentraEntraAuth", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Multiple Microsoft accounts are cached; sign in again to select the workspace account",
            ])
        }
        return accounts.first
    }

    private func removeOtherAccounts(_ app: MSALPublicClientApplication, keeping selected: MSALAccount) throws {
        for account in try app.allAccounts() where account.identifier != selected.identifier {
            try app.remove(account)
        }
    }

    private func getApplication(_ configuration: [String: String]) throws -> MSALPublicClientApplication {
        guard let clientId = configuration["clientId"], !clientId.isEmpty,
              let authorityUrl = configuration["authorityUrl"], let url = URL(string: authorityUrl)
        else {
            throw NSError(domain: "MentraEntraAuth", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "clientId and authorityUrl are required",
            ])
        }
        let bundleIdentifier = Bundle.main.bundleIdentifier ?? "com.mentra.mentra"
        let key = "\(clientId)|\(authorityUrl)|\(bundleIdentifier)"
        if let application, applicationKey == key {
            return application
        }
        let authority = try MSALAADAuthority(url: url)
        let redirectUri = "msauth.\(bundleIdentifier)://auth"
        let config = MSALPublicClientApplicationConfig(
            clientId: clientId,
            redirectUri: redirectUri,
            authority: authority
        )
        let created = try MSALPublicClientApplication(configuration: config)
        application = created
        applicationKey = key
        return created
    }

    private func resolveToken(result: MSALResult?, error: Error?, promise: Promise) {
        if let error = error as NSError?, error.domain == MSALErrorDomain, error.code == MSALError.userCanceled.rawValue {
            promise.reject("ENTRA_CANCELLED", "Microsoft sign-in was cancelled")
            return
        }
        if let error = error as NSError? {
            // MSAL's localized description is generic; Microsoft's own reason is in its user info.
            let description = error.userInfo[MSALErrorDescriptionKey] as? String ?? error.localizedDescription
            // A request Microsoft answers only with the person present (a revoked or expired sign-in, Conditional
            // Access asking again) is ENTRA_INTERACTION_REQUIRED; offline and the like stay ENTRA_ERROR.
            let code = Self.needsConsent(error) ? "ENTRA_CONSENT_REQUIRED"
                : (error.domain == MSALErrorDomain && error.code == MSALError.interactionRequired.rawValue)
                    ? "ENTRA_INTERACTION_REQUIRED" : "ENTRA_ERROR"
            promise.reject(code, description)
            return
        }
        guard let result else {
            promise.reject("ENTRA_EMPTY_RESULT", "Microsoft authentication returned no result")
            return
        }
        var response = accountMap(result.account)
        response["accessToken"] = result.accessToken
        response["expiresAt"] = (result.expiresOn?.timeIntervalSince1970 ?? 0) * 1000
        response["scopes"] = result.scopes
        promise.resolve(response)
    }

    /// Whether the directory hasn't approved the scopes asked for: AADSTS65001 or 65004 (no consent), 90094 or
    /// 90095 (an admin has to approve), or MSAL's `consent_required` suberror.
    private static func needsConsent(_ error: NSError) -> Bool {
        let codes = (error.userInfo[MSALSTSErrorCodesKey] as? [Any] ?? []).map { "\($0)" }
        if codes.contains(where: { ["65001", "65004", "90094", "90095"].contains($0) }) { return true }
        if (error.userInfo[MSALOAuthSubErrorKey] as? String) == "consent_required" { return true }
        let description = error.userInfo[MSALErrorDescriptionKey] as? String ?? ""
        return description.range(of: "AADSTS(65001|65004|90094|90095)\\b", options: .regularExpression) != nil
    }

    private func accountMap(_ account: MSALAccount) -> [String: Any?] {
        let profile = account.tenantProfiles?.first
        let claims = profile?.claims ?? account.accountClaims
        return [
            "accountId": account.identifier ?? "",
            "subject": claims?["oid"] as? String ?? account.identifier ?? "",
            "tenantId": claims?["tid"] as? String ?? profile?.tenantId ?? "",
            "username": account.username,
            "displayName": claims?["name"] as? String,
        ]
    }
}
