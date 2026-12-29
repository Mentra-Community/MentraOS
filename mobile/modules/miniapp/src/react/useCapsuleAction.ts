/**
 * @fileoverview useCapsuleAction — the page's actions, drawn by the Mentra App in its capsule beside its own minimize
 * and close.
 *
 * A miniapp's top right is the capsule's. Declare an action, or a few, and the app draws them: on a phone, the capsule
 * always has a "…" button before minimize, which opens your Settings action (or your first, if none is Settings) and
 * stays put while a page declares none, such as Settings itself; any others slide in before it. In a side column they
 * go under close and minimize. Typical uses are Settings, the account, or Info:
 *
 *   useCapsuleAction({icon: "settings", label: "Settings", onPress: () => setPage("settings")})
 *   useCapsuleAction([
 *     {id: "search", icon: "search", label: "Search", onPress: openSearch},
 *     {id: "settings", icon: "settings", label: "Settings", onPress: () => setPage("settings")},
 *   ])
 *
 * The capsule has room for `MAX_CAPSULE_ACTIONS`; any after them aren't drawn. Pass `null`, or `[]`, on a screen that
 * has none (a sub-screen with Back, say). The icon is one of a fixed set the app draws in its own style; `avatar` shows
 * a person's initials instead. Give each action of a list its own `id`.
 *
 * On a Mentra App that doesn't draw them, `MiniappHeader` draws them at its right (see `CapsuleActionButton`). One
 * from before lists draws the first.
 */
import {useEffect, useRef} from "react"

import {declareChrome, retractChrome, type MiniappActionIcon} from "../chrome"

/** How many actions the Mentra App draws in its capsule. */
export const MAX_CAPSULE_ACTIONS = 3

export interface CapsuleAction {
  /** Which action it is, unique among the page's; by default its place in the list. */
  id?: string
  icon: MiniappActionIcon
  /** What a screen reader says: "Settings". */
  label: string
  /** Initials drawn in place of the icon, as the account's picture. */
  avatar?: string
  onPress: () => void
}

export function useCapsuleAction(action: CapsuleAction | readonly CapsuleAction[] | null | undefined): void {
  const owner = useRef({}).current
  const given = (Array.isArray(action) ? action : action ? [action] : []) as readonly CapsuleAction[]
  const actions = given.filter((entry) => entry.icon && entry.label).slice(0, MAX_CAPSULE_ACTIONS)
  const presses = useRef<Array<() => void>>([])
  presses.current = actions.map((entry) => entry.onPress)
  // What is drawn: a new declaration only when that changes, not on every render's new callbacks.
  const drawn = JSON.stringify(
    actions.map(({id, icon, label, avatar}, index) => [id ?? String(index), icon, label, avatar]),
  )
  useEffect(() => {
    const entries = JSON.parse(drawn) as Array<[string, MiniappActionIcon, string, string | undefined]>
    if (!entries.length) return undefined
    declareChrome(
      "actions",
      owner,
      entries.map(([id, icon, label, avatar], index) => ({
        id,
        icon,
        label,
        avatar: avatar ?? undefined,
        onPress: () => presses.current[index]?.(),
      })),
    )
    return () => retractChrome("actions", owner)
  }, [owner, drawn])
}
