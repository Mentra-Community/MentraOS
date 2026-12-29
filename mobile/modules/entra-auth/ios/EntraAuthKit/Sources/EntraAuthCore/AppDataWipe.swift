import Foundation

/// The preferences API the wipe uses, so tests don't touch the Mac's own.
protocol PreferenceDomains {
    func persistentDomain(forName domainName: String) -> [String: Any]?
    func setPersistentDomain(_ domain: [String: Any], forName domainName: String)
    func removePersistentDomain(forName domainName: String)
}

extension UserDefaults: PreferenceDomains {}

/// Intune's selective wipe, done by the app: the SDK asks it to delete the account's data
/// (`wipeDataForAccountId:`). The app signs in one account at a time, so all of its data is that account's, and it
/// deletes all of it. The SDK's own state stays, so it can finish the wipe and unenroll the account: only what is known
/// to be the SDK's, by its exact place. A person's file or a miniapp can have any name, so a name alone keeps nothing,
/// and whatever isn't known goes.
enum AppDataWipe {
    /// Left by a wipe until the next start has finished it.
    static let pendingName = "mentra-wipe-pending"

    /// The Fleet phone ID, which names the phone and not the person: the same across accounts and reinstalls.
    static let fleetKeychainService = "com.mentra.fleet"

    /// The SDK's one folder, `Library/.IntuneMAM`: its policies, environment, keys and logs.
    private static let sdkFolder = ".IntuneMAM"

    /// The SDK's keys in the app's own preferences: its enrollment IDs, its settings and the state of a wipe under way.
    /// The app's code names every other key there; what a person or a miniapp names has a file of its own.
    private static func isSdkPreference(_ key: String) -> Bool {
        ["intune_app_protection_enrollment_id_V1", "intune_mam_resource_V1"].contains(key)
            || ["com.microsoft.intune.", "com.microsoft.intunemam.", "com.microsoft.com.mam.", "IntuneMAM"]
            .contains(where: key.hasPrefix)
    }

    private static func pending(_ home: URL) -> URL {
        home.appendingPathComponent("Library/Application Support/\(pendingName)")
    }

    /// The wipe itself: deletes the app's data, then leaves the marker, since the process still runs until it ends and
    /// can write what it holds in memory back. The marker keeps the Microsoft configuration, for the accounts MSAL
    /// has in the keychain: the SDK still needs them to unenroll, so they go last, or at the next start. Returns what
    /// couldn't be deleted, by path.
    static func wipe(
        home: URL, preferences: PreferenceDomains, bundleIdentifier: String, configuration: EntraConfiguration?
    ) -> [String] {
        let failed = clear(home: home, preferences: preferences, bundleIdentifier: bundleIdentifier)
        let marker = pending(home)
        try? FileManager.default.createDirectory(at: marker.deletingLastPathComponent(), withIntermediateDirectories: true)
        let contents = configuration.flatMap { try? JSONEncoder().encode($0) } ?? Data()
        FileManager.default.createFile(atPath: marker.path, contents: contents)
        return failed
    }

    /// At the next start, before anything opens the app's stores: if a wipe left the marker, deletes whatever was
    /// written after it, then the marker, and calls `finished` with the configuration it kept. Without one (no wipe, as
    /// for any account no policy manages) nothing is touched.
    static func finishPending(
        home: URL, preferences: PreferenceDomains, bundleIdentifier: String, finished: (EntraConfiguration?) -> Void
    ) {
        let marker = pending(home)
        guard FileManager.default.fileExists(atPath: marker.path) else { return }
        let contents = try? Data(contentsOf: marker)
        _ = clear(home: home, preferences: preferences, bundleIdentifier: bundleIdentifier)
        try? FileManager.default.removeItem(at: marker)
        finished(contents.flatMap { try? JSONDecoder().decode(EntraConfiguration.self, from: $0) })
    }

    /// Deletes everything in the app's container but the SDK's state. Returns what couldn't be deleted, by path.
    static func clear(home: URL, preferences: PreferenceDomains, bundleIdentifier: String) -> [String] {
        clearPreferences(home: home, preferences: preferences, bundleIdentifier: bundleIdentifier)
        var failed: [String] = []
        for folder in ["Documents", "tmp"] {
            clearFolder(home.appendingPathComponent(folder), failed: &failed)
        }
        // iOS makes Library's folders for the app, so they stay, empty.
        for entry in entries(home.appendingPathComponent("Library")) {
            switch entry.lastPathComponent {
            case sdkFolder: continue
            // The app's own preferences file is the system's to write (clearPreferences).
            case "Preferences": clearFolder(entry, keeping: "\(bundleIdentifier).plist", failed: &failed)
            // The marker stays until the wipe is finished.
            case "Application Support": clearFolder(entry, keeping: pendingName, failed: &failed)
            default: if isFolder(entry) { clearFolder(entry, failed: &failed) } else { remove(entry, failed: &failed) }
            }
        }
        return failed
    }

    /// Whether the wipe deletes a keychain item: every one in the app's own access group but the Fleet phone ID. The
    /// SDK keeps its state in Intune's group, and MSAL its accounts in Microsoft's, which MSAL removes. An item with no
    /// service is the app's too.
    static func removesKeychainItem(accessGroup: String, service: String?, bundleIdentifier: String) -> Bool {
        // The group is the team's prefix, then the bundle ID.
        guard accessGroup.split(separator: ".", maxSplits: 1).last.map(String.init) == bundleIdentifier else { return false }
        // expo-secure-store adds the suffix to the service it's given.
        return service != "\(fleetKeychainService):no-auth"
    }

    /// Through the system, which holds preferences in memory and would write a deleted file back. What the company's
    /// device management set stays: it's the phone's, not the account's.
    private static func clearPreferences(home: URL, preferences: PreferenceDomains, bundleIdentifier: String) {
        let own = preferences.persistentDomain(forName: bundleIdentifier) ?? [:]
        preferences.setPersistentDomain(
            own.filter { isSdkPreference($0.key) || $0.key.hasPrefix("com.apple.configuration.") }, forName: bundleIdentifier
        )
        for file in entries(home.appendingPathComponent("Library/Preferences")) where file.pathExtension == "plist" {
            let domain = file.deletingPathExtension().lastPathComponent
            if domain != bundleIdentifier { preferences.removePersistentDomain(forName: domain) }
        }
    }

    /// Empties a folder, but for the one entry directly in it called `keeping`.
    private static func clearFolder(_ folder: URL, keeping: String? = nil, failed: inout [String]) {
        for entry in entries(folder) where entry.lastPathComponent != keeping { remove(entry, failed: &failed) }
    }

    private static func entries(_ folder: URL) -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
    }

    /// A folder itself, never a link to one: only the link is the app's to delete.
    private static func isFolder(_ url: URL) -> Bool {
        (try? FileManager.default.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType) == .typeDirectory
    }

    private static func remove(_ url: URL, failed: inout [String]) {
        do { try FileManager.default.removeItem(at: url) } catch { failed.append(url.path) }
    }
}
