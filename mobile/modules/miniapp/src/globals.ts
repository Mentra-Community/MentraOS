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

/** The keyboard as the host reports it. */
export interface MiniappKeyboard {
  /** How much of the WebView the keyboard covers, up from its bottom edge, in CSS pixels; 0 while it is down. */
  inset: number
  /** How long the keyboard takes to get there, in milliseconds; 0 when the system doesn't say. */
  duration: number
}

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
  /**
   * Where the keyboard is, once it has come up under a loaded page, from a host with `"keyboard_inset"` in its
   * `capabilities`. Updates arrive with `MENTRAOS_KEYBOARD_EVENT`; see `useKeyboardInset()`.
   */
  keyboard?: MiniappKeyboard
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

/**
 * In `capabilities` when the host tells the page where the keyboard is: the Mentra App on iPhone, whose WebView keeps
 * its size under the keyboard. Without it, the page's own size is all there is: Android's WebView shrinks to above the
 * keyboard, and a browser preview has none.
 */
export const MENTRAOS_KEYBOARD_CAPABILITY = "keyboard_inset"

/**
 * Dispatched on `window` as the keyboard starts to come up, change height or go down, with the new `MiniappKeyboard`
 * as its `detail`. `window.MentraOS.keyboard` and the `--mentra-keyboard-inset` and `--mentra-keyboard-duration` CSS
 * variables have the same values by then.
 */
export const MENTRAOS_KEYBOARD_EVENT = "mentraos:keyboard"

/** Reads window.MentraOS safely — returns an empty object if not set. */
export function getMentraOSGlobals(): MentraOSGlobals {
  if (typeof window === "undefined") return {}
  return window.MentraOS ?? {}
}
