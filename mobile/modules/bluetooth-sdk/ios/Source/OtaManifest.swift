import CryptoKit
import Foundation

enum OtaManifestDefaults {
    // ASG builds before 39 ignore ota_start.ota_version_url, so SDK checks must
    // use the same legacy production manifest those glasses will install from.
    static let legacyProdOtaVersionUrl = "https://ota.mentraglass.com/prod_live_version.json"

    static func defaultOtaVersionUrl() throws -> String {
        let manifestUrl = GeneratedReleaseMetadata.otaManifestUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !manifestUrl.isEmpty else {
            throw BluetoothSdkError(
                code: "ota_manifest_unconfigured",
                message: "This source-built Bluetooth SDK has no embedded OTA manifest. Configure one with the debug API."
            )
        }
        return manifestUrl
    }
}

struct OtaManifestApp: Decodable {
    let versionCode: Int?
}

struct MtkPatch: Decodable {
    let startFirmware: String
    let endFirmware: String?

    enum CodingKeys: String, CodingKey {
        case startFirmware = "start_firmware"
        case endFirmware = "end_firmware"
    }
}

struct BesFirmware: Decodable {
    let version: String?
}

struct MtkFullOta: Decodable {
    let endFirmware: String?

    enum CodingKeys: String, CodingKey {
        case endFirmware = "end_firmware"
    }
}

struct OtaManifest: Decodable {
    let apps: [String: OtaManifestApp]?
    let mtkPatches: [MtkPatch]?
    let mtkFullOta: MtkFullOta?
    let besFirmware: BesFirmware?
    let versionCode: Int?

    enum CodingKeys: String, CodingKey {
        case apps
        case mtkPatches = "mtk_patches"
        case mtkFullOta = "mtk_full_ota"
        case besFirmware = "bes_firmware"
        case versionCode
    }
}

enum OtaManifestChecker {
    /// Package the stock Mentra glasses client installs as, and the key every apps-shaped
    /// manifest is pinned under. A client reporting any other package is a sideloaded build that
    /// this manifest cannot describe.
    static let asgClientPackage = "com.mentra.asg_client"

    static func normalizeHttpUrl(_ value: String) throws -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw BluetoothSdkError(code: "invalid_ota_url", message: "OTA version URL must be a non-empty http(s) URL.")
        }
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              url.host?.isEmpty == false
        else {
            throw BluetoothSdkError(code: "invalid_ota_url", message: "OTA version URL must be a valid http(s) URL.")
        }
        return url.absoluteString
    }

    static func fetchData(_ otaVersionUrl: String) async throws -> Data {
        guard let url = URL(string: otaVersionUrl) else {
            throw BluetoothSdkError(code: "invalid_ota_url", message: "OTA version URL must be a valid http(s) URL.")
        }
        let (data, response) = try await URLSession.shared.data(from: url)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw BluetoothSdkError(code: "ota_manifest_request_failed", message: "OTA manifest request failed.")
        }
        guard (200 ... 299).contains(httpResponse.statusCode) else {
            throw BluetoothSdkError(
                code: "ota_manifest_request_failed",
                message: "OTA manifest request failed with HTTP \(httpResponse.statusCode) for \(otaVersionUrl)."
            )
        }
        return data
    }

    private static let modelKey = "mentra_live"

    /// Mentra Live's manifest from `otaVersionUrl`, and the URL the glasses must get in ota_start,
    /// or nil when it names none. Releases pin an OTA index, `{mentra_live: {url, sha256},
    /// mentra_live_2: {...}}`: the manifest is Mentra Live's entry, checked against its sha256.
    /// An index names one model or both and holds nothing else (a PR build's may name Mentra Live 2
    /// alone for a while: no update). Any other file is a manifest itself (an older release with its nested
    /// mentra_live_2 pointer, a self-hosted bundle, an
    /// override); Mentra Live 2's (`product: "mentra-live-2"`) is not Mentra Live's. The SDK only
    /// updates Mentra Live: its checker reads Mentra Live's keys (ASG APK, MTK, BES).
    static func resolve(
        _ otaVersionUrl: String,
        fetch: (String) async throws -> Data = fetchData
    ) async throws -> (url: String, manifest: OtaManifest)? {
        let data = try await fetch(otaVersionUrl)
        let file = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        let indexModels: Set<String> = [modelKey, "mentra_live_2"]
        let isIndex = file.keys.contains { indexModels.contains($0) }
            && file.keys.allSatisfy { $0 == "releaseVersion" || indexModels.contains($0) }
        guard isIndex else {
            if file["product"] as? String == "mentra-live-2" { return nil }
            return (otaVersionUrl, try JSONDecoder().decode(OtaManifest.self, from: data))
        }
        guard let value = file[modelKey] else { return nil }
        guard let entry = value as? [String: Any],
              let url = entry["url"] as? String, url.hasPrefix("https://"),
              let sha256 = entry["sha256"] as? String,
              sha256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil
        else {
            throw BluetoothSdkError(code: "invalid_ota_manifest", message: "OTA index \(otaVersionUrl) has an invalid \(modelKey) entry.")
        }
        let manifest = try await fetch(url)
        let actual = SHA256.hash(data: manifest).map { String(format: "%02x", $0) }.joined()
        guard actual == sha256 else {
            throw BluetoothSdkError(code: "invalid_ota_manifest", message: "OTA manifest \(url) has sha256 \(actual), not \(sha256).")
        }
        return (url, try JSONDecoder().decode(OtaManifest.self, from: manifest))
    }

    static func hasUpdate(
        currentBuildNumber: String,
        currentMtkVersion: String,
        currentBesVersion: String,
        manifest: OtaManifest
    ) throws -> Bool {
        try hasApkUpdate(currentBuildNumber: currentBuildNumber, manifest: manifest) ||
            hasMtkUpdate(manifest, currentVersion: currentMtkVersion) ||
            hasBesUpdate(besFirmware: manifest.besFirmware, currentVersion: currentBesVersion)
    }

    static func hasMtkPatches(_ manifest: OtaManifest) -> Bool {
        !(manifest.mtkPatches?.isEmpty ?? true) || manifest.mtkFullOta != nil
    }

    static func hasBesFirmware(_ manifest: OtaManifest) -> Bool {
        manifest.besFirmware != nil
    }

    private static func latestAppInfo(_ manifest: OtaManifest) throws -> OtaManifestApp {
        if let app = manifest.apps?[asgClientPackage], app.versionCode != nil {
            return app
        }
        if let versionCode = manifest.versionCode {
            return OtaManifestApp(versionCode: versionCode)
        }
        throw BluetoothSdkError(code: "invalid_ota_manifest", message: "OTA manifest is missing ASG app versionCode.")
    }

    private static func hasApkUpdate(
        currentBuildNumber: String,
        manifest: OtaManifest
    ) throws -> Bool {
        guard let currentVersion = Int(currentBuildNumber) else {
            throw BluetoothSdkError(
                code: "invalid_glasses_version",
                message: "Cannot check OTA update because glasses build number is invalid."
            )
        }
        guard let serverVersion = try latestAppInfo(manifest).versionCode else {
            throw BluetoothSdkError(code: "invalid_ota_manifest", message: "OTA manifest is missing ASG app versionCode.")
        }
        // Only apps-shaped manifests are exact pins. A legacy top-level manifest (versionCode at
        // the root, no apps entry) is NOT a pin and stays strictly upgrade-only, matching the
        // engine TS checker and Kotlin.
        let isExactPin = manifest.apps?[asgClientPackage]?.versionCode != nil
        if !isExactPin {
            return serverVersion > currentVersion
        }
        // Exact pin: any mismatch is an update in either direction (downgrades take the
        // uninstall-then-reinstall detour on the glasses). A non-positive pin is only legitimate
        // in the frozen legacy rescue manifests that pre-39 glasses are checked against; for
        // modern glasses it means the manifest cannot verify anything, and that must surface as
        // an error — never as "no update". Mirrors the Kotlin OtaManifestChecker.
        if serverVersion <= 0 {
            if currentVersion >= 39 {
                throw BluetoothSdkError(
                    code: "invalid_ota_manifest",
                    message: "OTA manifest ASG pin is missing or zero; cannot verify update state."
                )
            }
            return false
        }
        // Exact match: already on the pin, no update.
        return serverVersion != currentVersion
    }

    private static func normalizeMtk(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "_").last ?? ""
    }

    /// The MTK this manifest pins: its full OTA's version, or else the one version its patches all end at.
    static func mtkTarget(_ manifest: OtaManifest) -> String? {
        if let end = manifest.mtkFullOta?.endFirmware { return normalizeMtk(end) }
        var target: String?
        for patch in manifest.mtkPatches ?? [] {
            let end = normalizeMtk(patch.endFirmware ?? "")
            if let target, target != end { return nil }
            target = end
        }
        return target
    }

    /// Whether the glasses would install the manifest's MTK: it differs from theirs, in either
    /// direction. They take the patch from theirs, or else the full OTA, which installs over any build.
    private static func hasMtkUpdate(_ manifest: OtaManifest, currentVersion: String) -> Bool {
        let current = normalizeMtk(currentVersion)
        guard let target = mtkTarget(manifest) else { return false }
        return current != target && current.range(of: "^[0-9]{8}(\\.[0-9]{1,9})?$", options: .regularExpression) != nil
    }

    private static func hasBesUpdate(besFirmware: BesFirmware?, currentVersion: String) throws -> Bool {
        guard let besFirmware else { return false }
        guard let serverVersion = besFirmware.version, !serverVersion.isEmpty else {
            throw BluetoothSdkError(code: "invalid_ota_manifest", message: "OTA manifest bes_firmware.version is missing.")
        }
        if currentVersion.isEmpty {
            return true
        }
        return serverVersion != currentVersion
    }
}
