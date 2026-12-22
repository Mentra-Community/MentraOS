import IntuneMAMSwift
import MSAL
import os

/// Microsoft's Intune App SDK (app protection, in single-identity mode). The SDK lies dormant until a work account
/// signs in through MSAL and is registered here; personal Mentra accounts never reach MSAL, so they never are. Then,
/// if the company targets that account with an app protection policy, the whole app is managed: the SDK enforces copy
/// and paste, screen capture, sharing, the PIN and conditional launch by itself.
///
/// The SDK gets its own tokens from MSAL's cache with the configuration it's given (`IntuneMAMSettings`), which it
/// keeps until the account is unenrolled.
enum Intune {
    static let available = true

    fileprivate static let log = Logger(subsystem: "com.mentra.entraauth", category: "intune")
    // The SDK holds its enrollment and compliance delegates weakly.
    private static let delegate = IntuneDelegate()

    private static var policies: IntuneMAMPolicyManager { IntuneMAMPolicyManager.instance() }
    private static var enrollments: IntuneMAMEnrollmentManager { IntuneMAMEnrollmentManager.instance() }

    /// From the AppDelegate's `willFinishLaunching`, by when the SDK needs its delegates.
    static func willFinishLaunching() {
        // A wipe that ended the last run: what was written after it goes before anything opens the app's stores, so
        // the app starts fresh at sign-in.
        AppDataWipe.finishPending(
            home: URL(fileURLWithPath: NSHomeDirectory()), preferences: UserDefaults.standard, bundleIdentifier: bundleIdentifier
        ) { configuration in
            removeKeychainItems()
            removeMicrosoftAccounts(configuration)
            log.info("finished a selective wipe")
        }
        policies.delegate = delegate
        enrollments.delegate = delegate
        IntuneMAMComplianceManager.instance().delegate = delegate
        // Ends the app once the SDK has finished the wipe, so nothing it held in memory outlives it. The app opens
        // fresh, at sign-in.
        NotificationCenter.default.addObserver(
            forName: .IntuneMAMWipeDidComplete, object: nil, queue: nil
        ) { _ in
            removeMicrosoftAccounts(delegate.wipedConfiguration)
            log.info("selective wipe finished; ending the app")
            exit(0)
        }
    }

    /// After a Microsoft sign-in, and when the app finds the account signed in: the SDK enrolls it if it's targeted.
    static func register(_ account: MSALAccount, configuration: EntraConfiguration) {
        guard let accountId = objectId(account) else { return }
        configure(configuration)
        let registered = enrollments.registeredAccountIds().compactMap { $0 as? String }
        // The SDK retries an enrollment by itself, and warns when an account is registered again.
        if registered.contains(where: { isSame($0, accountId) }) { return }
        enrollments.registerAndEnrollAccountId(accountId)
    }

    /// At sign-out, before MSAL's: the SDK unenrolls the account, with the account's own tokens, and wipes the app's
    /// data if it was enrolled. Waits for a token, so never on the main thread.
    static func unenroll(_ account: MSALAccount) {
        guard let accountId = objectId(account) else { return }
        enrollments.deRegisterAndUnenrollAccountId(accountId, withWipe: true)
    }

    /// `enrolled`, or the number of the last result Microsoft's `IntuneMAMEnrollmentStatusCode` gave, or null.
    static func enrollment(_ account: MSALAccount) -> String? {
        guard let accountId = objectId(account) else { return nil }
        if enrollments.enrolledAccountIds().contains(where: { isSame($0, accountId) }) { return "enrolled" }
        return delegate.lastEnrollment
    }

    static func isManaged(_ account: MSALAccount) -> Bool {
        policies.isAccountIdManaged(objectId(account))
    }

    /// Whether the company's policy lets the app save to the phone's photo library ("Save copies of org data").
    static func isSaveToPhotoLibraryAllowed() -> Bool {
        policy.map { $0.isSaveToAllowed(for: .cameraRoll, withAccountId: nil) } ?? !policies.isManagementEnabled()
    }

    /// Whether the company's policy lets a file into the app from `location` ("Open data into org documents"): `files`,
    /// the file picker (Microsoft's "other": local storage means the app's own sandbox), or `camera`.
    static func isOpenFromAllowed(_ location: String) -> Bool {
        policy.map { $0.isOpenFromAllowed(for: location == "camera" ? .camera : .other, withAccountId: nil) }
            ?? !policies.isManagementEnabled()
    }

    /// Microsoft's own message for a save or an open the policy blocked.
    static func showSharingBlockedMessage() { IntuneMAMUIHelper.showSharingBlockedMessage(nil) }

    /// Conditional Access "Require app protection policy": Microsoft won't hand out a token until the app is managed
    /// for the account. The SDK enrolls it, and `done` gets nil once the app is compliant, so the token request can be
    /// retried, or Microsoft's reason when it isn't. False when `error` isn't that refusal. A first policy can make the
    /// SDK restart the app here; then the person signs in again. With `silent` the SDK shows nothing unless it has to.
    static func remediate(
        _ error: NSError, configuration: EntraConfiguration, silent: Bool, done: @escaping (String?) -> Void
    ) -> Bool {
        guard error.domain == MSALErrorDomain,
              error.code == MSALError.serverProtectionPoliciesRequired.rawValue,
              // `<object ID>.<tenant ID>`: the SDK takes the object ID.
              let accountId = (error.userInfo[MSALHomeAccountIdKey] as? String)?.split(separator: ".").first.map(String.init)
        else { return false }
        DispatchQueue.main.async {
            configure(configuration)
            delegate.waitForCompliance(accountId, done: done)
            IntuneMAMComplianceManager.instance().remediateCompliance(forAccountId: accountId, silent: silent)
        }
        return true
    }

    // MARK: Private

    /// The app is single-identity: the managed account's policy, or the one for an account no policy manages.
    private static var policy: IntuneMAMPolicy? { policies.policy(forAccountId: policies.primaryAccountId) }

    /// The deployment's Microsoft app, for the SDK's own tokens. A Private Cloud's differs from the one in Info.plist.
    private static func configure(_ configuration: EntraConfiguration) {
        IntuneMAMSettings.aadClientIdOverride = configuration.clientId
        IntuneMAMSettings.aadAuthorityUriOverride = configuration.authorityUrl
        IntuneMAMSettings.aadRedirectUriOverride = EntraClient.redirectUri
    }

    private static func objectId(_ account: MSALAccount) -> String? {
        account.tenantProfiles?.first?.identifier ?? account.homeAccountId?.objectId
    }

    fileprivate static func isSame(_ first: String, _ second: String) -> Bool {
        first.caseInsensitiveCompare(second) == .orderedSame
    }

    fileprivate static var bundleIdentifier: String { Bundle.main.bundleIdentifier ?? "" }

    fileprivate static func removeMicrosoftAccounts(_ configuration: EntraConfiguration?) {
        guard let configuration else { return }
        do {
            try EntraClient.removeAccounts(EntraClient.create(configuration))
        } catch {
            log.error("could not remove the Microsoft account after a wipe: \((error as NSError).code)")
        }
    }

    /// The app's own keychain items, the Core session's among them.
    fileprivate static func removeKeychainItems() {
        for itemClass in [kSecClassGenericPassword, kSecClassInternetPassword] {
            let query: [CFString: Any] = [
                kSecClass: itemClass,
                kSecMatchLimit: kSecMatchLimitAll,
                kSecReturnAttributes: true,
                kSecReturnPersistentRef: true,
                kSecAttrSynchronizable: kSecAttrSynchronizableAny,
            ]
            var found: CFTypeRef?
            guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess else { continue }
            for item in found as? [[CFString: Any]] ?? [] {
                guard let group = item[kSecAttrAccessGroup] as? String,
                      let reference = item[kSecValuePersistentRef],
                      AppDataWipe.removesKeychainItem(
                          accessGroup: group, service: item[kSecAttrService] as? String, bundleIdentifier: bundleIdentifier
                      )
                else { continue }
                let status = SecItemDelete([kSecValuePersistentRef: reference] as CFDictionary)
                if status != errSecSuccess { log.error("could not delete a keychain item: \(status)") }
            }
        }
    }
}

/// The SDK's callbacks. They come on any thread.
private final class IntuneDelegate: NSObject, IntuneMAMPolicyDelegate, IntuneMAMEnrollmentDelegate,
    IntuneMAMComplianceDelegate {
    private let lock = NSLock()
    private var waiting: [String: [(String?) -> Void]] = [:]
    private var enrollment: String?
    private var wiped: EntraConfiguration?

    var lastEnrollment: String? { lock.withLock { enrollment } }
    /// The Microsoft app a wipe under way was for.
    var wipedConfiguration: EntraConfiguration? { lock.withLock { wiped } }

    func waitForCompliance(_ accountId: String, done: @escaping (String?) -> Void) {
        lock.withLock { waiting[accountId.lowercased(), default: []].append(done) }
    }

    /// The selective wipe, from the company or at sign-out. One account's data is all the app's, so all of it goes.
    func wipeData(forAccountId _: String) -> Bool {
        let configuration: EntraConfiguration? = {
            guard let clientId = IntuneMAMSettings.aadClientIdOverride,
                  let authorityUrl = IntuneMAMSettings.aadAuthorityUriOverride else { return nil }
            return EntraConfiguration(clientId: clientId, authorityUrl: authorityUrl)
        }()
        lock.withLock { wiped = configuration }
        let failed = AppDataWipe.wipe(
            home: URL(fileURLWithPath: NSHomeDirectory()), preferences: UserDefaults.standard,
            bundleIdentifier: Intune.bundleIdentifier, configuration: configuration
        )
        Intune.removeKeychainItems()
        Intune.log.info("selective wipe: \(failed.isEmpty ? "all data removed" : "\(failed.count) entries left", privacy: .public)")
        return failed.isEmpty
    }

    func enrollmentRequest(with status: IntuneMAMEnrollmentStatus) {
        lock.withLock { enrollment = String(status.statusCode.rawValue) }
        Intune.log.info("enrollment result: \(status.statusCode.rawValue)")
    }

    func accountId(
        _ accountId: String, hasComplianceStatus status: IntuneMAMComplianceStatus, withErrorMessage message: String,
        andErrorTitle _: String
    ) {
        Intune.log.info("app protection compliance: \(status.rawValue)")
        if status == .interactionRequired {
            DispatchQueue.main.async {
                IntuneMAMComplianceManager.instance().remediateCompliance(forAccountId: accountId, silent: false)
            }
            return
        }
        // Nobody waits when the SDK restarted the app on the way: the person signs in again.
        let done = lock.withLock { waiting.removeValue(forKey: accountId.lowercased()) } ?? []
        for finish in done { finish(status == .compliant ? nil : message) }
    }
}
