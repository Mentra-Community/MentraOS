/**
 * miniappGlobals — the window.MentraOS globals injected into miniapp WebViews
 * in the Mentra App on the phone, for this phone's screen and platform. The
 * script itself is `miniappGlobalsScript.ts`.
 */

import {Dimensions, Platform} from "react-native"

import {
  capsuleMenuRect,
  sideColumnEdge,
  miniappGlobalsScript,
  miniappLayoutUpdateScript,
  type BuildMiniappGlobalsOptions,
  type CapsuleMenuRect,
  type MiniappLayoutOptions,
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

export {sideColumnEdge}
export {
  SIDE_COLUMN_AXIS,
  SIDE_COLUMN_CAPSULE_TOP,
  SIDE_COLUMN_CONTROL,
  SIDE_COLUMN_GAP,
  SIDE_COLUMN_RAIL_BOTTOM,
} from "./miniappGlobalsScript"

/** The script to inject into a miniapp WebView before its content loads; see `miniappGlobalsScript`. */
export function buildMiniappGlobalsScript(opts: BuildMiniappGlobalsOptions): string {
  return miniappGlobalsScript({...opts, platform: Platform.OS, screenWidth: Dimensions.get("window").width})
}

/** The script that gives a loaded miniapp page the window's new insets and capsule menu; see `miniappLayoutUpdateScript`. */
export function buildMiniappLayoutUpdateScript(opts: Omit<MiniappLayoutOptions, "screenWidth">): string {
  return miniappLayoutUpdateScript({...opts, screenWidth: Dimensions.get("window").width})
}
