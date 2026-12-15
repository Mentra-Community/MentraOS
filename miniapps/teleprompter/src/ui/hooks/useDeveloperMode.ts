import {useCallback, useRef, useState} from "react"

/**
 * Hidden developer mode, toggled by tapping the version at the foot of
 * Settings {@link TAPS} times in a row, as a phone's About screen unlocks its
 * developer options. Surfaces a small debug footer (cursor / line position)
 * without cluttering the default UI.
 *
 * In-memory only — resets on reload, the right default for a debug affordance.
 */
const TAPS = 7
/** Taps further apart than this start the count again. */
const TAP_GAP_MS = 1500

export function useDeveloperMode(): {developerMode: boolean; onVersionTap: () => void} {
  const [developerMode, setDeveloperMode] = useState(false)
  const taps = useRef({count: 0, last: 0})

  const onVersionTap = useCallback(() => {
    const now = Date.now()
    const count = now - taps.current.last > TAP_GAP_MS ? 1 : taps.current.count + 1
    taps.current = {count: count >= TAPS ? 0 : count, last: now}
    if (count >= TAPS) setDeveloperMode((on) => !on)
  }, [])

  return {developerMode, onVersionTap}
}
