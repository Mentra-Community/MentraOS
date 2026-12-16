import type {ClientApp, MiniappListing} from "@mentra/engine"

/**
 * The installed app a pasted link's row opens, or undefined when the row installs from the link. A link that installs
 * as the package's dev app (`<pkg>@dev`, the Mentra Dev build from a URL whose domain doesn't own the name) never
 * opens an installed app by name, not even its dev copy: the install compares the hash, then opens, updates or
 * installs the dev copy. Only that copy ever opens from it, never the release of the package.
 */
export function installedAppForLink(apps: readonly ClientApp[], listing: MiniappListing): ClientApp | undefined {
  const appId = listing.appId ?? listing.packageName
  if (appId !== listing.packageName) return undefined
  return apps.find((app) => app.packageName === appId)
}
