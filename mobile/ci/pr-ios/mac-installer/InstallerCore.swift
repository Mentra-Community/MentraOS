import CryptoKit
import Darwin
import Foundation

enum InstallerError: LocalizedError {
    case invalid(String)
    case recovery(String)

    var errorDescription: String? {
        switch self {
        case let .invalid(message), let .recovery(message): message
        }
    }
}

/// The app this installer installs, fixed at compile time: mac_installer.py
/// defines MENTRA_EXAMPLE for the Bluetooth example app and MENTRA_DEV for the
/// dev app (pr_apps.py, PR_APPS in .github/scripts/pr-mobile-build.mjs).
enum PRApp {
#if MENTRA_DEV
    static let bundleID = "com.mentra.mentra.dev"
    static let name = "Mentra Dev"
    static let product = "Mentra.app"
    static let prefix = "mentra"
    static let installerID = "com.mentra.mac-installer.dev"
    static let scheme = "mentra-dev-install"
#elseif MENTRA_EXAMPLE
    static let bundleID = "com.mentra.bluetoothsdkexample"
    static let name = "Mentra Example"
    static let product = "MentraBluetoothExample.app"
    static let prefix = "mentra-example"
    static let installerID = "com.mentra.mac-installer.example"
    static let scheme = "mentra-example-install"
#else
    static let bundleID = "com.mentra.mentra"
    static let name = "Mentra"
    static let product = "Mentra.app"
    static let prefix = "mentra"
    static let installerID = "com.mentra.mac-installer"
    static let scheme = "mentra-install"
#endif
    /// The Mac package's folder and the installer inside it.
    static let folder = "\(name) PR"
    static let installer = "Install \(name).app"
}

struct BuildManifest {
    static let bundleID = PRApp.bundleID
    static let teamID = "T5XXXL6N36"
    let data: Data
    let pr: Int
    let headSHA: String
    let version: String
    let build: String
    let executableSHA256: String
    let javascriptSHA256: String
    let profileUUID: String
    let profileExpires: Date
    let packageVersion: Int

    init(data: Data, expected: Data? = nil) throws {
        if let expected, data != expected {
            throw InstallerError.invalid("This folder belongs to a different build. Choose the folder containing this \(PRApp.installer) and its original build.json.")
        }
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              Self.supportedPackage(json),
              json["app"] as? String == PRApp.product,
              json["bundleId"] as? String == Self.bundleID,
              json["teamId"] as? String == Self.teamID,
              json["archivePath"] == nil,
              let pr = json["pr"] as? Int, pr > 0,
              let head = json["headSha"] as? String, Self.hex(head, length: 40),
              let version = json["version"] as? String, !version.isEmpty,
              let build = json["build"] as? String, !build.isEmpty,
              let executable = json["executableSha256"] as? String, Self.hex(executable, length: 64),
              let javascript = json["javascriptSha256"] as? String, Self.hex(javascript, length: 64),
              let profileUUID = json["profileUUID"] as? String, UUID(uuidString: profileUUID) != nil,
              let expiration = json["profileExpires"] as? String,
              let profileExpires = Self.date(expiration)
        else { throw InstallerError.invalid("The package does not contain a valid \(PRApp.name) Mac build manifest. Download a fresh Mac ZIP from #pr-builds.") }
        self.data = data
        self.pr = pr
        headSHA = head
        self.version = version
        self.build = build
        executableSHA256 = executable
        javascriptSHA256 = javascript
        self.profileUUID = profileUUID
        self.profileExpires = profileExpires
        packageVersion = json["macPackageVersion"] as? Int ?? 1
    }

    var summary: String {
        "PR #\(pr) · \(headSHA.prefix(8))\n\(PRApp.name) \(version) (\(build))"
    }

    private static func hex(_ value: String, length: Int) -> Bool {
        value.count == length && value.allSatisfy { "0123456789abcdef".contains($0) }
    }

    private static func supportedPackage(_ json: [String: Any]) -> Bool {
        switch json["macPackageVersion"] as? Int ?? 1 {
        case 1:
            // Existing CDN packages remain usable. Only their signed iOS app
            // is installed; the legacy script and ad hoc launcher never run.
            return json["macInstaller"] == nil
                && json["launcherPath"] as? String == "launch-ios-on-mac"
                && (json["launcherSha256"] as? String).map { hex($0, length: 64) } == true
        case 2:
            return json["macInstaller"] as? String == PRApp.installer
                && json["launcherPath"] == nil && json["launcherSha256"] == nil
        default: return false
        }
    }

    private static func date(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        return formatter.date(from: value) ?? formatter.date(from: value + "Z")
    }
}

struct VerifiedBuild {
    let directory: URL
    let manifest: BuildManifest
    let codeRequirement: String
}

enum InstallerFiles {
    static let manager = FileManager.default
    static let owner = "mentra-ios-mac-v1"

    static func exists(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0
    }

    /// Check every path component rather than resolving an unexpected link into
    /// another user's installation or a different downloaded package.
    static func requirePath(_ url: URL, directory: Bool) throws {
        // URL.standardizedFileURL rewrites /private/var to the /var symlink on
        // macOS, so inspect the original lexical components instead.
        let normalized = url
        guard url.path.hasPrefix("/"), !url.pathComponents.contains(".."), !url.pathComponents.contains(".") else {
            throw InstallerError.invalid("Expected an absolute path without traversal: \(url.path)")
        }
        var current = URL(fileURLWithPath: "/", isDirectory: true)
        for component in normalized.pathComponents.dropFirst() {
            current.appendPathComponent(component)
            var info = stat()
            guard lstat(current.path, &info) == 0 else { throw InstallerError.invalid("Cannot read \(current.path).") }
            let isDirectory = (info.st_mode & S_IFMT) == S_IFDIR
            let isFile = (info.st_mode & S_IFMT) == S_IFREG && info.st_nlink == 1
            let last = current.path == normalized.path
            guard last ? (directory ? isDirectory : isFile) : isDirectory else {
                throw InstallerError.invalid("Refusing a symlink, linked file, or unexpected file type: \(current.path)")
            }
        }
    }

    static func requirePlainTree(_ root: URL) throws {
        try requirePath(root, directory: true)
        var enumerationError: Error?
        guard let enumerator = manager.enumerator(at: root, includingPropertiesForKeys: nil,
                                                  errorHandler: { _, error in enumerationError = error; return false })
        else { throw InstallerError.invalid("Cannot inspect \(root.path).") }
        while let entry = enumerator.nextObject() as? URL {
            var info = stat()
            guard lstat(entry.path, &info) == 0 else { throw InstallerError.invalid("Cannot inspect \(entry.path).") }
            let kind = info.st_mode & S_IFMT
            guard kind == S_IFDIR || (kind == S_IFREG && info.st_nlink == 1) else {
                throw InstallerError.invalid("The app contains an unexpected link or special file: \(entry.path)")
            }
        }
        if let enumerationError { throw enumerationError }
    }

    static func read(_ url: URL) throws -> Data {
        try requirePath(url, directory: false)
        return try Data(contentsOf: url)
    }

    static func hash(_ file: URL) throws -> String {
        try requirePath(file, directory: false)
        let stream = try FileHandle(forReadingFrom: file)
        defer { try? stream.close() }
        var digest = SHA256()
        while let chunk = try stream.read(upToCount: 1024 * 1024), !chunk.isEmpty {
            digest.update(data: chunk)
        }
        return digest.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func dictionary(_ data: Data) throws -> [String: Any] {
        guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw InstallerError.invalid("Expected a JSON object.")
        }
        return result
    }

    static func writeJSON(_ value: [String: Any], to url: URL) throws {
        try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]).write(to: url, options: .withoutOverwriting)
    }

    static func claim(_ root: URL, owner: String = InstallerFiles.owner, bundleID: String = BuildManifest.bundleID) throws {
        let applications = root.deletingLastPathComponent()
        try requirePath(applications.deletingLastPathComponent(), directory: true)
        if !exists(applications) { try manager.createDirectory(at: applications, withIntermediateDirectories: false) }
        try requirePath(applications, directory: true)
        if !exists(root) {
            try manager.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            try writeJSON(["owner": owner, "bundleId": bundleID], to: root.appendingPathComponent("owner.json"))
        }
        try requirePath(root, directory: true)
        let attributes = try manager.attributesOfItem(atPath: root.path)
        guard (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
              ((attributes[.posixPermissions] as? NSNumber)?.intValue ?? 0o777) & 0o022 == 0
        else {
            throw InstallerError.invalid("The managed installation must belong to you and must not be writable by other users.")
        }
        let marker = try dictionary(read(root.appendingPathComponent("owner.json")))
        guard marker["owner"] as? String == owner, marker["bundleId"] as? String == bundleID else {
            throw InstallerError.invalid("This installation directory is not owned by the \(PRApp.name) installer: \(root.path)")
        }
    }

    static func move(_ from: URL, _ to: URL) throws {
        if rename(from.path, to.path) != 0 { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }

    /// The old manifest remains untouched until the new app is promoted. Keep
    /// the lock and both generations if rollback itself fails; never guess at
    /// recovery by deleting or force-replacing a partially installed app.
    static func commit(root: URL, staging: URL, lock: URL,
                       move: (URL, URL) throws -> Void = InstallerFiles.move) throws
    {
        let destination = root.appendingPathComponent(PRApp.product)
        let wrapper = staging.appendingPathComponent(PRApp.product)
        let previous = lock.appendingPathComponent("previous.app")
        for directory in [root, staging, lock, wrapper] {
            try requirePath(directory, directory: true)
        }
        guard staging.deletingLastPathComponent().path == root.path, lock.deletingLastPathComponent().path == root.path,
              !exists(previous)
        else { throw InstallerError.invalid("Invalid installation staging or retained recovery directory.") }
        try requirePath(staging.appendingPathComponent("installed-build.json"), directory: false)
        if exists(destination) { try requirePath(destination, directory: true) }
        if exists(root.appendingPathComponent("installed-build.json")) {
            try requirePath(root.appendingPathComponent("installed-build.json"), directory: false)
        }
        var movedPrevious = false
        var movedNew = false
        do {
            if exists(destination) {
                try move(destination, previous)
                movedPrevious = true
            }
            try move(wrapper, destination)
            movedNew = true
            try move(staging.appendingPathComponent("installed-build.json"), root.appendingPathComponent("installed-build.json"))
        } catch {
            let original = error
            do {
                if movedNew { try move(destination, wrapper) }
                if movedPrevious { try move(previous, destination) }
            } catch {
                throw InstallerError.recovery("Installation failed and rollback could not finish. Recovery files are retained in \(lock.path) and \(staging.path). Do not remove them. \(original.localizedDescription); rollback: \(error.localizedDescription)")
            }
            throw original
        }
    }
}

/// Only fixed macOS tools are invoked, never a program supplied by a download.
/// Capture into a private temporary file so a full pipe cannot deadlock a tool.
@discardableResult
func tool(_ executable: String, _ arguments: [String], timeout: TimeInterval = 120) throws -> Data {
    let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("mentra-installer-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? FileManager.default.removeItem(at: temporary) }
    let output = temporary.appendingPathComponent("output")
    FileManager.default.createFile(atPath: output.path, contents: nil, attributes: [.posixPermissions: 0o600])
    let handle = try FileHandle(forWritingTo: output)
    defer { try? handle.close() }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    process.standardOutput = handle
    process.standardError = handle
    process.standardInput = FileHandle.nullDevice
    let finished = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in finished.signal() }
    try process.run()
    guard finished.wait(timeout: .now() + timeout) == .success else {
        process.terminate()
        guard finished.wait(timeout: .now() + 5) == .success else {
            throw InstallerError.recovery("The installer tool \(URL(fileURLWithPath: executable).lastPathComponent) has not stopped. Recovery files have been retained; wait for the tool to exit before recovering the installation.")
        }
        throw InstallerError.invalid("\(URL(fileURLWithPath: executable).lastPathComponent) did not finish in time. No app was force-quit.")
    }
    let data = try Data(contentsOf: output)
    guard process.terminationStatus == 0 else {
        throw InstallerError.invalid("\(URL(fileURLWithPath: executable).lastPathComponent) failed: \(String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))")
    }
    return data
}

func validateProfile(_ profile: [String: Any], manifest: BuildManifest, deviceID: String, now: Date = Date()) throws {
    guard let expiration = profile["ExpirationDate"] as? Date, expiration > now else {
        throw InstallerError.invalid("This app's provisioning profile has expired. Download a fresh PR build.")
    }
    let entitlements = profile["Entitlements"] as? [String: Any]
    guard profile["UUID"] as? String == manifest.profileUUID,
          abs(expiration.timeIntervalSince(manifest.profileExpires)) < 1,
          profile["TeamIdentifier"] as? [String] == [BuildManifest.teamID],
          profile["ProvisionsAllDevices"] as? Bool != true,
          entitlements?["application-identifier"] as? String == "\(BuildManifest.teamID).\(BuildManifest.bundleID)",
          entitlements?["get-task-allow"] as? Bool == false
    else { throw InstallerError.invalid("The app's provisioning profile does not match this \(PRApp.name) build.") }
    guard !deviceID.isEmpty, (profile["ProvisionedDevices"] as? [String])?.contains(deviceID) == true else {
        throw InstallerError.invalid("This Mac is not registered for this build. Ask the release maintainer to register provisioning UDID \(deviceID.isEmpty ? "(unavailable)" : deviceID) and publish a fresh Mac ZIP.")
    }
}

/// Checks that an app is this installer's app, any build of it: its bundle ID, signed by our team and unmodified since.
/// Returns its Info.plist. `verifySignedApp` in mobile/scripts/install-ios-mac.mjs does this for the script, which also
/// installs local builds, so it takes any Apple team.
@discardableResult
func verifyOwnApp(_ app: URL) throws -> [String: Any] {
    try InstallerFiles.requirePlainTree(app)
    guard let info = try PropertyListSerialization.propertyList(from: InstallerFiles.read(app.appendingPathComponent("Info.plist")), format: nil) as? [String: Any],
          info["CFBundleIdentifier"] as? String == BuildManifest.bundleID
    else { throw InstallerError.invalid("\(app.path) is not \(BuildManifest.bundleID).") }
    try tool("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R",
                                   "=identifier \"\(BuildManifest.bundleID)\" and anchor apple generic and certificate leaf[subject.OU] = \"\(BuildManifest.teamID)\"", app.path])
    return info
}

func verifySignedApp(_ app: URL, manifest: [String: Any]) throws -> String {
    let info = try verifyOwnApp(app)
    guard manifest["bundleId"] as? String == BuildManifest.bundleID,
          let executable = info["CFBundleExecutable"] as? String, !executable.isEmpty,
          executable != ".", executable != "..", !executable.contains("/"),
          info["CFBundleVersion"] as? String == manifest["build"] as? String,
          info["CFBundleShortVersionString"] as? String == manifest["version"] as? String,
          (info["CFBundleSupportedPlatforms"] as? [String])?.contains("iPhoneOS") == true
    else { throw InstallerError.invalid("The app identity or version differs from build.json.") }
    guard try InstallerFiles.hash(app.appendingPathComponent(executable)) == manifest["executableSha256"] as? String,
          try InstallerFiles.hash(app.appendingPathComponent("main.jsbundle")) == manifest["javascriptSha256"] as? String
    else { throw InstallerError.invalid("The app executable or JavaScript does not match this build. Download the Mac ZIP again.") }
    return try String(decoding: tool("/usr/bin/codesign", ["-dr", "-", app.path]), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
}

func verifyProvisioning(_ app: URL, manifest: BuildManifest) throws {
    let profileData = try tool("/usr/bin/security", ["cms", "-D", "-i", app.appendingPathComponent("embedded.mobileprovision").path])
    guard let profile = try PropertyListSerialization.propertyList(from: profileData, format: nil) as? [String: Any],
          let hardware = try InstallerFiles.dictionary(tool("/usr/sbin/system_profiler", ["SPHardwareDataType", "-json"]))["SPHardwareDataType"] as? [[String: Any]]
    else { throw InstallerError.invalid("Cannot read this Mac's provisioning identity.") }
    try validateProfile(profile, manifest: manifest, deviceID: hardware.first?["provisioning_UDID"] as? String ?? "")
}

func verifyPackage(_ directory: URL, expected: Data) throws -> VerifiedBuild {
    try InstallerFiles.requirePath(directory, directory: true)
    let manifest = try BuildManifest(data: InstallerFiles.read(directory.appendingPathComponent("build.json")), expected: expected)
    let app = directory.appendingPathComponent(PRApp.product)
    let requirement = try verifySignedApp(app, manifest: InstallerFiles.dictionary(manifest.data))
    try verifyProvisioning(app, manifest: manifest)
    return VerifiedBuild(directory: directory, manifest: manifest, codeRequirement: requirement)
}

/// Same atomic protocol as mobile/scripts/app-ownership.mjs. Installers never
/// reclaim an existing owner; interruption requires explicit recovery.
final class AppOwnershipLease {
    private let path: URL
    private let token = UUID().uuidString
    private var released = false
    /// The PID of a running launched app this installer adopted; it gets the lease back unless it was terminated.
    private var adopted: pid_t?

    init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) throws {
        let folder = homeDirectory.appendingPathComponent(".cache/mentra-e2e")
        try InstallerFiles.manager.createDirectory(at: folder, withIntermediateDirectories: true)
        try InstallerFiles.requirePath(folder, directory: true)
        path = folder.appendingPathComponent("\(PRApp.bundleID).lock")
        let guardPath = path.path + ".reclaim"
        guard Darwin.mkdir(guardPath, 0o700) == 0 else {
            throw InstallerError.invalid("Another app owner is acquiring the lock; stop all runs before recovering \(guardPath).")
        }
        defer { Darwin.rmdir(guardPath) }
        let record = try JSONSerialization.data(withJSONObject: ["pid": getpid(), "token": token, "retainOnExit": true])
        let descriptor = Darwin.open(path.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        if descriptor >= 0 {
            let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            defer { try? file.close() }
            try file.write(contentsOf: record)
            try file.synchronize()
            return
        }
        // Mentra opened by an installer holds the lock with its own PID (handOff). It is the app, not a test or
        // installation, so a new installer takes it over, as mobile/scripts/app-ownership.mjs does. Nothing else is
        // ever reclaimed here. The record is written privately and renamed over the app's lease, so readers see one
        // owner or the other, never an absent lock; on any failure the app keeps its lease untouched.
        guard errno == EEXIST, let launched = Self.launchedAppPID(path) else {
            throw InstallerError.invalid("\(PRApp.name) is owned by a test or installation. Finish it or recover its retained lease before installing: \(path.path).")
        }
        let next = path.path + ".\(token).takeover"
        let temporary = Darwin.open(next, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard temporary >= 0 else {
            throw InstallerError.invalid("Cannot take over \(PRApp.name)'s app lock at \(path.path); it is unchanged.")
        }
        do {
            let file = FileHandle(fileDescriptor: temporary, closeOnDealloc: true)
            try file.write(contentsOf: record)
            try file.synchronize()
            try file.close()
            guard Darwin.rename(next, path.path) == 0 else { throw InstallerError.invalid("rename failed") }
        } catch {
            Darwin.unlink(next)
            throw InstallerError.invalid("Cannot take over \(PRApp.name)'s app lock at \(path.path); it is unchanged.")
        }
        adopted = launched
    }

    /// The PID of a valid launched-app record: {pid, token, launchedApp: true}, with neither retention nor a reservation.
    private static func launchedAppPID(_ path: URL) -> pid_t? {
        guard let owner = try? InstallerFiles.dictionary(InstallerFiles.read(path)),
              let launched = owner["launchedApp"] as? NSNumber, CFGetTypeID(launched) == CFBooleanGetTypeID(), launched.boolValue,
              let pid = owner["pid"] as? NSNumber, CFGetTypeID(pid) != CFBooleanGetTypeID(),
              pid.doubleValue == Double(pid.int32Value), pid.int32Value > 0,
              (owner["token"] as? String)?.isEmpty == false,
              owner["retainOnExit"] == nil, owner["reservation"] == nil
        else { return nil }
        return pid.int32Value
    }

    /// Transfer this lease to the Mentra process that was just opened, instead of releasing it. The app keeps the
    /// lock under its own PID for its whole lifetime; once that process exits the lock is reclaimable. A failure keeps
    /// the installer's retained lease for explicit recovery.
    func handOff(to pid: pid_t) throws {
        guard pid > 0, pid != getpid() else {
            throw InstallerError.recovery("\(PRApp.name) opened without an identifiable process. The app lease is retained at \(path.path).")
        }
        let guardPath = path.path + ".reclaim"
        guard Darwin.mkdir(guardPath, 0o700) == 0 else {
            throw InstallerError.recovery("Another app owner is acquiring the lock during \(PRApp.name)'s hand-off; the lease is retained at \(path.path).")
        }
        defer { Darwin.rmdir(guardPath) }
        let owner = try InstallerFiles.dictionary(InstallerFiles.read(path))
        guard owner["token"] as? String == token, owner["pid"] as? Int == Int(getpid()) else {
            throw InstallerError.recovery("The app lock changed before its hand-off to \(PRApp.name): \(path.path).")
        }
        let next = path.path + ".\(token).handoff"
        let descriptor = Darwin.open(next, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else { throw InstallerError.recovery("Cannot hand the app lease to \(PRApp.name); it is retained at \(path.path).") }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        do {
            try file.write(contentsOf: JSONSerialization.data(withJSONObject: ["pid": Int(pid), "token": token, "launchedApp": true]))
            try file.synchronize()
            try file.close()
            guard Darwin.rename(next, path.path) == 0 else { throw InstallerError.invalid("rename failed") }
        } catch {
            Darwin.unlink(next)
            throw InstallerError.recovery("Cannot hand the app lease to \(PRApp.name); it is retained at \(path.path).")
        }
        released = true
    }

    func release() throws {
        guard !released else { return }
        let owner = try InstallerFiles.dictionary(InstallerFiles.read(path))
        if owner["token"] as? String == token, owner["pid"] as? Int == Int(getpid()) {
            // An adopted app that was not terminated (for example after a failed installation) keeps the lease.
            if let adopted, kill(adopted, 0) == 0 || errno != ESRCH { return try handOff(to: adopted) }
            try InstallerFiles.manager.removeItem(at: path)
        }
        released = true
    }
}

/// Same rule as `heldGlassesLeases` in mobile/scripts/app-ownership.mjs. Each physical pair of glasses has its own
/// lease at `.cache/mentra-e2e/glasses/<unit>/com.mentra.mentra.lock`. Only a missing lock, or a valid lock with no
/// reservation or retention whose process has exited, is free. Anything else (retained, reserved, live, malformed,
/// unreadable or changing) is held. A regular file is never a lease folder. Nothing is changed.
func heldGlassesLeases(homeDirectory: URL) throws -> [String] {
    let root = homeDirectory.appendingPathComponent(".cache/mentra-e2e/glasses")
    var info = stat()
    if lstat(root.path, &info) != 0 {
        if errno == ENOENT { return [] }
        throw InstallerError.invalid("Cannot read the glasses leases at \(root.path).")
    }
    return try InstallerFiles.manager.contentsOfDirectory(atPath: root.path).sorted().filter { name in
        var entry = stat()
        let folder = root.appendingPathComponent(name)
        if lstat(folder.path, &entry) == 0, entry.st_mode & S_IFMT == S_IFREG { return false }
        return !glassesLeaseIsFree(folder.appendingPathComponent("com.mentra.mentra.lock"))
    }
}

private func glassesLeaseIsFree(_ path: URL) -> Bool {
    var info = stat()
    if lstat(path.path, &info) != 0 { return errno == ENOENT }
    guard let before = try? Data(contentsOf: path),
          let owner = (try? JSONSerialization.jsonObject(with: before, options: [.fragmentsAllowed])) as? [String: Any],
          let pid = owner["pid"] as? NSNumber, CFGetTypeID(pid) != CFBooleanGetTypeID(),
          pid.doubleValue == Double(pid.int32Value), pid.int32Value > 0,
          (owner["token"] as? String)?.isEmpty == false,
          owner["reservation"] == nil
    else { return false }
    if let retain = owner["retainOnExit"] {
        guard let flag = retain as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(), !flag.boolValue else { return false }
    }
    guard kill(pid.int32Value, 0) == -1, errno == ESRCH else { return false }
    return (try? Data(contentsOf: path)) == before
}

/// `opensApp` is false only for a file-only install (--no-launch). Opening Mentra may connect it to whichever glasses
/// it is paired with, and this installer proves none. So after writing its lease it does not open the app while
/// another owner holds any physical glasses lease; that owner reads this lease and refuses in turn.
func withAppOwnership<T>(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser, opensApp: Bool = true,
                         operation: (AppOwnershipLease) async throws -> T) async throws -> T
{
    let lease = try AppOwnershipLease(homeDirectory: homeDirectory)
    let result: T
    do {
        if opensApp, let held = try heldGlassesLeases(homeDirectory: homeDirectory).first {
            throw InstallerError.invalid("Physical glasses are held by a test (\(held)). Finish or recover it before opening \(PRApp.name), or install with --no-launch.")
        }
        result = try await operation(lease)
    }
    catch {
        if case InstallerError.recovery = error { throw error }
        try lease.release()
        throw error
    }
    try lease.release()
    return result
}

/// `launch` returns the PID of the Mentra process it opened, or nil when it opened nothing.
func install(_ verified: VerifiedBuild, homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
             opensApp: Bool = true, quit: () async throws -> Void, launch: (URL) async throws -> pid_t? = { _ in nil }) async throws -> URL
{
    try await withAppOwnership(homeDirectory: homeDirectory, opensApp: opensApp) { lease in
        try await installOwned(verified, homeDirectory: homeDirectory, lease: lease, quit: quit, launch: launch)
    }
}

private func installOwned(_ verified: VerifiedBuild, homeDirectory: URL, lease: AppOwnershipLease,
                          quit: () async throws -> Void, launch: (URL) async throws -> pid_t?) async throws -> URL
{
    let root = homeDirectory.appendingPathComponent("Applications/\(PRApp.name) E2E")
    try InstallerFiles.claim(root)
    let lock = root.appendingPathComponent(".install-lock")
    do { try InstallerFiles.manager.createDirectory(at: lock, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]) }
    catch { throw InstallerError.invalid("Another installation is running or needs recovery: \(lock.path). Quit the other installer before trying again; retain this folder if an earlier install failed.") }
    let staging = root.appendingPathComponent(".staging-\(UUID().uuidString)")
    func cleanup() throws {
        do {
            if InstallerFiles.exists(staging) { try InstallerFiles.manager.removeItem(at: staging) }
            try InstallerFiles.manager.removeItem(at: lock)
        } catch {
            throw InstallerError.recovery("Installation cleanup failed. Keep the app lease and recovery files at \(lock.path): \(error.localizedDescription)")
        }
    }
    do {
        try InstallerFiles.manager.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let current = try verifyPackage(verified.directory, expected: verified.manifest.data)
        let destination = root.appendingPathComponent(PRApp.product)
        let installedManifest = root.appendingPathComponent("installed-build.json")
        if InstallerFiles.exists(destination) {
            try InstallerFiles.requirePath(destination, directory: true)
            guard try Set(InstallerFiles.manager.contentsOfDirectory(atPath: destination.path)) == ["Wrapper", "WrappedBundle"],
                  try Set(InstallerFiles.manager.contentsOfDirectory(atPath: destination.appendingPathComponent("Wrapper").path)) == [PRApp.product]
            else { throw InstallerError.invalid("The installed app wrapper contains unexpected files. Refusing replacement.") }
            let link = destination.appendingPathComponent("WrappedBundle")
            guard try InstallerFiles.manager.destinationOfSymbolicLink(atPath: link.path) == "Wrapper/\(PRApp.product)" else {
                throw InstallerError.invalid("The installed app wrapper has changed. Refusing to replace it.")
            }
            // The app itself says whether it's ours to replace: its record may be wrong or missing, and gets written anew.
            try verifyOwnApp(destination.appendingPathComponent("Wrapper/\(PRApp.product)"))
            if InstallerFiles.exists(installedManifest) {
                try InstallerFiles.read(installedManifest).write(to: lock.appendingPathComponent("previous-installed-build.json"), options: .withoutOverwriting)
            }
            let backup = staging.appendingPathComponent("previous-installation.zip")
            try tool("/usr/bin/ditto", ["-c", "-k", "--keepParent", destination.path, backup.path])
            try tool("/usr/bin/unzip", ["-tq", backup.path])
            let saved = root.appendingPathComponent("previous-installation.zip")
            if InstallerFiles.exists(saved) { try InstallerFiles.requirePath(saved, directory: false) }
            try InstallerFiles.move(backup, saved)
        }
        let wrapper = staging.appendingPathComponent(PRApp.product)
        let inner = wrapper.appendingPathComponent("Wrapper/\(PRApp.product)")
        try InstallerFiles.manager.createDirectory(at: inner.deletingLastPathComponent(), withIntermediateDirectories: true)
        try tool("/usr/bin/ditto", [current.directory.appendingPathComponent(PRApp.product).path, inner.path])
        try InstallerFiles.manager.createSymbolicLink(atPath: wrapper.appendingPathComponent("WrappedBundle").path, withDestinationPath: "Wrapper/\(PRApp.product)")
        let requirement = try verifySignedApp(inner, manifest: InstallerFiles.dictionary(current.manifest.data))
        try verifyProvisioning(inner, manifest: current.manifest)
        var installed = try InstallerFiles.dictionary(current.manifest.data)
        installed["codeRequirement"] = requirement
        installed["launchPath"] = destination.path
        installed["installedAt"] = ISO8601DateFormatter().string(from: Date())
        installed["installationLauncher"] = ["source": "native-installer", "bundleId": InstallerHost.bundleID]
        try InstallerFiles.writeJSON(installed, to: staging.appendingPathComponent("installed-build.json"))
        try await quit()
        try InstallerFiles.commit(root: root, staging: staging, lock: lock)
        let launched = try await launch(destination)
        try cleanup()
        // The opened Mentra keeps running after this returns: it keeps the app lock under its own PID.
        if let launched { try lease.handOff(to: launched) }
        return destination
    } catch {
        if case InstallerError.recovery = error { throw error }
        try cleanup()
        throw error
    }
}

enum InstallerHost {
    static let bundleID = PRApp.installerID
    static let owner = "mentra-native-installer-v1"
    static var application: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/\(PRApp.installer)")
    }

    static var state: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/\(PRApp.name) Installer")
    }

    static func verify(_ app: URL) throws -> String {
        try InstallerFiles.requirePlainTree(app)
        let info = try PropertyListSerialization.propertyList(from: InstallerFiles.read(app.appendingPathComponent("Contents/Info.plist")), format: nil) as? [String: Any]
        let types = info?["CFBundleURLTypes"] as? [[String: Any]] ?? []
        guard info?["CFBundleIdentifier"] as? String == bundleID,
              info?["CFBundleExecutable"] as? String == "Installer",
              types.contains(where: { ($0["CFBundleURLSchemes"] as? [String])?.contains(PRApp.scheme) == true })
        else { throw InstallerError.invalid("This is not a \(PRApp.name) installer with support for PR links.") }
        try tool("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", "=identifier \"\(bundleID)\"", app.path])
        return try InstallerFiles.hash(app.appendingPathComponent("Contents/MacOS/Installer"))
    }

    /// A one-time bootstrap retains the already-running, OS-approved installer.
    /// CI requires Developer ID/notarization; this copy preserves its signature.
    /// It also allows an explicitly launched local signed development preview.
    /// Never replace a running helper or execute a helper fetched by a PR link.
    static func retain(_ runningBundle: URL) throws -> URL {
        guard let resolved = realpath(runningBundle.path, nil) else {
            throw InstallerError.invalid("Cannot locate the running installer bundle.")
        }
        let source = URL(fileURLWithPath: String(cString: resolved), isDirectory: true)
        free(resolved)
        let sourceHash = try verify(source)
        let destination = application
        let state = state
        try InstallerFiles.claim(state, owner: owner, bundleID: bundleID)
        let metadata = state.appendingPathComponent("installed-helper.json")
        if InstallerFiles.exists(destination) {
            let retained = try InstallerFiles.dictionary(InstallerFiles.read(metadata))
            let installedHash = try verify(destination)
            guard retained["bundleId"] as? String == bundleID,
                  retained["executableSha256"] as? String == installedHash
            else { throw InstallerError.invalid("The permanent \(PRApp.name) installer does not match its ownership record. Quit it and ask a maintainer to repair the installation.") }
            return destination
        }
        if InstallerFiles.exists(metadata) {
            throw InstallerError.invalid("The permanent installer is missing but its ownership record remains. Ask a maintainer to repair the installation.")
        }
        let applications = destination.deletingLastPathComponent()
        try InstallerFiles.requirePath(applications.deletingLastPathComponent(), directory: true)
        if !InstallerFiles.exists(applications) {
            try FileManager.default.createDirectory(at: applications, withIntermediateDirectories: false)
        }
        try InstallerFiles.requirePath(applications, directory: true)
        let lock = state.appendingPathComponent(".bootstrap-lock")
        do { try FileManager.default.createDirectory(at: lock, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]) }
        catch { throw InstallerError.invalid("Another installer bootstrap is running or needs recovery: \(lock.path)") }
        var preserveRecovery = false
        defer { if !preserveRecovery { try? FileManager.default.removeItem(at: lock) } }
        let staged = lock.appendingPathComponent(PRApp.installer)
        let stagedMetadata = lock.appendingPathComponent("installed-helper.json")
        var moved = false
        do {
            try tool("/usr/bin/ditto", [source.path, staged.path])
            guard try verify(staged) == sourceHash else { throw InstallerError.invalid("The retained installer copy differs from the running app.") }
            try InstallerFiles.writeJSON(["bundleId": bundleID, "executableSha256": sourceHash,
                                          "installedAt": ISO8601DateFormatter().string(from: Date())], to: stagedMetadata)
            guard !InstallerFiles.exists(destination), !InstallerFiles.exists(metadata) else {
                throw InstallerError.invalid("Another installer appeared during setup. Nothing was replaced.")
            }
            try InstallerFiles.move(staged, destination)
            moved = true
            try InstallerFiles.move(stagedMetadata, metadata)
            return destination
        } catch {
            let original = error
            do { if moved { try InstallerFiles.move(destination, staged) } }
            catch {
                preserveRecovery = true
                throw InstallerError.recovery("Installer setup could not roll back. Retain \(lock.path) for recovery: \(error.localizedDescription)")
            }
            if case InstallerError.recovery = original { preserveRecovery = true }
            throw original
        }
    }
}
