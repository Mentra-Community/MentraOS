/**
 * A miniapp's identity on the phone is its origin and its package name (spec, "A miniapp's identity is its origin"):
 *
 * | Origin        | App id                 |
 * | ------------- | ---------------------- |
 * | Release       | `<packageName>`        |
 * | Dev server    | `<packageName>@dev`    |
 * | Local network | `<packageName>@local`  |
 *
 * A release, from a miniapp URL, the registry, a deployment manifest, Fleet or a bundled ZIP, keeps the bare package
 * name. A build from `mentra-miniapp dev` (its `miniapp.json` names a development server) is the package's dev app, and
 * a ZIP from a local-network address without one is its local app. Each is an installed app of its own, beside the
 * release: its own directory under `lmas/`, Home tile, running context, glasses view and updates. Everything on the
 * phone that holds an installed or running miniapp is keyed by app id; what leaves the phone (a token's audience, the
 * miniapp's own view of its name, a deployment's policy) names the package.
 */

export type MiniappAppOrigin = "release" | "dev" | "local"

const SUFFIX: Record<Exclude<MiniappAppOrigin, "release">, string> = {dev: "@dev", local: "@local"}

/** The app id of `packageName`'s app of `origin`. */
export function miniappAppId(packageName: string, origin: MiniappAppOrigin): string {
  return origin === "release" ? packageName : `${packageName}${SUFFIX[origin]}`
}

/** Where the app came from: a release, a dev server or the local network. A package name is a release's app id. */
export function miniappAppOrigin(appId: string): MiniappAppOrigin {
  if (appId.endsWith(SUFFIX.dev)) return "dev"
  if (appId.endsWith(SUFFIX.local)) return "local"
  return "release"
}

/** The package an app id is an app of. A package name is its own. */
export function packageNameOfApp(appId: string): string {
  const origin = miniappAppOrigin(appId)
  return origin === "release" ? appId : appId.slice(0, -SUFFIX[origin].length)
}

/**
 * A developer's build: a dev or local-network app. Its name proves nothing, so its data is apart from the release's,
 * its tokens are marked as a local build's, and it never gets system privileges.
 */
export function isDevelopmentApp(appId: string): boolean {
  return miniappAppOrigin(appId) !== "release"
}
