/**
 * @fileoverview AI clients of the Mentra MCP (`models/mcp-client.model.ts`) and their registration, OAuth dynamic
 * client registration (RFC 7591) as the MCP authorization flow asks for it.
 *
 *   POST /oidc/register   {client_name?, redirect_uris, grant_types?, response_types?, token_endpoint_auth_method?, ...}
 *
 * Every client is public (`token_endpoint_auth_method: none`) and uses the authorization code flow with S256 PKCE and
 * refresh tokens; whatever else the request asks for, the answer says what Core registered, as RFC 7591 allows.
 * Redirect URIs are HTTPS, or loopback HTTP for an agent on the person's computer, matched exactly, at most 10.
 * The name is the client's own and proves nothing: the consent screen shows it beside the host it sends the person
 * back to. Rate-limited per IP.
 */

import {ulid} from "ulid"

import {McpClientModel} from "../../models/mcp-client.model"

export const MCP_CLIENT_ID_PREFIX = "mcp_"
const MAX_REDIRECT_URIS = 10
const MAX_URI_LENGTH = 2_000
const MAX_NAME_LENGTH = 80
const DEFAULT_NAME = "AI client"
/** A client nobody has consented to yet. */
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60_000
/** How long a consent keeps a client: past the 30 days its grant and refresh tokens live. */
const CONSENTED_CLIENT_TTL_MS = 60 * 24 * 60 * 60_000
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])
const CLIENT_ID = /^mcp_[0-9A-HJKMNP-TV-Z]{26}$/

export function isMcpClientId(value: string): boolean {
  return CLIENT_ID.test(value)
}

export interface McpClientView {
  clientId: string
  name: string
  redirectUris: string[]
}

export class McpRegistrationError extends Error {
  constructor(
    readonly error: "invalid_redirect_uri" | "invalid_client_metadata",
    message: string,
  ) {
    super(message)
  }
}

function redirectUriOf(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > MAX_URI_LENGTH) throw new McpRegistrationError("invalid_redirect_uri", "each redirect URI must be a URL")
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new McpRegistrationError("invalid_redirect_uri", "each redirect URI must be a URL")
  }
  if (url.hash || url.username || url.password) throw new McpRegistrationError("invalid_redirect_uri", "a redirect URI has no fragment or credentials")
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)
  if (url.protocol !== "https:" && !loopback) throw new McpRegistrationError("invalid_redirect_uri", "a redirect URI must be HTTPS, or loopback HTTP")
  return value
}

/** The client's name: printable text, trimmed and cut to length. */
function nameOf(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_NAME
  // Control and invisible formatting characters could disguise a name on the consent screen.
  const cleaned = value.replace(/[\p{C}]/gu, "").replace(/\s+/g, " ").trim()
  return cleaned ? cleaned.slice(0, MAX_NAME_LENGTH) : DEFAULT_NAME
}

/** Register a client from its metadata; answers the RFC 7591 registration response. */
export async function registerMcpClient(metadata: unknown, now = new Date()): Promise<Record<string, unknown>> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new McpRegistrationError("invalid_client_metadata", "the body must be a JSON object")
  }
  const body = metadata as Record<string, unknown>
  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0 || body.redirect_uris.length > MAX_REDIRECT_URIS) {
    throw new McpRegistrationError("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URLs`)
  }
  const redirectUris = [...new Set(body.redirect_uris.map(redirectUriOf))]
  const client = {
    clientId: `${MCP_CLIENT_ID_PREFIX}${ulid(now.getTime())}`,
    name: nameOf(body.client_name),
    redirectUris,
    createdAt: now,
    expiresAt: new Date(now.getTime() + UNUSED_CLIENT_TTL_MS),
  }
  await McpClientModel.create(client)
  return {
    client_id: client.clientId,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }
}

/** A registered client that hasn't expired, or null. */
export async function activeMcpClient(clientId: string, now = new Date()): Promise<McpClientView | null> {
  if (!isMcpClientId(clientId)) return null
  const row = await McpClientModel.findOne({clientId, expiresAt: {$gt: now}})
    .select({_id: 0, clientId: 1, name: 1, redirectUris: 1})
    .lean<McpClientView | null>()
  return row ?? null
}

/** A person consented to the client: keep it while its grant can live. */
export async function keepMcpClient(clientId: string, now = new Date()): Promise<void> {
  await McpClientModel.updateOne({clientId}, {$set: {expiresAt: new Date(now.getTime() + CONSENTED_CLIENT_TTL_MS)}})
}

/** The names of these clients, for Connected apps. */
export async function mcpClientNames(clientIds: string[]): Promise<Map<string, string>> {
  if (clientIds.length === 0) return new Map()
  const rows = await McpClientModel.find({clientId: {$in: clientIds}}).select({_id: 0, clientId: 1, name: 1}).lean<Array<{clientId: string; name: string}>>()
  return new Map(rows.map((row) => [row.clientId, row.name]))
}
