/**
 * @fileoverview useCapsuleAction — the page's one action, drawn by the Mentra App beside its own minimize and close.
 *
 * A miniapp has room for one control at the top right, and the capsule is already there. Declare the action and the
 * app draws it: the capsule's first button on a phone, a button in the column, under minimize and close, on a screen
 * with its status in a column at the side. Typical uses are Settings, the account, or Info:
 *
 *   useCapsuleAction({icon: "settings", label: "Settings", onPress: () => setPage("settings")})
 *
 * Pass `null` on a screen that has none (a sub-screen with Back, say). The icon is one of a fixed set the app draws
 * in its own style; `avatar` shows a person's initials instead.
 *
 * On a Mentra App that doesn't draw it, `MiniappHeader` draws it at its right (see `CapsuleActionButton`).
 */
import {useEffect, useRef} from "react"

import {declareChrome, retractChrome, type MiniappActionIcon} from "../chrome"

export interface CapsuleAction {
  icon: MiniappActionIcon
  /** What a screen reader says: "Settings". */
  label: string
  /** Initials drawn in place of the icon, as the account's picture. */
  avatar?: string
  onPress: () => void
}

export function useCapsuleAction(action: CapsuleAction | null | undefined): void {
  const owner = useRef({}).current
  const onPress = useRef(action?.onPress)
  onPress.current = action?.onPress
  const icon = action?.icon
  const label = action?.label
  const avatar = action?.avatar
  useEffect(() => {
    if (!icon || !label) return undefined
    declareChrome("action", owner, {icon, label, avatar, onPress: () => onPress.current?.()})
    return () => retractChrome("action", owner)
  }, [owner, icon, label, avatar])
}
