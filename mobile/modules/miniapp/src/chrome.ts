/**
 * @fileoverview What a miniapp's page declares for the Mentra App to draw around it: Back, its actions and its tabs.
 *
 * `MiniappHeader`, `useCapsuleAction` and `MiniappTabs` declare here. The page posts everything it declares to the
 * host in one message, and the host decides where each goes: the actions in the capsule, and on a screen with its
 * status in a column at the side, Back and the actions in that column (the system places them) and the tabs as a rail at
 * its foot. A press comes
 * back as an event on `window`. A miniapp names no device: it says what it has.
 *
 * A host says it draws them with `"chrome"` in `window.MentraOS.capabilities`. The message goes through the bridge
 * the host installs in each document (`window.__mentra.post`), which announced the document to the host first and
 * keeps what the page posts in order: the host starts every document with nothing declared, and what it holds is
 * always the last thing this document said.
 */
import {getMentraOSGlobals} from "./globals"

/** In `window.MentraOS.capabilities` when the host draws what the page declares. */
export const MENTRAOS_CHROME_CAPABILITY = "chrome"

/** Dispatched on `window` when the host's drawing of a declared control is pressed. */
export const MENTRAOS_CHROME_EVENT = "mentraos:chrome"

const CHROME_MESSAGE = "mentra_chrome"

/** The icons the Mentra App draws for an action, in its own style. */
export type MiniappActionIcon = "settings" | "account" | "info" | "help" | "more" | "add" | "search" | "share" | "edit"

export interface ChromeAction {
  /** Which of the page's actions it is, as a press names it. */
  id: string
  icon: MiniappActionIcon
  /** What a screen reader says. */
  label: string
  /** Initials drawn in place of the icon, as an account's picture. */
  avatar?: string
  onPress: () => void
}

export interface ChromeTabs {
  /** `icon` is SVG markup. */
  items: Array<{id: string; label: string; icon?: string}>
  value: string
  /** The selected tab's colour, as the browser computed it (`rgb(...)`). */
  tint?: string
  onChange: (id: string) => void
}

export interface ChromeState {
  back: (() => void) | null
  actions: ChromeAction[] | null
  tabs: ChromeTabs | null
}

type Slot = keyof ChromeState

const EMPTY: ChromeState = {back: null, actions: null, tabs: null}

// Each control can be declared by more than one mounted component (a page under a sheet, a screen leaving while the
// next arrives): the latest declaration counts, and retracting it brings back the one before.
const declared: {[S in Slot]: Array<{owner: object; value: NonNullable<ChromeState[S]>}>} = {
  back: [],
  actions: [],
  tabs: [],
}
let state: ChromeState = EMPTY
const listeners = new Set<() => void>()
let listening = false
let postScheduled = false
let lastPosted: string | null = null

/** The host's bridge in this document, for a message to the host itself. */
function hostBridge(): {post?: (message: Record<string, unknown>) => void} | undefined {
  if (typeof window === "undefined") return undefined
  return (window as {__mentra?: {post?: (message: Record<string, unknown>) => void}}).__mentra
}

/**
 * True when the host draws what the page declares: it says so, and this document has the bridge to declare through.
 * False in a host that has never heard of it, and in a document the host gave no bridge (a frame inside a page), which
 * then draws its own.
 */
export function hostDrawsChrome(): boolean {
  return (
    getMentraOSGlobals().capabilities?.includes(MENTRAOS_CHROME_CAPABILITY) === true &&
    typeof hostBridge()?.post === "function"
  )
}

function top<S extends Slot>(slot: S): ChromeState[S] {
  const entries = declared[slot]
  return (entries.length ? entries[entries.length - 1]!.value : null) as ChromeState[S]
}

function wire(): Record<string, unknown> {
  const {back, actions, tabs} = state
  const wired = (actions ?? []).map((action) => ({
    id: action.id,
    icon: action.icon,
    label: action.label,
    ...(action.avatar ? {avatar: action.avatar} : {}),
  }))
  return {
    type: CHROME_MESSAGE,
    back: back !== null,
    actions: wired,
    // A Mentra App from before lists reads this one and draws the first.
    action: wired[0] ?? null,
    tabs: tabs ? {items: tabs.items, value: tabs.value, ...(tabs.tint ? {tint: tabs.tint} : {})} : null,
  }
}

function post(): void {
  postScheduled = false
  if (!hostDrawsChrome()) return
  const message = wire()
  const serialized = JSON.stringify(message)
  if (serialized === lastPosted) return
  lastPosted = serialized
  hostBridge()!.post!(message)
}

function onHostPress(event: Event): void {
  const detail = (event as CustomEvent<{type?: string; id?: string} | undefined>).detail
  if (detail?.type === "back") state.back?.()
  else if (detail?.type === "action") {
    // A Mentra App from before lists names none: it drew the first.
    const actions = state.actions ?? []
    ;(typeof detail.id === "string" ? actions.find((action) => action.id === detail.id) : actions[0])?.onPress()
  } else if (detail?.type === "tab" && typeof detail.id === "string") state.tabs?.onChange(detail.id)
}

function changed(): void {
  state = {back: top("back"), actions: top("actions"), tabs: top("tabs")}
  listeners.forEach((listener) => listener())
  if (typeof window === "undefined") return
  if (!listening) {
    listening = true
    window.addEventListener(MENTRAOS_CHROME_EVENT, onHostPress)
  }
  // One message for everything a render declared.
  if (!postScheduled) {
    postScheduled = true
    queueMicrotask(post)
  }
}

/** Declares `value` for `slot` on behalf of `owner`, replacing what the same owner declared before. */
export function declareChrome<S extends Slot>(slot: S, owner: object, value: NonNullable<ChromeState[S]>): void {
  const entries = declared[slot]
  const existing = entries.find((entry) => entry.owner === owner)
  if (existing) existing.value = value
  else entries.push({owner, value})
  changed()
}

/** Takes back what `owner` declared for `slot`. */
export function retractChrome(slot: Slot, owner: object): void {
  const entries = declared[slot] as Array<{owner: object}>
  const index = entries.findIndex((entry) => entry.owner === owner)
  if (index < 0) return
  entries.splice(index, 1)
  changed()
}

export function subscribeChrome(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Everything declared now; the same object until a declaration changes. */
export function getChrome(): ChromeState {
  return state
}

/** Tests only: forget every declaration and what was posted. */
export function resetChromeForTests(): void {
  declared.back.length = 0
  declared.actions.length = 0
  declared.tabs.length = 0
  state = EMPTY
  lastPosted = null
  postScheduled = false
  if (listening && typeof window !== "undefined") window.removeEventListener(MENTRAOS_CHROME_EVENT, onHostPress)
  listening = false
}
