/**
 * A package's dev app (`<pkg>@dev`, installed from a developer's own server) stands in for its release wherever
 * another miniapp or the host reaches the package by name: an action call (`session.actions.invoke`,
 * `miniapps.invokeAction`), `session.miniapps.start`/`open`/`stop`, and the list of apps a system miniapp reads
 * (`session.miniapps.list`). So a branch build served in dev mode gets the calls its release would, and the caller sees
 * the dev app's version and actions. With no dev app installed, the release answers, as before.
 *
 * Only calls by package name are routed. An app id that names a copy (`<pkg>@dev`, `<pkg>@local`) reaches that copy.
 */

import {miniappAppId, miniappAppOrigin, packageNameOfApp} from "./miniappAppId"

/** The app that answers a call to `target`: its package's dev app when one is installed, else `target` itself. */
export function preferDevCopy(target: string, isInstalled: (appId: string) => boolean): string {
  if (miniappAppOrigin(target) !== "release") return target
  const devCopy = miniappAppId(target, "dev")
  return isInstalled(devCopy) ? devCopy : target
}

/**
 * The apps as a caller that names packages sees them: one entry per package, the dev app's in place of the release's
 * when both are installed, under the package's name (the name the caller calls it by). A dev app alone is listed under
 * its package's name too. Order follows the first copy of each package.
 */
export function listDevCopiesAsPackages<T extends {packageName: string}>(apps: T[]): T[] {
  const devCopies = new Map<string, T>()
  for (const app of apps) {
    if (miniappAppOrigin(app.packageName) === "dev") devCopies.set(packageNameOfApp(app.packageName), app)
  }
  const listed = new Set<string>()
  const out: T[] = []
  for (const app of apps) {
    const origin = miniappAppOrigin(app.packageName)
    if (origin === "local") {
      out.push(app)
      continue
    }
    const pkg = packageNameOfApp(app.packageName)
    if (listed.has(pkg)) continue
    listed.add(pkg)
    const chosen = devCopies.get(pkg) ?? app
    out.push(chosen.packageName === pkg ? chosen : {...chosen, packageName: pkg})
  }
  return out
}
