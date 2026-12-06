/**
 * miniappGlobals — the window.MentraOS globals injected into miniapp WebViews
 * in the Mentra App on the phone, for this phone's screen and platform. The
 * script itself is `miniappGlobalsScript.ts`.
 */

import {Dimensions, Platform} from "react-native"

import {
  capsuleMenuRect,
  miniappGlobalsScript,
  type BuildMiniappGlobalsOptions,
  type CapsuleMenuRect,
} from "./miniappGlobalsScript"

export type {
  BuildMiniappGlobalsOptions,
  CapsuleMenuRect,
  MiniappColorScheme,
  MiniappSafeArea,
} from "./miniappGlobalsScript"

/** The capsule menu bounding rect in the WebView's own coordinate space; see `capsuleMenuRect`. */
export function getCapsuleMenuRect(topInsetOffset = 0, rightInsetOffset = 0): CapsuleMenuRect {
  return capsuleMenuRect(Dimensions.get("window").width, topInsetOffset, rightInsetOffset)
}

/** The script to inject into a miniapp WebView before its content loads; see `miniappGlobalsScript`. */
export function buildMiniappGlobalsScript(opts: BuildMiniappGlobalsOptions): string {
  return miniappGlobalsScript({...opts, platform: Platform.OS, screenWidth: Dimensions.get("window").width})
}
