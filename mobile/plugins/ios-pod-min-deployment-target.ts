import fs from "fs"
import path from "path"

import {ConfigPlugin, withDangerousMod} from "@expo/config-plugins"

/**
 * Xcode 27 rejects IPHONEOS_DEPLOYMENT_TARGET below 15.0 (Xcode 26: below
 * 12.0). Several CocoaPods (SWCompression, Sentry, BitByteData, …) still ship
 * resource-bundle targets pinned to 11.0, which fails `xcodebuild` with:
 *
 *   The iOS deployment target 'IPHONEOS_DEPLOYMENT_TARGET' is set to 11.0,
 *   but the range of supported deployment target versions is 15.0 to 27.2.99.
 *
 * expo-build-properties only lifts the app target + `platform :ios`. This hook
 * floors every Pods target after `pod install` generates them.
 *
 * This block must run AFTER react_native_post_install, which sets pods'
 * deployment targets itself.
 */

const MARKER_BEGIN = "# @generated begin ios-pod-min-deployment-target"
const MARKER_END = "# @generated end ios-pod-min-deployment-target"
const MIN_DEPLOYMENT_TARGET = "15.0"

function minDeploymentTargetRuby(): string {
  return [
    `    ${MARKER_BEGIN} (DO NOT MODIFY — plugins/ios-pod-min-deployment-target.ts)`,
    `    installer.pods_project.targets.each do |target|`,
    `      target.build_configurations.each do |config|`,
    `        current = config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']`,
    `        if current.nil? || current.to_f < ${MIN_DEPLOYMENT_TARGET}`,
    `          config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${MIN_DEPLOYMENT_TARGET}'`,
    `        end`,
    `      end`,
    `    end`,
    `    ${MARKER_END}`,
  ].join("\n")
}

const withIosPodMinDeploymentTarget: ConfigPlugin = (config) => {
  return withDangerousMod(config, [
    "ios",
    async (cfg) => {
      const podfilePath = path.join(cfg.modRequest.platformProjectRoot, "Podfile")
      if (!fs.existsSync(podfilePath)) {
        throw new Error(`[ios-pod-min-deployment-target] Podfile not found at ${podfilePath}`)
      }
      let contents = fs.readFileSync(podfilePath, "utf8")

      if (contents.includes(MARKER_BEGIN)) {
        const re = new RegExp(`\\n? *${MARKER_BEGIN}[\\s\\S]*?${MARKER_END}\\n?`, "g")
        contents = contents.replace(re, "\n")
      }

      const anchor = /react_native_post_install\(\n(?:[ \t]*.*\n)*?[ \t]*\)\n/
      if (!anchor.test(contents)) {
        throw new Error(`[ios-pod-min-deployment-target] no react_native_post_install(...) in Podfile`)
      }
      contents = contents.replace(anchor, (m) => `${m}${minDeploymentTargetRuby()}\n`)
      fs.writeFileSync(podfilePath, contents, "utf8")
      return cfg
    },
  ])
}

export default withIosPodMinDeploymentTarget
