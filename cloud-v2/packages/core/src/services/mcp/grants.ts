/**
 * @fileoverview What a person grants an AI client for the Mentra MCP (spec, "What a person grants"): per miniapp, every
 * tool it offers AI clients. A grant is the sign-in server's own grant (`oidc_grant`), whose scopes for the Mentra MCP
 * resource are `mcp` and, per miniapp the person ticked on the consent screen, `read:<packageName>` (its `read` tools)
 * and `write:<packageName>` (its `write` tools). A grant made before write tools were offered holds only `read:`, and
 * lists only read tools until the person connects again. Revoking it under Connected apps deletes it, and the next call
 * fails.
 */

import {MCP_SCOPE} from "../oidc/config"

const READ_PREFIX = "read:"
const WRITE_PREFIX = "write:"

/** The miniapps a grant allows, by the access their tools need. */
export interface GrantedPackages {
  read: ReadonlySet<string>
  write: ReadonlySet<string>
}

/** The grant's scopes for the Mentra MCP resource, for these packages: all their tools. */
export function mcpGrantScopes(packageNames: readonly string[]): string {
  return [MCP_SCOPE, ...packageNames.flatMap((packageName) => [`${READ_PREFIX}${packageName}`, `${WRITE_PREFIX}${packageName}`])].join(" ")
}

function packagesWith(scopes: readonly string[], prefix: string): Set<string> {
  return new Set(scopes.filter((scope) => scope.startsWith(prefix)).map((scope) => scope.slice(prefix.length)).filter(Boolean))
}

/** The packages a grant's Mentra MCP scopes allow, for read and for write tools. */
export function grantedPackagesOf(scopes: readonly string[]): GrantedPackages {
  return {read: packagesWith(scopes, READ_PREFIX), write: packagesWith(scopes, WRITE_PREFIX)}
}

/** Every package a grant allows any tool of. */
export function anyGrantedPackage(granted: GrantedPackages): Set<string> {
  return new Set([...granted.read, ...granted.write])
}
