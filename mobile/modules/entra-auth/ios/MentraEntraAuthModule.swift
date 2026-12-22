import ExpoModulesCore
import MSAL

public final class MentraEntraAuthModule: Module {
    private var application: MSALPublicClientApplication?
    private var applicationConfiguration: EntraConfiguration?

    public func definition() -> ModuleDefinition {
        Name("MentraEntraAuth")

        AsyncFunction("getAccount") { (values: [String: String], promise: Promise) in
            do {
                let (configuration, app) = try self.client(values)
                let account = try self.singleAccount(app)
                // Covers an account signed in before the SDK was built in; Intune ignores one it already has.
                if let account { Intune.register(account, configuration: configuration) }
                promise.resolve(account.map(self.accountMap))
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }

        AsyncFunction("signIn") {
            (values: [String: String], scopes: [String], hints: [String: String]?, promise: Promise) in
            do {
                let (configuration, app) = try self.client(values)
                self.acquireInteractive(app, configuration, scopes: scopes, hints: hints, promise: promise)
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }
        .runOnQueue(.main)

        AsyncFunction("acquireToken") {
            (values: [String: String], scopes: [String], forceRefresh: Bool?, promise: Promise) in
            do {
                let (configuration, app) = try self.client(values)
                guard let account = try self.singleAccount(app) else {
                    promise.reject("ENTRA_NO_ACCOUNT", "No Microsoft account is signed in")
                    return
                }
                self.acquireSilent(
                    app, configuration, account: account, scopes: scopes, forceRefresh: forceRefresh ?? false,
                    promise: promise
                )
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

        // Off the main thread, where Expo runs it: Intune waits for a token to unenroll the account.
        AsyncFunction("signOut") { (values: [String: String], promise: Promise) in
            do {
                let (_, app) = try self.client(values)
                try SignOutFlow.run(
                    currentAccount: { try self.singleAccount(app) },
                    // Intune unenrolls the account and, if it was managed, wipes the app's data.
                    unenroll: Intune.unenroll,
                    signOut: { try EntraClient.removeAccounts(app) },
                    warn: { message, error in
                        NSLog("MentraEntraAuth: %@: %@ %d", message, (error as NSError).domain, (error as NSError).code)
                    }
                )
                promise.resolve(nil)
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }

        // Intune app protection for the signed-in Microsoft account: whether the SDK is in this build, whether the
        // company manages the app for the account, and its enrollment. Company Portal is Android's.
        AsyncFunction("getAppProtection") { (values: [String: String], promise: Promise) in
            do {
                let account = Intune.available ? try self.singleAccount(self.client(values).1) : nil
                let protection: [String: Any?] = [
                    "sdk": Intune.available,
                    "managed": account.map(Intune.isManaged) ?? false,
                    "enrollment": account.flatMap(Intune.enrollment),
                    "companyPortal": false,
                ]
                promise.resolve(protection)
            } catch {
                promise.reject("ENTRA_ERROR", error.localizedDescription)
            }
        }

        // "Save copies of org data": false when the company's policy keeps work data out of the photo library.
        AsyncFunction("isSaveToPhotoLibraryAllowed") { () -> Bool in Intune.isSaveToPhotoLibraryAllowed() }

        // "Open data into org documents": false when the company's policy keeps files from `files` (the file picker) or
        // `camera` out of the app.
        AsyncFunction("isOpenFromAllowed") { (location: String) -> Bool in Intune.isOpenFromAllowed(location) }

        // Microsoft's message for a save or an open the policy blocked.
        AsyncFunction("showSharingBlockedDialog") { Intune.showSharingBlockedMessage() }
            .runOnQueue(.main)
    }

    /// Microsoft's sign-in page or its broker. On the main thread.
    private func acquireInteractive(
        _ app: MSALPublicClientApplication, _ configuration: EntraConfiguration, scopes: [String],
        hints: [String: String]?, promise: Promise, remediated: Bool = false
    ) {
        guard let viewController = appContext?.utilities?.currentViewController() else {
            promise.reject("ENTRA_NO_VIEW_CONTROLLER", "No foreground view controller is available")
            return
        }
        let webParameters = MSALWebviewParameters(authPresentationViewController: viewController)
        // Intune's SDK blocks the system's browser sheets in a managed app, which MSAL uses by default.
        if Intune.available { webParameters.webviewType = .wkWebView }
        let parameters = MSALInteractiveTokenParameters(scopes: scopes, webviewParameters: webParameters)
        // The work email typed fills Microsoft's page in; its domain sends a federated company straight on
        // to its own sign-in. They only route the request: the account is whoever signs in.
        if let loginHint = hints?["loginHint"], !loginHint.isEmpty {
            parameters.loginHint = loginHint
        }
        if let domainHint = hints?["domainHint"], !domainHint.isEmpty {
            parameters.extraQueryParameters = ["domain_hint": domainHint]
        }
        // `prompt: login` asks for the password again even when the account is signed in, to confirm it's the
        // person.
        if hints?["prompt"] == "login" {
            parameters.promptType = .login
        }
        app.acquireToken(with: parameters) { result, error in
            if let account = result?.account {
                do {
                    try self.removeOtherAccounts(app, keeping: account)
                } catch {
                    promise.reject("ENTRA_CACHE_ERROR", error.localizedDescription)
                    return
                }
                Intune.register(account, configuration: configuration)
            }
            // Conditional Access wants the app managed first. Once Intune has enrolled it, the token comes silently,
            // or, when the refused sign-in left no account in MSAL's cache, by asking Microsoft once more.
            if !remediated, let error = error as NSError?, Intune.remediate(
                error, configuration: configuration, silent: false,
                done: self.afterRemediation(error, promise: promise) {
                    if let account = try? self.singleAccount(app) {
                        Intune.register(account, configuration: configuration)
                        self.acquireSilent(
                            app, configuration, account: account, scopes: scopes, promise: promise, remediated: true
                        )
                    } else {
                        self.acquireInteractive(
                            app, configuration, scopes: scopes, hints: hints, promise: promise, remediated: true
                        )
                    }
                }
            ) { return }
            self.resolveToken(result: result, error: error, promise: promise)
        }
    }

    private func acquireSilent(
        _ app: MSALPublicClientApplication, _ configuration: EntraConfiguration, account: MSALAccount,
        scopes: [String], forceRefresh: Bool = false, promise: Promise, remediated: Bool = false
    ) {
        let parameters = MSALSilentTokenParameters(scopes: scopes, account: account)
        parameters.forceRefresh = forceRefresh
        app.acquireTokenSilent(with: parameters) { result, error in
            if !remediated, let error = error as NSError?, Intune.remediate(
                error, configuration: configuration, silent: true,
                done: self.afterRemediation(error, promise: promise) {
                    self.acquireSilent(
                        app, configuration, account: account, scopes: scopes, forceRefresh: forceRefresh,
                        promise: promise, remediated: true
                    )
                }
            ) { return }
            self.resolveToken(result: result, error: error, promise: promise)
        }
    }

    /// Intune's answer to a remediation: retry on the main thread once the app is compliant, or Microsoft's reason.
    private func afterRemediation(
        _ error: NSError, promise: Promise, retry: @escaping () -> Void
    ) -> (String?) -> Void {
        { reason in
            guard let reason else {
                DispatchQueue.main.async(execute: retry)
                return
            }
            promise.reject(Self.appProtectionRequired, reason.isEmpty ? error.localizedDescription : reason)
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

    /// The configuration JavaScript passed and its MSAL client, created once.
    private func client(_ values: [String: String]) throws -> (EntraConfiguration, MSALPublicClientApplication) {
        guard let configuration = EntraConfiguration(values) else {
            throw NSError(domain: "MentraEntraAuth", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "clientId and authorityUrl are required",
            ])
        }
        if let application, applicationConfiguration == configuration { return (configuration, application) }
        let created = try EntraClient.create(configuration)
        application = created
        applicationConfiguration = configuration
        return (configuration, created)
    }

    private func resolveToken(result: MSALResult?, error: Error?, promise: Promise) {
        if let error = error as NSError?, error.domain == MSALErrorDomain, error.code == MSALError.userCanceled.rawValue {
            promise.reject("ENTRA_CANCELLED", "Microsoft sign-in was cancelled")
            return
        }
        if let error = error as NSError? {
            // MSAL's localized description is generic; Microsoft's own reason is in its user info.
            let description = error.userInfo[MSALErrorDescriptionKey] as? String ?? error.localizedDescription
            promise.reject(Self.rejection(error), description)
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

    /// Conditional Access requires app protection and the app isn't compliant, or can't be: a build without the SDK.
    private static let appProtectionRequired = "ENTRA_APP_PROTECTION_REQUIRED"

    private static func rejection(_ error: NSError) -> String {
        if error.domain == MSALErrorDomain, error.code == MSALError.serverProtectionPoliciesRequired.rawValue {
            return appProtectionRequired
        }
        if needsConsent(error) { return "ENTRA_CONSENT_REQUIRED" }
        // A request Microsoft answers only with the person present (a revoked or expired sign-in, Conditional Access
        // asking again); offline and the like stay ENTRA_ERROR.
        if error.domain == MSALErrorDomain, error.code == MSALError.interactionRequired.rawValue {
            return "ENTRA_INTERACTION_REQUIRED"
        }
        return "ENTRA_ERROR"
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
