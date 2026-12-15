import {useCallback, useRef, useState} from "react"

/**
 * Hidden developer mode, toggled by tapping the version at the foot of
 * Settings {@link TAPS} times in a row, as a phone's About screen unlocks its
 * developer options. Developer-only chrome (cloud transport status, debug
 * trays) stays hidden until this flips on, keeping the default UI looking like
 * a native app rather than a debug console.
 *
 * The flag lives in memory only — it resets on reload, which is the right
 * default for a debug affordance nobody should land in by accident.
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
