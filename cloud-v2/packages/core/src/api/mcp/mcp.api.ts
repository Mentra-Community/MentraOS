/**
 * @fileoverview The Mentra MCP's endpoint (design: design_docs/platform/mentra-mcp/spec.md), on its own public origin
 * (`CLOUD_CORE_MCP_URL`: `https://mcp.mentraglass.com` for hosted prod, routed to Core), where it answers at `/`, or
 * at `/mcp` on the issuer's when that is unset, as on a Private Cloud. Sign-in stays on the issuer: the metadata here names it. OAuth clients that look
 * for the authorization server's metadata on the MCP's own origin find it too: Core serves
 * `/.well-known/oauth-authorization-server` on every host it answers (`api/oidc/oidc.api.ts`).
 *
 * The MCP's path below is `/` on its own origin and `/mcp` on the issuer's (`mcpPath()`). A request to the path the MCP
 * doesn't own goes on to Core's later routes, so a Private Cloud's admin portal still serves its homepage at `/`.
 *
 *   POST <path>   one JSON-RPC message (`services/mcp/server.ts`), with an AI client's access token as the bearer
 *               (`services/mcp/access-token.ts`), or a workspace key (`services/mcp/workspace-key.ts`). The answer is one JSON response; a notification is 202.
 *   GET|DELETE <path>   405: Core opens no event stream and keeps no session.
 *   GET  /.well-known/oauth-protected-resource, and with `/mcp` after it when that is the path
 *               the protected resource metadata (RFC 9728): the resource, and Core's sign-in server as the
 *               authorization server.
 *
 * A request without a token Core accepts is 401 with `WWW-Authenticate` naming that metadata, which is how an AI
 * client finds where to sign the person in. Every response is `no-store`. With the sign-in server off, the MCP owns no
 * path, and its metadata is 404.
 */

import {createLogger} from "@mentra/cloud-shared"
import {Hono, type Context} from "hono"
import {bodyLimit} from "hono/body-limit"

import {mcpCaller} from "../../services/mcp/access-token"
import {handleMcpMessage} from "../../services/mcp/server"
import {workspaceKeyCaller} from "../../services/mcp/workspace-key"
import {isCredentialToken} from "../../services/workspaces/credential.service"
import {MCP_SCOPE, mcpOrigin, mcpPath, mcpResource, oidcIssuer} from "../../services/oidc/config"
import {bearerToken} from "../../services/signin/principal.service"
import {callerContext} from "../middleware/context.middleware"
import type {AppEnv} from "../../types/hono.types"

const logger = createLogger("core").child({service: "mcp-api"})

const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource"

/** The protected resource metadata's path for the Mentra MCP (RFC 9728: the resource's path after the well-known one). */
export function mcpResourceMetadataPath(): string {
  const path = mcpPath()
  return path === "/" ? RESOURCE_METADATA_PATH : `${RESOURCE_METADATA_PATH}${path}`
}
/** The largest request Core reads: arguments are small, and files never come inline in Phase 1. */
const MCP_BODY_LIMIT_BYTES = 256 * 1024

function notFound(c: Context<AppEnv>) {
  c.header("cache-control", "no-store")
  return c.json({error: "not_found"}, 404)
}

function resourceMetadata(c: Context<AppEnv>) {
  const issuer = oidcIssuer()
  const resource = mcpResource()
  if (!issuer || !resource) return notFound(c)
  c.header("cache-control", "no-store")
  return c.json({
    resource,
    resource_name: "Mentra",
    authorization_servers: [issuer],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
  })
}

function unauthorized(c: Context<AppEnv>, origin: string, tokenSent: boolean) {
  c.header("cache-control", "no-store")
  const error = tokenSent ? ', error="invalid_token"' : ""
  c.header("www-authenticate", `Bearer resource_metadata="${origin}${mcpResourceMetadataPath()}", scope="${MCP_SCOPE}"${error}`)
  return c.json({error: tokenSent ? "invalid_token" : "unauthorized"}, 401)
}

/** Whether this request is to the MCP's own path: `/` or `/mcp`, and only with the sign-in server on. */
function isMcpPath(c: Context<AppEnv>): boolean {
  return mcpOrigin() !== null && c.req.path === mcpPath()
}

async function message(c: Context<AppEnv>) {
  const origin = mcpOrigin()
  if (!origin) return notFound(c)
  const token = bearerToken(c.req.header("authorization"))
  const caller = !token ? null : isCredentialToken(token) ? await workspaceKeyCaller(token) : await mcpCaller(token)
  if (!caller) return unauthorized(c, origin, !!token)
  c.header("cache-control", "no-store")
  let body: unknown
  try {
    body = JSON.parse(await c.req.text())
  } catch {
    return c.json({jsonrpc: "2.0", id: null, error: {code: -32700, message: "Parse error"}}, 400)
  }
  try {
    const answer = await handleMcpMessage(caller, body)
    if (!answer) return c.body(null, 202)
    return c.json(answer)
  } catch (error) {
    logger.error({clientId: caller.clientId, error: (error as Error)?.message}, "mcp request failed")
    const id = (body as {id?: unknown} | null)?.id
    return c.json({jsonrpc: "2.0", id: typeof id === "string" || typeof id === "number" ? id : null, error: {code: -32603, message: "Internal error"}}, 500)
  }
}

export function createMcpApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  app.get(RESOURCE_METADATA_PATH, resourceMetadata)
  app.get(`${RESOURCE_METADATA_PATH}/mcp`, (c) => (mcpPath() === "/mcp" ? resourceMetadata(c) : notFound(c)))
  // `/` and `/mcp` are both registered; on the one the MCP doesn't own, `next()` goes on to Core's later routes.
  const limit = bodyLimit({maxSize: MCP_BODY_LIMIT_BYTES, onError: (c) => c.json({jsonrpc: "2.0", id: null, error: {code: -32600, message: "Request too large"}}, 413)})
  app.on("POST", ["/", "/mcp"], callerContext, async (c, next) => {
    if (!isMcpPath(c)) return next()
    // The limit answers 413 itself, or runs the message, whose answer becomes the response.
    return (await limit(c, async () => {
      c.res = await message(c)
    })) ?? c.res
  })
  app.on(["GET", "DELETE"], ["/", "/mcp"], (c, next) => {
    if (!isMcpPath(c)) return next()
    c.header("allow", "POST")
    return c.json({error: "method_not_allowed"}, 405)
  })
  return app
}
