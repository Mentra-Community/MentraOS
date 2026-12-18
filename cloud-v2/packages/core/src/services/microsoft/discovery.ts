/**
 * @fileoverview Finding a person's company from their work email.
 *
 * Core asks Microsoft's documented, public lookup which directory the exact
 * domain typed belongs to:
 * `https://login.microsoftonline.com/<domain>/v2.0/.well-known/openid-configuration`,
 * whose `issuer` names the directory's `tid`. Then Core's own database says
 * whether that directory has connected Mentra (`connection.service.ts`). The
 * answer is one of:
 *
 *   connected           the directory has connected: sign in with Microsoft
 *   not_connected       a Microsoft directory that hasn't connected Mentra
 *   personal            a personal email (a known provider, or one of
 *                       Microsoft's directories for personal accounts)
 *   unsupported_cloud   a US Government directory (`login.microsoftonline.us`)
 *   not_found           no Microsoft directory for the domain (AADSTS90002)
 *   unavailable         Microsoft could not be reached; nothing was cached
 *
 * Cache: a found directory for hours (Microsoft marks it cacheable for a day),
 * "not found" for minutes, so a company that just moved to Microsoft isn't
 * kept waiting. Only Microsoft's answer is cached, per Core process; whether a
 * directory is connected is read from the database every time. A domain that
 * moves to another directory (a merger, an admin takeover) finds the new one
 * once its cache entry ages out, and every token's `tid` is checked anyway.
 */

import {isCanonicalDomain} from "../signin/email-trust"
import {MICROSOFT_LOGIN_ORIGIN, isDirectoryId} from "./app"
import {CONSUMER_DIRECTORY_IDS} from "./tokens"

const FOUND_TTL_MS = 6 * 60 * 60_000
const NOT_FOUND_TTL_MS = 5 * 60_000
const LOOKUP_TIMEOUT_MS = 3_000
const MAX_CACHE_ENTRIES = 10_000

/**
 * Personal email providers. Microsoft's lookup answers several of them with a directory of its own for personal
 * accounts (caught by `CONSUMER_DIRECTORY_IDS` and `OTHER_PERSONAL_DIRECTORY_IDS` too), and some with an unmanaged
 * directory no company owns (icloud.com, proton.me), so the list comes first.
 */
export const PERSONAL_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "passport.com",
  "hotmail.co.uk", "hotmail.fr", "hotmail.de", "hotmail.it", "hotmail.es", "outlook.fr", "outlook.de", "live.co.uk",
  "live.fr", "live.nl", "windowslive.com", "yahoo.com", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "yahoo.co.jp",
  "ymail.com", "rocketmail.com", "aol.com", "aim.com", "icloud.com", "me.com", "mac.com", "proton.me",
  "protonmail.com", "protonmail.ch", "pm.me", "gmx.com", "gmx.net", "gmx.de", "web.de", "mail.com", "zoho.com",
  "zohomail.com", "yandex.com", "yandex.ru", "mail.ru", "qq.com", "163.com", "126.com", "sina.com", "naver.com",
  "hey.com", "fastmail.com", "tutanota.com", "tuta.io", "comcast.net", "verizon.net", "att.net", "sbcglobal.net",
  "bellsouth.net", "cox.net", "charter.net", "earthlink.net", "orange.fr", "free.fr", "laposte.net", "t-online.de",
  "libero.it", "virgilio.it", "btinternet.com", "sky.com", "ziggo.nl", "kpnmail.nl", "telenet.be", "skynet.be",
])

/** Microsoft's own directory that outlook.com resolves to: personal accounts too. */
const OTHER_PERSONAL_DIRECTORY_IDS: ReadonlySet<string> = new Set(["f8cdef31-a31e-4b4a-93e4-5f571e91255a"])

export type MicrosoftLookup =
  | {kind: "directory"; tid: string}
  | {kind: "personal"}
  | {kind: "unsupported_cloud"}
  | {kind: "not_found"}
  | {kind: "unavailable"}

const cache = new Map<string, {answer: MicrosoftLookup; expiresAt: number}>()

/** Forget cached lookups (tests). */
export function resetDiscoveryCache(): void {
  cache.clear()
}

/** The domain of an email address, lowercased, or null when it isn't one. */
export function emailDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const value = raw.trim().toLowerCase()
  if (value.length > 320) return null
  const at = value.lastIndexOf("@")
  if (at <= 0 || at !== value.indexOf("@")) return null
  const domain = value.slice(at + 1).replace(/\.$/, "")
  return isCanonicalDomain(domain) && domain.includes(".") ? domain : null
}

export function isPersonalDomain(domain: string): boolean {
  return PERSONAL_EMAIL_DOMAINS.has(domain)
}

function remember(domain: string, answer: MicrosoftLookup, ttlMs: number): MicrosoftLookup {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now()
    for (const [key, entry] of cache) if (entry.expiresAt <= now) cache.delete(key)
    // Still full of live entries: drop the oldest, which a Map keeps first.
    while (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
  }
  cache.set(domain, {answer, expiresAt: Date.now() + ttlMs})
  return answer
}

/** Ask Microsoft which directory `domain` belongs to, through the cache. */
export async function lookUpDomain(domain: string): Promise<MicrosoftLookup> {
  const hit = cache.get(domain)
  if (hit && hit.expiresAt > Date.now()) return hit.answer
  if (hit) cache.delete(domain)

  let response: Response
  try {
    response = await fetch(`${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(domain)}/v2.0/.well-known/openid-configuration`, {
      headers: {accept: "application/json"},
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    })
  } catch {
    return {kind: "unavailable"}
  }
  let body: Record<string, unknown> = {}
  try {
    body = (await response.json()) as Record<string, unknown>
  } catch {
    // Answered by the status below.
  }
  if (response.status === 400) {
    const codes = Array.isArray(body.error_codes) ? body.error_codes : []
    // AADSTS90002: no directory has this domain. AADSTS900023 / 90013 answer a malformed name the same way.
    if (codes.includes(90002) || body.error === "invalid_tenant") return remember(domain, {kind: "not_found"}, NOT_FOUND_TTL_MS)
    return {kind: "unavailable"}
  }
  if (!response.ok) return {kind: "unavailable"}

  const issuer = typeof body.issuer === "string" ? body.issuer : ""
  const match = /^https:\/\/login\.microsoftonline\.(com|us)\/([0-9a-f-]{36})\/v2\.0$/.exec(issuer)
  if (!match || !isDirectoryId(match[2])) return {kind: "unavailable"}
  const tid = match[2]!
  if (match[1] === "us" || body.tenant_region_scope === "USGov" || body.cloud_instance_name === "microsoftonline.us") {
    return remember(domain, {kind: "unsupported_cloud"}, FOUND_TTL_MS)
  }
  if (CONSUMER_DIRECTORY_IDS.has(tid) || OTHER_PERSONAL_DIRECTORY_IDS.has(tid)) {
    return remember(domain, {kind: "personal"}, FOUND_TTL_MS)
  }
  return remember(domain, {kind: "directory", tid}, FOUND_TTL_MS)
}
