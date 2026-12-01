/**
 * @fileoverview What a person grants an AI client for the Mentra MCP (spec, "What a person grants"): per miniapp, read
 * only in Phase 1. A grant is the sign-in server's own grant (`oidc_grant`), whose scopes for the Mentra MCP resource
 * are `mcp` and one `read:<packageName>` per miniapp the person ticked on the consent screen. Revoking it under
 * Connected apps deletes it, and the next call fails.
 */

import {MCP_SCOPE} from "../oidc/config"

const READ_PREFIX = "read:"

/** The grant's scopes for the Mentra MCP resource, for these packages. */
export function mcpGrantScopes(packageNames: readonly string[]): string {
  return [MCP_SCOPE, ...packageNames.map((packageName) => `${READ_PREFIX}${packageName}`)].join(" ")
}

/** The packages a grant's Mentra MCP scopes allow reading. */
export function grantedReadPackages(scopes: readonly string[]): Set<string> {
  return new Set(scopes.filter((scope) => scope.startsWith(READ_PREFIX)).map((scope) => scope.slice(READ_PREFIX.length)).filter(Boolean))
}
