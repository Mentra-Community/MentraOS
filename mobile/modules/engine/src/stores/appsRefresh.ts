/**
 * apps store refresh orchestration, kept out of `apps.ts` so the
 * fetch, apply, cache and error-capture sequence (#1222) is testable
 * without the apps store's singleton graph (AppRegistry, MiniappLauncher,
 * MiniappRunningRegistry, ...). Every effect is injected.
 */

import type {ClientApp} from "../types/applet"

export interface AppsRefreshResult {
  /** The applied list. Omitted on failure: the caller keeps its previous `apps`. */
  apps?: ClientApp[]
  /** Message from this attempt; null on success. */
  refreshError: string | null
}

/**
 * Runs one refresh attempt: fetch installed apps, `apply` them to the store
 * (which returns the resulting list), and persist that list via `saveCache`.
 * Never throws. A failure in any step is returned as `refreshError`, so the
 * caller always settles instead of leaving the user on an empty grid (#1222).
 */
export async function runAppsRefresh(
  getInstalledApps: () => Promise<ClientApp[]>,
  apply: (apps: ClientApp[]) => ClientApp[],
  saveCache: (apps: ClientApp[]) => void,
): Promise<AppsRefreshResult> {
  try {
    const apps = apply(await getInstalledApps())
    saveCache(apps)
    return {apps, refreshError: null}
  } catch (error) {
    console.error("ISLAND: refresh() failed", error)
    return {refreshError: error instanceof Error ? error.message : String(error)}
  }
}
