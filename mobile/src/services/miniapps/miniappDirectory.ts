/**
 * The directory's listed miniapps (`GET <directoryUrl>/api/directory/search`), as Home's search and the Miniapp Store
 * read them. `q` narrows the listing to miniapps whose name or description has every word of it.
 */
const FETCH_TIMEOUT_MS = 10_000

/** One listed miniapp, as the directory's search answers it (`store/shared/directory.ts`). */
export interface DirectoryMiniapp {
  url: string
  packageName: string
  name: string
  description: string | null
  iconUrl: string | null
}

export interface DirectoryPage {
  miniapps: DirectoryMiniapp[]
  nextCursor: string | null
}

function isDirectoryMiniapp(value: unknown): value is DirectoryMiniapp {
  if (typeof value !== "object" || value === null) return false
  const {url, packageName, name, description, iconUrl} = value as Record<string, unknown>
  return (
    typeof url === "string" &&
    typeof packageName === "string" &&
    typeof name === "string" &&
    (description === null || typeof description === "string") &&
    (iconUrl === null || typeof iconUrl === "string")
  )
}

export async function searchMiniappDirectory(
  directoryUrl: string,
  {query, cursor, limit, signal}: {query?: string; cursor?: string | null; limit: number; signal?: AbortSignal},
): Promise<DirectoryPage> {
  const params = new URLSearchParams({limit: String(limit)})
  if (query) params.set("q", query)
  if (cursor) params.set("cursor", cursor)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  const abort = () => controller.abort()
  signal?.addEventListener("abort", abort)
  try {
    const response = await fetch(`${directoryUrl.replace(/\/+$/, "")}/api/directory/search?${params}`, {
      headers: {accept: "application/json"},
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`the directory answered ${response.status}`)
    const body = (await response.json()) as {miniapps?: unknown; nextCursor?: unknown}
    if (!Array.isArray(body.miniapps)) throw new Error("the directory's answer has no miniapps")
    return {
      miniapps: body.miniapps.filter(isDirectoryMiniapp),
      nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : null,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

/** Icons read from listed miniapps' own manifests, by miniapp URL: `null` when the manifest names no usable one. */
const manifestIcons = new Map<string, string | null>()
const manifestIconReads = new Map<string, Promise<string | null>>()

/** An HTTPS URL for `icon` as the miniapp at `url` names it (relative to the miniapp URL), or null. */
function httpsIconUrl(icon: string, url: string): string | null {
  try {
    const base = url.endsWith("/") ? url : `${url}/`
    const resolved = new URL(icon, base)
    return resolved.protocol === "https:" ? resolved.href : null
  } catch {
    return null
  }
}

/**
 * A listed miniapp's icon, as far as it is known now: the directory's, else one already read from the miniapp's own
 * manifest. `undefined` while that manifest is still unread; `listingIconUrl` reads it.
 */
export function knownListingIconUrl(listing: DirectoryMiniapp): string | null | undefined {
  if (listing.iconUrl) return listing.iconUrl
  return manifestIcons.has(listing.url) ? (manifestIcons.get(listing.url) ?? null) : undefined
}

/**
 * A listed miniapp's icon. The directory names it when the miniapp's registration does; when it answers `iconUrl:
 * null`, the miniapp still declares one in what its URL serves: `<url>/miniapp.json`'s `icon` (`icon.png` when it names
 * none, as for an installed copy), relative to the miniapp URL. Only an HTTPS icon is used. Each URL's manifest is read
 * once; a read that fails is tried again next time.
 */
export async function listingIconUrl(
  listing: DirectoryMiniapp,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<string | null> {
  const known = knownListingIconUrl(listing)
  if (known !== undefined) return known
  const pending = manifestIconReads.get(listing.url)
  if (pending) return pending
  const read = (async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const manifestUrl = httpsIconUrl("miniapp.json", listing.url)
      if (!manifestUrl) {
        manifestIcons.set(listing.url, null)
        return null
      }
      const response = await fetchImpl(manifestUrl, {headers: {accept: "application/json"}, signal: controller.signal})
      if (!response.ok) throw new Error(`the miniapp answered ${response.status}`)
      const manifest = (await response.json()) as {icon?: unknown}
      const icon = typeof manifest.icon === "string" && manifest.icon.trim() ? manifest.icon.trim() : "icon.png"
      const iconUrl = httpsIconUrl(icon, listing.url)
      manifestIcons.set(listing.url, iconUrl)
      return iconUrl
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      manifestIconReads.delete(listing.url)
    }
  })()
  manifestIconReads.set(listing.url, read)
  return read
}

/** A miniapp URL as a person reads an address: no scheme, no trailing slash. */
export function miniappAddress(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
}
