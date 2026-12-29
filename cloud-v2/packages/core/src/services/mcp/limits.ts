/**
 * @fileoverview The Mentra MCP's limits per grant and miniapp (spec, "Rate limits and failure"): 60 calls a minute,
 * counted in Core's shared rate limiter (`auth_rate_limits`, every instance), and 5 at once, counted by each Core
 * instance for the calls it is running.
 */

import {consumeRateLimit} from "../signin/rate-limit.service"

export const MCP_CALLS_PER_MINUTE = 60
export const MCP_CONCURRENT_CALLS = 5

const running = new Map<string, number>()

function key(grantId: string, packageName: string): string {
  return `mcp:${grantId}:${packageName}`
}

/** Count one call; false past the minute's allowance. */
export function withinCallRate(grantId: string, packageName: string, now = Date.now()): Promise<boolean> {
  return consumeRateLimit(key(grantId, packageName), MCP_CALLS_PER_MINUTE, 60, now)
}

/** Take one of the grant's concurrent slots for the miniapp: a release function, or null when all are taken. */
export function takeCallSlot(grantId: string, packageName: string): (() => void) | null {
  const slot = key(grantId, packageName)
  const count = running.get(slot) ?? 0
  if (count >= MCP_CONCURRENT_CALLS) return null
  running.set(slot, count + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (running.get(slot) ?? 1) - 1
    if (left <= 0) running.delete(slot)
    else running.set(slot, left)
  }
}
