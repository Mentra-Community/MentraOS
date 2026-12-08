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

/** A miniapp URL as a person reads an address: no scheme, no trailing slash. */
export function miniappAddress(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
}
