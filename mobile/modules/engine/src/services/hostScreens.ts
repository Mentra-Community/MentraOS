import type {ClientApp} from "../types/applet"

/**
 * The Mentra App's own screens listed beside the miniapps (Settings, Gallery, Glasses Mirror, ...): the host's
 * `offline` apps, which have no JS context of their own. Open (in front, or minimized behind another app) they count
 * as running apps, so "close all the apps" closes them too. Home is no app and is never listed.
 */
export const HOST_SCREEN_KIND = "host-screen"
export const MINIAPP_KIND = "miniapp"
/** Home's id for `openHostScreen`: a screen apps run behind, never a running app. */
export const HOME_SCREEN_ID = "home"

type ScreenLike = Pick<ClientApp, "packageName" | "offline" | "local">

export function isHostScreen(app: ScreenLike): boolean {
  return app.offline === true && app.local !== true && !!app.packageName && app.packageName !== HOME_SCREEN_ID
}

/** Running as the assistant sees it: a host screen in front is open even before its running flag is saved. */
export function isOpen(app: ScreenLike & Pick<ClientApp, "running">, foregroundedPackage: string | null): boolean {
  return app.running || (isHostScreen(app) && app.packageName === foregroundedPackage)
}

/** The list entry's `kind` and `running`: `kind` tells a host screen from a miniapp; the id stays its package name. */
export function interopListFields(
  app: ScreenLike & Pick<ClientApp, "running">,
  foregroundedPackage: string | null,
): {kind: typeof HOST_SCREEN_KIND | typeof MINIAPP_KIND; running: boolean} {
  return {kind: isHostScreen(app) ? HOST_SCREEN_KIND : MINIAPP_KIND, running: isOpen(app, foregroundedPackage)}
}

/** What "stop all" (or "stop all except ...") stops: every open app and host screen, except those named. */
export function appsToStop(
  apps: Array<ScreenLike & Pick<ClientApp, "running">>,
  foregroundedPackage: string | null,
  except: Iterable<string> = [],
): string[] {
  const keep = new Set(except)
  return apps
    .filter(
      (a) =>
        a.packageName && a.packageName !== HOME_SCREEN_ID && !keep.has(a.packageName) && isOpen(a, foregroundedPackage),
    )
    .map((a) => a.packageName)
}
