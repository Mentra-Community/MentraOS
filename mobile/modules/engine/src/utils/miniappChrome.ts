/**
 * miniappChrome — the controls a miniapp's page asks its host to draw around it: Back, its actions and its tabs.
 *
 * The page says what it has (`MINIAPP_CHROME_MESSAGE`, posted by the Miniapp SDK through the page's shim,
 * `window.__mentra.post`, behind the shim's `MENTRA_UI_PAGE_STARTED` for that document) and the host decides where each
 * goes: the actions in the capsule, and on a screen with its status in a column at the side, Back under the capsule and
 * the tabs as a rail at the column's foot. A press comes back to the page as `MINIAPP_CHROME_EVENT` on `window`. A
 * host says it draws them with `MINIAPP_CHROME_CAPABILITY` in `window.MentraOS.capabilities`; for one that doesn't,
 * the SDK draws them in the page.
 *
 * No React Native here: the Mentra App and the miniapp harness share it.
 */

/** In `window.MentraOS.capabilities` when the host draws what a page declares. */
export const MINIAPP_CHROME_CAPABILITY = "chrome"

/** The `type` of the message a page posts with everything it declares; each one replaces the last. */
export const MINIAPP_CHROME_MESSAGE = "mentra_chrome"

/** The event a page gets on `window` when one of its declared controls is pressed; `detail` is a `MiniappChromeEvent`. */
export const MINIAPP_CHROME_EVENT = "mentraos:chrome"

/** The icons a host draws for an action, in its own style. */
export const MINIAPP_ACTION_ICONS = [
  "settings",
  "account",
  "info",
  "help",
  "more",
  "add",
  "search",
  "share",
  "edit",
] as const
export type MiniappActionIcon = (typeof MINIAPP_ACTION_ICONS)[number]

export interface MiniappChromeAction {
  /** Which of the page's actions it is, as a press names it back. */
  id: string
  /** What a screen reader says. */
  label: string
  icon: MiniappActionIcon
  /** Initials drawn in place of the icon, as an account's picture. */
  avatar?: string
}

export interface MiniappChromeTab {
  id: string
  label: string
  /** The tab's icon as SVG markup, drawn in the current text colour. */
  icon?: string
}

export interface MiniappChromeTabs {
  items: MiniappChromeTab[]
  /** The selected tab's id. */
  value: string
  /** The selected tab's colour: `#rgb`, `#rrggbb` or `rgb()`. */
  tint?: string
}

export interface MiniappChrome {
  back: boolean
  /** The capsule's buttons the page gave, in order from the capsule's own: at most `MAX_MINIAPP_ACTIONS`. */
  actions: MiniappChromeAction[]
  tabs: MiniappChromeTabs | null
}

export const NO_MINIAPP_CHROME: MiniappChrome = {back: false, actions: [], tabs: null}

/** How many buttons a page can add to the capsule; any after these are left out. */
export const MAX_MINIAPP_ACTIONS = 3

export type MiniappChromeEvent = {type: "back"} | {type: "action"; id: string} | {type: "tab"; id: string}

const MAX_LABEL = 60
const MAX_ID = 40
const MAX_ICON = 6000
const MAX_TABS = 5

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : null

/** Markup of one `<svg>` element, with nothing that loads or runs anything. */
function svgMarkup(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ICON) return undefined
  const markup = value.trim()
  if (!/^<svg[\s>]/i.test(markup) || !/<\/svg>$/i.test(markup)) return undefined
  if (/<\s*(script|foreignObject|image|use|style|a)[\s>/]|\son\w+\s*=|href\s*=|url\s*\(/i.test(markup)) return undefined
  return markup
}

/** A colour React Native and CSS both read. */
function color(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return /^#[0-9a-f]{3,8}$/i.test(trimmed) || /^rgba?\([\d\s.,%/]+\)$/i.test(trimmed) ? trimmed : undefined
}

/** The id a page's single `action` gets: one from a Miniapp SDK that gave one action, and no ids. */
const SINGLE_ACTION_ID = "action"

function parseAction(value: unknown, fallbackId: string): MiniappChromeAction | null {
  if (!value || typeof value !== "object") return null
  const {id, label, icon, avatar} = value as Record<string, unknown>
  const parsedLabel = text(label, MAX_LABEL)
  if (!parsedLabel || !MINIAPP_ACTION_ICONS.includes(icon as MiniappActionIcon)) return null
  const parsedAvatar = text(avatar, 3)
  return {
    id: text(id, MAX_ID) ?? fallbackId,
    label: parsedLabel,
    icon: icon as MiniappActionIcon,
    ...(parsedAvatar ? {avatar: parsedAvatar} : {}),
  }
}

/**
 * The page's actions: its list (`actions`), or, from a Miniapp SDK before lists, its one `action`. One that isn't
 * well formed, or repeats an id, is left out, and so is any after `MAX_MINIAPP_ACTIONS`.
 */
function parseActions(list: unknown, single: unknown): MiniappChromeAction[] {
  const given = Array.isArray(list) ? list : [single]
  const parsed: MiniappChromeAction[] = []
  for (const value of given) {
    const action = parseAction(value, Array.isArray(list) ? String(parsed.length) : SINGLE_ACTION_ID)
    if (action && !parsed.some((other) => other.id === action.id)) parsed.push(action)
    if (parsed.length === MAX_MINIAPP_ACTIONS) break
  }
  return parsed
}

function parseTabs(value: unknown): MiniappChromeTabs | null {
  if (!value || typeof value !== "object") return null
  const {items, value: selected, tint} = value as Record<string, unknown>
  if (!Array.isArray(items) || items.length < 2 || items.length > MAX_TABS) return null
  const parsed: MiniappChromeTab[] = []
  for (const item of items) {
    if (!item || typeof item !== "object") return null
    const {id, label, icon} = item as Record<string, unknown>
    const parsedId = text(id, MAX_ID)
    const parsedLabel = text(label, MAX_LABEL)
    if (!parsedId || !parsedLabel || parsed.some((tab) => tab.id === parsedId)) return null
    const parsedIcon = svgMarkup(icon)
    parsed.push({id: parsedId, label: parsedLabel, ...(parsedIcon ? {icon: parsedIcon} : {})})
  }
  if (typeof selected !== "string" || !parsed.some((tab) => tab.id === selected)) return null
  const parsedTint = color(tint)
  return {items: parsed, value: selected, ...(parsedTint ? {tint: parsedTint} : {})}
}

/**
 * What a page's message declares, or null when it isn't a `MINIAPP_CHROME_MESSAGE`. The page is not trusted: a part
 * that isn't well formed is left out, and the rest still counts.
 */
export function parseMiniappChrome(message: unknown): MiniappChrome | null {
  if (!message || typeof message !== "object") return null
  const {type, back, action, actions, tabs} = message as Record<string, unknown>
  if (type !== MINIAPP_CHROME_MESSAGE) return null
  return {back: back === true, actions: parseActions(actions, action), tabs: parseTabs(tabs)}
}

/** Whether two declarations would be drawn the same. */
export function sameMiniappChrome(a: MiniappChrome, b: MiniappChrome): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The script that tells a page one of its declared controls was pressed. */
export function miniappChromeEventScript(event: MiniappChromeEvent): string {
  return `(function(){try{window.dispatchEvent(new CustomEvent(${JSON.stringify(MINIAPP_CHROME_EVENT)},{detail:${JSON.stringify(event)}}))}catch(_){}})();true;`
}
