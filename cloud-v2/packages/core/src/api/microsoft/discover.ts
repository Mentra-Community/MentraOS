/**
 * @fileoverview `POST …/discover`: `{email}` in, the company to sign in with
 * out, for the Mentra App (`/api/client/auth/discover`), the sign-in website
 * and the Portal (`/api/portal/connect/discover`). Public: no sign-in, a JSON
 * body, rate-limited per IP. The answer is `findCompany`'s, or on the Portal's
 * connect page `findCompanyToConnect`'s; `unavailable` is a 503 and
 * `invalid_email` a 400.
 */

import {createLogger} from "@mentra/cloud-shared"

import {findCompany, type CompanyToConnect, type FoundCompany} from "../../services/microsoft/find-company.service"
import {consumeRateLimit} from "../../services/signin/rate-limit.service"
import type {AppContext} from "../../types/hono.types"

const logger = createLogger("core").child({service: "company-discovery"})
const DISCOVER_LIMIT_PER_MINUTE = 30

export function requestIp(c: AppContext): string {
  return c.req.header("cf-connecting-ip")?.trim() || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}

export async function discoverResponse(
  c: AppContext,
  find: (email: unknown) => Promise<FoundCompany | CompanyToConnect> = findCompany,
): Promise<Response> {
  c.header("cache-control", "no-store")
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({result: "invalid_email"}, 400)
  }
  const email = (body as {email?: unknown} | null)?.email
  try {
    if (!(await consumeRateLimit(`company-discover:ip:${requestIp(c)}`, DISCOVER_LIMIT_PER_MINUTE, 60))) {
      return c.json({error: "too_many_requests"}, 429)
    }
  } catch (err) {
    logger.error({errorName: (err as Error)?.name}, "discovery rate limit unavailable")
    return c.json({result: "unavailable"}, 503)
  }
  const found = await find(email)
  if (found.result === "unavailable") logger.warn({domain: found.domain}, "Microsoft's lookup could not be reached")
  const status = found.result === "unavailable" ? 503 : found.result === "invalid_email" ? 400 : 200
  return c.json(found, status)
}
