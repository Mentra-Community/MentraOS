/**
 * @fileoverview useSafeArea — React hook exposing the host's safe-area insets
 * and the capsule menu rect to miniapp UIs.
 *
 * The host injects these via window.MentraOS before content loads, and updates
 * them when the window changes under a loaded page (a foldable folding or
 * unfolding, or the phone rotating), then dispatches `mentraos:layout` on
 * `window`. This hook reads them at mount and again on each such event.
 */

import {useEffect, useState} from "react"

import {
  getMentraOSGlobals,
  MENTRAOS_LAYOUT_EVENT,
  type MiniappCapsuleMenuRect,
  type MiniappSafeAreaInsets,
} from "../globals"

const EMPTY_INSETS: MiniappSafeAreaInsets = {top: 0, bottom: 0, left: 0, right: 0}

export interface UseSafeAreaResult {
  /** Pixel insets around the WebView content. Apply as padding on your root element. */
  insets: MiniappSafeAreaInsets
  /**
   * Bounding rect of the host's floating capsule menu (top-right overlay).
   * Null when the host doesn't render one (e.g. older builds). Use this to
   * avoid placing clickable content underneath the menu.
   */
  capsuleMenu: MiniappCapsuleMenuRect | null
  /**
   * The side of the screen with its status in a column, where the host draws the capsule and the page's Back, action
   * and tabs; null on every other screen. `insets` already keep the page clear of it.
   */
  sideColumn: "left" | "right" | null
}

function readSafeArea(): UseSafeAreaResult {
  const globals = getMentraOSGlobals()
  return {
    insets: globals.safeAreaInsets ?? EMPTY_INSETS,
    capsuleMenu: globals.capsuleMenu ?? null,
    sideColumn: globals.sideColumn ?? null,
  }
}

export function useSafeArea(): UseSafeAreaResult {
  const [result, setResult] = useState<UseSafeAreaResult>(readSafeArea)
  useEffect(() => {
    if (typeof window === "undefined") return
    const update = () => setResult(readSafeArea())
    window.addEventListener(MENTRAOS_LAYOUT_EVENT, update)
    return () => window.removeEventListener(MENTRAOS_LAYOUT_EVENT, update)
  }, [])
  return result
}
