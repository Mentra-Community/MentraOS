/**
 * @fileoverview Shape of window.MentraOS, injected by the host MentraOS app
 * before the miniapp's content loads. Miniapp authors generally won't read
 * this directly — use the typed React hooks (useSafeArea, etc.) instead.
 */

export interface MiniappSafeAreaInsets {
  top: number
  bottom: number
  left: number
  right: number
}

export interface MiniappCapsuleMenuRect {
  top: number
  right: number
  bottom: number
  left: number
  width: number
  height: number
}

export type MiniappColorScheme = "light" | "dark"

export interface MentraOSGlobals {
  /** Package id the host assigned to this miniapp (e.g. "com.mentra.example"). */
  packageName?: string
  /** "ios" | "android" | other. */
  platform?: string
  /**
   * Capabilities the host exposes to this miniapp (e.g. ["share", "open_url"]). `"chrome"` when it draws the Back,
   * action and tabs the page declares.
   */
  capabilities?: string[]
  /** Host marker for a local miniapp running in the Mentra App on the phone. */
  miniappLocal?: boolean
  /** True when the miniapp is running via the dev workflow (QR sideload). */
  miniappDeveloperMode?: boolean
  /** Safe-area insets around the WebView content. Miniapps should pad accordingly. */
  safeAreaInsets?: MiniappSafeAreaInsets
  /**
   * Bounding rect (in CSS pixels) of the floating capsule menu the host draws
   * over the WebView. The menu lives in the top-right and miniapps should
   * avoid placing interactive elements beneath it.
   */
  capsuleMenu?: MiniappCapsuleMenuRect
  /**
   * The side of the screen that has its status in a column (iPhone Duo folded, or opened in landscape), where the
   * host draws the capsule and the page's Back, action and tabs instead of over the page; null on every other screen.
   * The page already keeps clear of it through `safeAreaInsets`.
   */
  sideColumn?: "left" | "right" | null
  /**
   * The host's current color scheme. Miniapps can follow this to match the
   * phone's appearance. Updates at runtime arrive via the session's
   * `colorScheme` event — see `useColorScheme()` in @mentra/miniapp/react.
   */
  colorScheme?: MiniappColorScheme
}

declare global {
  interface Window {
    MentraOS?: MentraOSGlobals
  }
}

/**
 * Dispatched on `window` when the host updates `safeAreaInsets`, `capsuleMenu` and `sideColumn` under a loaded page: a
 * foldable folding or unfolding, the phone rotating, or the capsule gaining the page's action. The CSS variables
 * (`--mentra-safe-*`, `--mentra-capsule-*`) follow by themselves.
 */
export const MENTRAOS_LAYOUT_EVENT = "mentraos:layout"

/** Reads window.MentraOS safely — returns an empty object if not set. */
export function getMentraOSGlobals(): MentraOSGlobals {
  if (typeof window === "undefined") return {}
  return window.MentraOS ?? {}
}
