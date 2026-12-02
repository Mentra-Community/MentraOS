import {execSync} from "child_process"
import fs from "fs"
import path from "path"

import {IOSConfig, type ConfigPlugin, withDangerousMod, withEntitlementsPlist, withInfoPlist, withPodfile} from "expo/config-plugins"

import {type BluetoothSdkPluginProps} from "./index"
import {resolveAnalyticsProps} from "./analyticsProps"

const BLUETOOTH_SDK_EXPO_ADAPTER_ENV = "MENTRA_BLUETOOTH_SDK_INCLUDE_EXPO_ADAPTER"
const BLUETOOTH_SDK_EXPO_ADAPTER_LINE = `ENV['${BLUETOOTH_SDK_EXPO_ADAPTER_ENV}'] ||= '1'`
const INFO_ANALYTICS_DISABLED = "MentraBluetoothSdkAnalyticsDisabled"
export const INFO_ANALYTICS_ENVIRONMENT = "MentraBluetoothSdkAnalyticsEnvironment"
export const INFO_SDK_VERSION = "MentraBluetoothSdkVersion"
const STALE_INFO_POSTHOG_API_KEY = "MentraBluetoothSdkPostHogApiKey"
const STALE_INFO_POSTHOG_HOST = "MentraBluetoothSdkPostHogHost"
/** Lets iOS complete the SDK's pending reconnect, and deliver BLE events, while the app is suspended. */
export const IOS_BLUETOOTH_BACKGROUND_MODE = "bluetooth-central"
/** The fast link joins the glasses' hotspot and verifies the phone's address on it. */
export const IOS_FAST_LINK_ENTITLEMENTS = [
  "com.apple.developer.networking.HotspotConfiguration",
  "com.apple.developer.networking.wifi-info",
] as const
const LOCAL_NETWORK_DESCRIPTION = "Photos come from your glasses over their Wi-Fi."

const ensureBluetoothSdkExpoAdapterPodEnv = (podfile: string): string => {
  if (podfile.includes(BLUETOOTH_SDK_EXPO_ADAPTER_ENV)) {
    return podfile
  }

  const insertion = [
    "  # Expo apps need the SDK's Expo module adapter so autolinking can register BluetoothSdk.",
    `  ${BLUETOOTH_SDK_EXPO_ADAPTER_LINE}`,
    "",
  ].join("\n")

  return podfile.replace(/(target\s+['"][^'"]+['"]\s+do\n)/, `$1${insertion}`)
}

/**
 * onnxruntime's C library (the `onnxruntime-c` pod the SDK depends on), from Mentra's copy of the pod: the copy
 * CocoaPods downloaded from download.onnxruntime.ai, the pod's own source, which can be unreachable. The podspec is
 * Microsoft's, with its source pointing at the copy and its sha256.
 */
export const ONNXRUNTIME_C_PODSPEC =
  "https://artifactscdn.mentraglass.com/Mentra-Community/MentraOS/releases/onnxruntime-c-1.18.0/onnxruntime-c.podspec.json"

/** The app's Podfile takes onnxruntime-c from Mentra's copy, unless it already names a source for it. */
export const ensureOnnxRuntimePod = (podfile: string): string => {
  if (/^\s*pod\s+['"]onnxruntime-c['"]/m.test(podfile)) {
    return podfile
  }

  const insertion = [
    "  # The Bluetooth SDK's speech models run on onnxruntime's C library, from Mentra's copy of its pod.",
    `  pod 'onnxruntime-c', :podspec => '${ONNXRUNTIME_C_PODSPEC}'`,
    "",
  ].join("\n")

  return podfile.replace(/(target\s+['"][^'"]+['"]\s+do\n)/, `$1${insertion}`)
}

const withXcodeEnvLocal: ConfigPlugin = (config) => {
  return withDangerousMod(config, [
    "ios",
    async (config) => {
      try {
        // Get node executable path
        const nodeExecutable = execSync("which node", {encoding: "utf-8"}).trim()

        // Path to .xcode.env.local
        const iosPath = path.join(config.modRequest.platformProjectRoot)
        const xcodeEnvLocalPath = path.join(iosPath, ".xcode.env.local")

        // Content to write
        const content = `export NODE_BINARY=${nodeExecutable}\n`

        // Write or append to .xcode.env.local
        if (fs.existsSync(xcodeEnvLocalPath)) {
          const existingContent = fs.readFileSync(xcodeEnvLocalPath, "utf-8")
          if (!existingContent.includes("NODE_BINARY")) {
            fs.appendFileSync(xcodeEnvLocalPath, content)
          }
        } else {
          fs.writeFileSync(xcodeEnvLocalPath, content)
        }
      } catch (error) {
        console.warn("Failed to create .xcode.env.local:", error)
      }

      return config
    },
  ])
}

export function applyBluetoothSdkInfoPlist(
  infoPlist: IOSConfig.InfoPlist,
  props: BluetoothSdkPluginProps | undefined,
): IOSConfig.InfoPlist {
  const packageJson = require("../../package.json") as {version?: unknown}
  const sdkVersion = typeof packageJson.version === "string" ? packageJson.version.trim() : ""
  if (!sdkVersion) {
    throw new Error("@mentra/bluetooth-sdk package.json is missing a version")
  }

  const analytics = resolveAnalyticsProps(props)

  delete infoPlist[INFO_ANALYTICS_DISABLED]
  delete infoPlist[INFO_ANALYTICS_ENVIRONMENT]
  delete infoPlist[STALE_INFO_POSTHOG_API_KEY]
  delete infoPlist[STALE_INFO_POSTHOG_HOST]

  infoPlist[INFO_SDK_VERSION] = sdkVersion
  // The fast link reaches the glasses on the local network; an app's own wording wins.
  infoPlist.NSLocalNetworkUsageDescription ??= LOCAL_NETWORK_DESCRIPTION

  // Merge, never replace: apps may also declare audio, location or other modes.
  const declaredModes = infoPlist.UIBackgroundModes
  if (declaredModes !== undefined && !Array.isArray(declaredModes)) {
    throw new Error("ios.infoPlist.UIBackgroundModes must be an array of background mode strings")
  }
  const backgroundModes: string[] = declaredModes ?? []
  if (!backgroundModes.includes(IOS_BLUETOOTH_BACKGROUND_MODE)) {
    infoPlist.UIBackgroundModes = [...backgroundModes, IOS_BLUETOOTH_BACKGROUND_MODE]
  }
  if (analytics.disabled !== undefined) {
    infoPlist[INFO_ANALYTICS_DISABLED] = analytics.disabled
  }
  if (analytics.environment !== undefined) {
    infoPlist[INFO_ANALYTICS_ENVIRONMENT] = analytics.environment
  }

  return infoPlist
}

function withBluetoothSdkInfoPlist(config: any, props: BluetoothSdkPluginProps | undefined) {
  return withInfoPlist(config, (config) => {
    config.modResults = applyBluetoothSdkInfoPlist(config.modResults, props)
    return config
  })
}

/** The entitlements the fast link needs, beside whatever else the app declares. */
export function applyBluetoothSdkEntitlements<T extends Record<string, unknown>>(entitlements: T): T {
  for (const key of IOS_FAST_LINK_ENTITLEMENTS) (entitlements as Record<string, unknown>)[key] = true
  return entitlements
}

export const withIosConfiguration: ConfigPlugin<BluetoothSdkPluginProps> = (config, props) => {
  config = withPodfile(config, (config) => {
    config.modResults.contents = ensureOnnxRuntimePod(ensureBluetoothSdkExpoAdapterPodEnv(config.modResults.contents))
    return config
  })
  config = withBluetoothSdkInfoPlist(config, props)
  config = withEntitlementsPlist(config, (config) => {
    config.modResults = applyBluetoothSdkEntitlements(config.modResults)
    return config
  })

  if (props?.node) {
    config = withXcodeEnvLocal(config)
  }
  return config
}
