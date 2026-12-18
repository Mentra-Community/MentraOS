/**
 * @fileoverview useKeyboardInset — React hook for how much of the miniapp's WebView the keyboard covers.
 *
 * On iPhone the WebView keeps its size under the keyboard, and WebKit doesn't reliably tell the page how much of it the
 * keyboard covers, so the Mentra App does: it sets `window.MentraOS.keyboard` and dispatches `mentraos:keyboard` on
 * `window` as the keyboard starts to move. This hook reads it at mount and again on each such event.
 */

import {useEffect, useState} from "react"

import {getMentraOSGlobals, MENTRAOS_KEYBOARD_CAPABILITY, MENTRAOS_KEYBOARD_EVENT} from "../globals"

export interface UseKeyboardInsetResult {
  /**
   * How much of the WebView the keyboard covers, up from its bottom edge, in CSS pixels: 0 while it's down. Keep
   * your input and what it's about above it, such as by padding your root's bottom by it.
   */
  inset: number
  /** How long the keyboard takes to get there, in milliseconds, to move with it; 0 when the system doesn't say. */
  duration: number
  /**
   * Whether the host reports the keyboard. False in a Mentra App from before it did, on Android, whose WebView
   * shrinks to above the keyboard by itself, and in a browser: `inset` stays 0 there.
   */
  reported: boolean
}

function readKeyboard(): UseKeyboardInsetResult {
  const globals = getMentraOSGlobals()
  return {
    inset: globals.keyboard?.inset ?? 0,
    duration: globals.keyboard?.duration ?? 0,
    reported: globals.capabilities?.includes(MENTRAOS_KEYBOARD_CAPABILITY) === true,
  }
}

export function useKeyboardInset(): UseKeyboardInsetResult {
  const [result, setResult] = useState<UseKeyboardInsetResult>(readKeyboard)
  useEffect(() => {
    if (typeof window === "undefined") return
    const update = () =>
      setResult((last) => {
        const next = readKeyboard()
        return next.inset === last.inset && next.duration === last.duration && next.reported === last.reported
          ? last
          : next
      })
    // What changed between the first render and this effect.
    update()
    window.addEventListener(MENTRAOS_KEYBOARD_EVENT, update)
    return () => window.removeEventListener(MENTRAOS_KEYBOARD_EVENT, update)
  }, [])
  return result
}
