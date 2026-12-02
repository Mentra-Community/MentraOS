const packageJson = require("../../../package.json")
const {
  applyBluetoothSdkEntitlements,
  applyBluetoothSdkInfoPlist,
  INFO_SDK_VERSION,
  INFO_ANALYTICS_ENVIRONMENT,
  ONNXRUNTIME_C_PODSPEC,
  ensureOnnxRuntimePod,
} = require("../withIos")

describe("Bluetooth SDK iOS config", () => {
  it("adds the fast link's entitlements beside the app's own", () => {
    expect(applyBluetoothSdkEntitlements({"keychain-access-groups": ["group"]})).toEqual({
      "keychain-access-groups": ["group"],
      "com.apple.developer.networking.HotspotConfiguration": true,
      "com.apple.developer.networking.wifi-info": true,
    })
  })

  it("explains Local Network access unless the app already does", () => {
    expect(applyBluetoothSdkInfoPlist({}, undefined).NSLocalNetworkUsageDescription).toBeTruthy()
    expect(
      applyBluetoothSdkInfoPlist({NSLocalNetworkUsageDescription: "The app's own words"}, undefined)
        .NSLocalNetworkUsageDescription,
    ).toBe("The app's own words")
  })

  it("stamps the package version into Info.plist for workspace builds", () => {
    const infoPlist = applyBluetoothSdkInfoPlist({}, undefined)

    expect(infoPlist[INFO_SDK_VERSION]).toBe(packageJson.version)
  })

  it("preserves analytics configuration while stamping the SDK version", () => {
    const infoPlist = applyBluetoothSdkInfoPlist(
      {
        MentraBluetoothSdkPostHogApiKey: "stale-key",
        MentraBluetoothSdkPostHogHost: "https://stale.example.com",
      },
      {analytics: false},
    )

    expect(infoPlist).toMatchObject({
      [INFO_SDK_VERSION]: packageJson.version,
      MentraBluetoothSdkAnalyticsDisabled: true,
    })
    expect(infoPlist).not.toHaveProperty("MentraBluetoothSdkPostHogApiKey")
    expect(infoPlist).not.toHaveProperty("MentraBluetoothSdkPostHogHost")
  })

  it("stamps the host environment and clears a stale one when unset", () => {
    const stamped = applyBluetoothSdkInfoPlist({}, {analytics: {environment: "Staging"}})
    expect(stamped[INFO_ANALYTICS_ENVIRONMENT]).toBe("staging")
    expect(stamped).not.toHaveProperty("MentraBluetoothSdkAnalyticsDisabled")

    const cleared = applyBluetoothSdkInfoPlist({[INFO_ANALYTICS_ENVIRONMENT]: "prod"}, {analytics: true})
    expect(cleared).not.toHaveProperty(INFO_ANALYTICS_ENVIRONMENT)
    expect(cleared.MentraBluetoothSdkAnalyticsDisabled).toBe(false)
  })

  it("declares Bluetooth background execution so reconnects complete while the phone is locked", () => {
    const infoPlist = applyBluetoothSdkInfoPlist({}, undefined)

    expect(infoPlist.UIBackgroundModes).toEqual(["bluetooth-central"])
  })

  it("merges into the app's existing background modes without duplicating them", () => {
    const withAudio = applyBluetoothSdkInfoPlist({UIBackgroundModes: ["audio", "location"]}, undefined)
    expect(withAudio.UIBackgroundModes).toEqual(["audio", "location", "bluetooth-central"])

    const alreadyDeclared = applyBluetoothSdkInfoPlist(
      {UIBackgroundModes: ["bluetooth-central", "audio"]},
      undefined,
    )
    expect(alreadyDeclared.UIBackgroundModes).toEqual(["bluetooth-central", "audio"])
  })

  it("rejects a malformed UIBackgroundModes value instead of dropping the app's modes", () => {
    expect(() => applyBluetoothSdkInfoPlist({UIBackgroundModes: "audio"}, undefined)).toThrow(
      "UIBackgroundModes must be an array",
    )
  })

  it("takes onnxruntime-c from Mentra's copy of the pod, once, inside the app's target", () => {
    const podfile = "platform :ios, '15.1'\n\ntarget 'App' do\n  use_expo_modules!\nend\n"
    const once = ensureOnnxRuntimePod(podfile)
    expect(once).toContain(`target 'App' do\n  # The Bluetooth SDK's speech models`)
    expect(once).toContain(`  pod 'onnxruntime-c', :podspec => '${ONNXRUNTIME_C_PODSPEC}'\n`)
    expect(ensureOnnxRuntimePod(once)).toBe(once)
  })

  it("leaves an app that names its own onnxruntime-c source as it is", () => {
    const podfile = "target 'App' do\n  pod 'onnxruntime-c', :path => '../vendor/onnxruntime-c'\nend\n"
    expect(ensureOnnxRuntimePod(podfile)).toBe(podfile)
  })
})
