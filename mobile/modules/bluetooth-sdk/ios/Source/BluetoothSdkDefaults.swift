import Foundation

/// Defaults for the public Bluetooth SDK surface.
enum BluetoothSdkDefaults {
    static var sdkVersion: String? {
        // Release exports replace the source placeholder; Expo builds stamp the host Info.plist.
        normalizedSdkVersion(swiftPackageSdkVersion)
            ?? normalizedSdkVersion(Bundle.main.object(forInfoDictionaryKey: infoSdkVersionKey) as? String)
    }

    static let voiceActivityDetectionEnabled = false
    static let loudnessGateEnabled = true
    static let voiceActivityDetectionStrictness = VoiceActivityDetectionStrictness.medium

    /// Must match the Mentra App defaults (wear detection on, the 20-minute
    /// unworn power-off off). We re-push every Bluetooth setting on connect, so
    /// these reach every pair the app touches.
    static let wearDetectionEnabled = true
    static let unwornPowerOffEnabled = false
    private static let infoSdkVersionKey = "MentraBluetoothSdkVersion"
    private static let swiftPackageSdkVersion = "__MENTRA_BLUETOOTH_SDK_VERSION__"
    private static let swiftPackageSdkVersionPlaceholder = "__MENTRA" + "_BLUETOOTH_SDK_VERSION__"

    private static func normalizedSdkVersion(_ value: String?) -> String? {
        guard let value else {
            return nil
        }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != swiftPackageSdkVersionPlaceholder
        else {
            return nil
        }
        return trimmed
    }
}
