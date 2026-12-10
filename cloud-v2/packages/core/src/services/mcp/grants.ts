/**
 * @fileoverview What a person grants an AI client for the Mentra MCP (spec, "What a person grants"): Read, always, and
 * Write if they ticked it, over every miniapp the Mentra MCP lists them, now and later, as a workspace key's Read and
 * Write work. A grant is the sign-in server's own grant (`oidc_grant`), whose scopes for the Mentra MCP resource are
 * `mcp read` or `mcp read write`. Revoking it under Connected apps deletes it, and the next call fails.
 *
 * A grant made when a person ticked miniapps one by one holds `mcp`, `read:<package>` and `write:<package>` scopes
 * instead: it reads as Read, and as Read/Write when it holds any `write:` scope, over every miniapp, so it keeps working
 * without the person connecting again.
 */

import {MCP_SCOPE} from "../oidc/config"

const READ_SCOPE = "read"
const WRITE_SCOPE = "write"
const LEGACY_READ_PREFIX = "read:"
const LEGACY_WRITE_PREFIX = "write:"

/** Which tools a grant allows: the read ones, and the write ones. */
export interface GrantedAccess {
  read: boolean
  write: boolean
}

/** The grant's scopes for the Mentra MCP resource: Read, and Write when the person ticked it. */
export function mcpGrantScopes(write: boolean): string {
  return [MCP_SCOPE, READ_SCOPE, ...(write ? [WRITE_SCOPE] : [])].join(" ")
}

/** The access a grant's Mentra MCP scopes allow, current or per-miniapp (see the file's comment). */
export function grantedAccessOf(scopes: readonly string[]): GrantedAccess {
  const write = scopes.includes(WRITE_SCOPE) || scopes.some((scope) => scope.startsWith(LEGACY_WRITE_PREFIX) && scope.length > LEGACY_WRITE_PREFIX.length)
  const read =
    write ||
    scopes.includes(MCP_SCOPE) ||
    scopes.includes(READ_SCOPE) ||
    scopes.some((scope) => scope.startsWith(LEGACY_READ_PREFIX) && scope.length > LEGACY_READ_PREFIX.length)
  return {read, write}
}
