@testable import EntraAuthCore
import XCTest

private final class FakePreferences: PreferenceDomains {
    var domains: [String: [String: Any]] = [:]
    func persistentDomain(forName name: String) -> [String: Any]? { domains[name] }
    func setPersistentDomain(_ domain: [String: Any], forName name: String) { domains[name] = domain }
    func removePersistentDomain(forName name: String) { domains[name] = nil }
}

final class AppDataWipeTests: XCTestCase {
    private let app = "com.mentra.mentra"
    private let company = EntraConfiguration(clientId: "client", authorityUrl: "https://login.example.test/organizations")
    private let preferences = FakePreferences()
    private var home = URL(fileURLWithPath: "/")

    override func setUpWithError() throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent("wipe-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try FileManager.default.removeItem(at: home) }

    @discardableResult
    private func write(_ path: String) throws -> URL {
        let file = home.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("data".utf8).write(to: file)
        return file
    }

    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    private func clear() -> [String] {
        AppDataWipe.clear(home: home, preferences: preferences, bundleIdentifier: app)
    }

    func testRemovesTheAppsFilesStoresCachesAndWebStorage() throws {
        let files = try [
            "Documents/mmkv/mmkv.default",
            "Documents/MentraPhotos/IMG_1/base.jpg",
            "Documents/.hidden",
            "Library/Application Support/BleQueue/queue.json",
            "Library/Caches/http/journal",
            "Library/WebKit/com.mentra.mentra/WebsiteData/LocalStorage/miniapp.sqlite3",
            "Library/Cookies/Cookies.binarycookies",
            "tmp/photo.jpg",
        ].map(write)

        XCTAssertEqual(clear(), [])
        for file in files { XCTAssertFalse(exists(file), file.path) }
        // iOS's own folders stay.
        for folder in ["Documents", "Library/Application Support", "Library/Caches", "tmp"] {
            XCTAssertTrue(exists(home.appendingPathComponent(folder)), folder)
        }
        XCTAssertFalse(exists(home.appendingPathComponent("Documents/mmkv")))
    }

    func testKeepsTheSdksOwnFolder() throws {
        let kept = try ["Library/.IntuneMAM/MAMPolicies.plist", "Library/.IntuneMAM/.kekc"].map(write)
        XCTAssertEqual(clear(), [])
        for file in kept { XCTAssertTrue(exists(file), file.path) }
    }

    /// Files and folders a person, a miniapp or a company can name after the SDK, the wipe's marker or the preferences.
    private let lookalikes = [
        "Documents/Intune-report.pdf",
        "Documents/.IntuneMAM/report.pdf",
        "Documents/mentra_blobs/personal/com.acme.intune/report.pdf",
        "Documents/lmas/com.acme.cmar/1.0.0/index.html",
        "Documents/mentra-wipe-pending",
        "Library/Caches/mentra_handoff/1/Intune-report.pdf",
        "Library/Caches/mentra_handoff/2/com.microsoft.intune.mam.sqlite",
        "Library/Caches/.IntuneMAM/report.pdf",
        "Library/Caches/com.mentra.mentra.plist",
        "Library/Application Support/IntuneMAM/report.pdf",
        "Library/Application Support/notes/mentra-wipe-pending",
        "Library/IntuneMAM/report.pdf",
        "Library/Preferences/MentraJS-com.acme.intune.plist",
        "tmp/cmar.jpg",
        "tmp/com.microsoft.com.mam/photo.jpg",
    ]

    func testAWipeDeletesFilesNamedAfterTheSdk() throws {
        let files = try lookalikes.map(write)
        let sdk = try write("Library/.IntuneMAM/MAMPolicies.plist")
        XCTAssertEqual(
            AppDataWipe.wipe(home: home, preferences: preferences, bundleIdentifier: app, configuration: company), []
        )
        for file in files { XCTAssertFalse(exists(file), file.path) }
        XCTAssertTrue(exists(sdk))
    }

    func testTheNextStartDeletesFilesNamedAfterTheSdk() throws {
        _ = AppDataWipe.wipe(home: home, preferences: preferences, bundleIdentifier: app, configuration: company)
        let files = try lookalikes.map(write)
        let sdk = try write("Library/.IntuneMAM/MAMPolicies.plist")
        AppDataWipe.finishPending(home: home, preferences: preferences, bundleIdentifier: app) { _ in }
        for file in files { XCTAssertFalse(exists(file), file.path) }
        XCTAssertTrue(exists(sdk))
    }

    func testALinkIsDeletedAndNotWhatItPointsTo() throws {
        let outside = home.appendingPathComponent("outside")
        let target = try write("outside/file")
        try FileManager.default.createDirectory(
            at: home.appendingPathComponent("Documents"), withIntermediateDirectories: true
        )
        let link = home.appendingPathComponent("Documents/link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)

        XCTAssertEqual(clear(), [])
        XCTAssertNil(try? FileManager.default.attributesOfItem(atPath: link.path))
        XCTAssertTrue(exists(target))
    }

    func testClearsPreferencesButTheSdksAndTheDeviceManagements() throws {
        preferences.domains = [
            app: [
                "theme": "dark",
                "last-file": "Intune-report.pdf",
                "draft-com.microsoft.intune.report": "work",
                "intune_app_protection_enrollment_id_V1": "ids",
                "com.microsoft.intune.wipe.info.identity": "person",
                "com.microsoft.com.mam.adalClientIdOverride": "client",
                "com.apple.configuration.managed": ["workEmail": "person@acme.test"],
            ],
            "MentraJS-com.mentra.notes": ["note": "work"],
            "MentraJS-com.acme.intune": ["note": "work"],
        ]
        try write("Library/Preferences/MentraJS-com.mentra.notes.plist")
        try write("Library/Preferences/MentraJS-com.acme.intune.plist")
        try write("Library/Preferences/\(app).plist")

        XCTAssertEqual(clear(), [])
        XCTAssertEqual(
            preferences.domains[app]?.keys.sorted(),
            [
                "com.apple.configuration.managed", "com.microsoft.com.mam.adalClientIdOverride",
                "com.microsoft.intune.wipe.info.identity", "intune_app_protection_enrollment_id_V1",
            ]
        )
        XCTAssertEqual(preferences.domains.keys.sorted(), [app])
    }

    func testTheNextStartDeletesWhatWasWrittenAfterTheWipeThenTheMarker() throws {
        try write("Documents/mmkv/mmkv.default")
        XCTAssertEqual(
            AppDataWipe.wipe(home: home, preferences: preferences, bundleIdentifier: app, configuration: company), []
        )
        // The process wrote what it held in memory back before it ended.
        let resurrected = try write("Documents/mmkv/mmkv.default")
        let marker = home.appendingPathComponent("Library/Application Support/\(AppDataWipe.pendingName)")
        XCTAssertTrue(exists(marker))

        var finished: [EntraConfiguration?] = []
        for _ in 0 ..< 2 {
            AppDataWipe.finishPending(home: home, preferences: preferences, bundleIdentifier: app) { finished.append($0) }
        }
        XCTAssertEqual(finished, [company])
        XCTAssertFalse(exists(resurrected))
        XCTAssertFalse(exists(marker))
    }

    func testAWipeWithNoConfigurationIsFinishedToo() {
        _ = AppDataWipe.wipe(home: home, preferences: preferences, bundleIdentifier: app, configuration: nil)
        var finished: [EntraConfiguration?] = []
        AppDataWipe.finishPending(home: home, preferences: preferences, bundleIdentifier: app) { finished.append($0) }
        XCTAssertEqual(finished, [nil])
    }

    func testWithoutAWipeAStartTouchesNothing() throws {
        let kept = try ["Documents/mmkv/mmkv.default", "Library/Caches/image.jpg"].map(write)
        preferences.domains = [app: ["theme": "dark"]]
        AppDataWipe.finishPending(home: home, preferences: preferences, bundleIdentifier: app) { _ in
            XCTFail("nothing to finish")
        }
        for file in kept { XCTAssertTrue(exists(file), file.path) }
        XCTAssertEqual(preferences.domains[app]?.keys.sorted(), ["theme"])
    }

    func testOnlyTheAppsOwnKeychainItemsGo() {
        func removes(_ group: String, _ service: String?) -> Bool {
            AppDataWipe.removesKeychainItem(accessGroup: group, service: service, bundleIdentifier: app)
        }
        XCTAssertTrue(removes("TEAM.com.mentra.mentra", "cloud:no-auth"))
        XCTAssertTrue(removes("TEAM.com.mentra.mentra", nil))
        // Other apps' and Microsoft's groups.
        XCTAssertFalse(removes("TEAM.com.mentra.mentra.dev", "cloud:no-auth"))
        XCTAssertFalse(removes("TEAM.com.microsoft.adalcache", "token"))
        XCTAssertFalse(removes("TEAM.com.microsoft.intune.mam", "policy"))
        // A name like the SDK's keeps nothing in the app's group; only the phone's own ID stays there.
        XCTAssertTrue(removes("TEAM.com.mentra.mentra", "intune-cmar:no-auth"))
        XCTAssertTrue(removes("TEAM.com.mentra.mentra", "com.mentra.fleet.other:no-auth"))
        XCTAssertFalse(removes("TEAM.com.mentra.mentra", "com.mentra.fleet:no-auth"))
    }
}
