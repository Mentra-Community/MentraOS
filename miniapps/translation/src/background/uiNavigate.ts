/**
 * The `ui_navigate` action: another (system) miniapp — Mentra AI's navigate_ui —
 * asks this app to show one of its pages (`shared/uiPages.ts`), by route:
 * "show me my notes" → `{route: "/notes"}`.
 *
 * An action never brings the app to the front, so the caller opens it
 * (`session.miniapps.open`) and then invokes `ui_navigate`. A screen that is
 * up gets the route at once (`ui:navigate`); one still opening takes it once
 * when it loads (`ui:take-navigate`), as Mentra AI's own `ui:open` /
 * `ui:take-open` do. A queued route expires, so a later manual open isn't
 * hijacked.
 */

export interface UiPage {
  /** What the page is called. */
  page: string
  /** Other names a person might use ("my notes", "notes settings"). */
  aliases: string[]
  /** The route a caller passes to `ui_navigate`. */
  route: string
}

/** The manifest's routes line: "Routes: /settings settings (captions settings, preferences); /history history." */
export function routesLine(pages: readonly UiPage[]): string {
  return (
    "Routes: " +
    pages.map((p) => `${p.route} ${p.page}${p.aliases.length ? ` (${p.aliases.join(", ")})` : ""}`).join("; ") +
    "."
  )
}

export interface NavigateResult {
  page: string
  route: string
  /** `shown`: sent to the screen that is up. `queued`: the screen takes it when it loads. */
  status: "shown" | "queued"
}

/** How long a queued route waits for the screen to load. */
export const PENDING_ROUTE_TTL_MS = 60_000

const norm = (s: string) => s.trim().toLowerCase()

/** Finds the page by route, then name, then alias. Throws naming the routes it knows. */
export function resolvePage(pages: readonly UiPage[], params: Record<string, unknown>): UiPage {
  const asked = [params.route, params.page].find((v): v is string => typeof v === "string" && v.trim() !== "")
  const known = pages.map((p) => p.route).join(", ")
  if (!asked) throw new Error(`ui_navigate needs a route: one of ${known}`)
  const q = norm(asked)
  const found =
    pages.find((p) => norm(p.route) === q) ??
    pages.find((p) => norm(p.page) === q) ??
    pages.find((p) => p.aliases.some((a) => norm(a) === q))
  if (!found) throw new Error(`No page at "${asked}"; routes: ${known}`)
  return found
}

export function createNavigator(opts: {
  pages: readonly UiPage[]
  ui: {isOpen(): boolean}
  send: (route: string) => void
  now?: () => number
}): {
  /** The `ui_navigate` action's handler. */
  navigate: (params: Record<string, unknown>) => NavigateResult
  /** The `ui:take-navigate` handler: the queued route, once; null when none. */
  take: () => {route: string} | null
} {
  const now = opts.now ?? Date.now
  let pending: {route: string; at: number} | null = null

  const navigate = (params: Record<string, unknown>): NavigateResult => {
    const {page, route} = resolvePage(opts.pages, params)
    const status = opts.ui.isOpen() ? "shown" : "queued"
    console.log(`[ui_navigate] ${route}: ${status}`)
    if (status === "shown") {
      pending = null
      opts.send(route)
    } else {
      pending = {route, at: now()}
    }
    return {page, route, status}
  }

  const take = () => {
    const p = pending
    pending = null
    return p && now() - p.at <= PENDING_ROUTE_TTL_MS ? {route: p.route} : null
  }

  return {navigate, take}
}
