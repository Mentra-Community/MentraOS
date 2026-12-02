/**
 * @fileoverview Connected apps: the miniapp websites a person has allowed to sign them in with Mentra, and the AI
 * clients they have allowed to read miniapps through the Mentra MCP, for the sign-in site's `/connections` page. These run inside the provider, on the issuer's origin, and know
 * the person by the provider's own session cookie: no token is involved.
 *
 *   GET  /oidc/connections
 *        `{connections: [{clientId, name, kind, scopes, miniapps, grantedAt}], mcpUrl}`, one per website or AI client, oldest
 *        grant first; `kind` is `website` or `mcp`, and `miniapps` names the miniapps an AI client may read. 401
 *        `{error: "sign_in_required"}` without a session Core still accepts. First-party clients are not
 *        listed: the person never granted them anything.
 *   POST /oidc/connections/revoke   `{clientId}`
 *        Ends every grant the person gave that website or AI client, with its codes and refresh tokens: the site's
 *        next refresh fails, an AI client's next call to the Mentra MCP fails, and the next sign-in asks again. `{revoked: true}` whether or not there
 *        was a grant, so the answer says nothing about which websites exist.
 *   GET  /oidc/connections/sign-in
 *        Sends a browser without a session through sign-in and back to `/connections`, as the sign-in
 *        site's own client. The page drops the code it comes back with; nothing ever redeems it.
 *
 * Every response is `no-store`. The POST is same-origin only and rate-limited per IP.
 */

import {randomBytes} from "node:crypto"

import {createLogger} from "@mentra/cloud-shared"
import type Provider from "oidc-provider"

import {loadAccount} from "../../services/oidc/account"
import {extendProvider} from "../../services/oidc/bridge"
import {ACCOUNT_CLIENT_ID, CONNECTIONS_PATH} from "../../services/oidc/clients"
import {mcpResource, OIDC_ROUTES, oidcIssuer} from "../../services/oidc/config"
import {anyGrantedPackage, grantedPackagesOf} from "../../services/mcp/grants"
import {mcpClientNames, isMcpClientId} from "../../services/oidc/mcp-clients.service"
import {listGrants, revokeGrantsOfClient} from "../../services/oidc/mongo-adapter"
import {MiniappRegistryEntryModel} from "../../models/miniapp-registry.model"
import {isWebsiteClientId, websiteClientNames} from "../../services/oidc/website-clients.service"
import {s256} from "../../services/signin/random"
import {clientIp, isSameOrigin, json, readJsonBody, redirect, withinLimit, type KoaContext} from "./provider-http"

const logger = createLogger("core").child({service: "oidc-connections"})

const BASE = "/oidc/connections"
const REVOKE_LIMIT_PER_MINUTE = 30
const SIGN_IN_LIMIT_PER_MINUTE = 20

export interface Connection {
  clientId: string
  name: string
  kind: "website" | "mcp"
  scopes: string[]
  /** For an AI client: the names of the miniapps it may read. Empty for a website. */
  miniapps: string[]
  /** When the person first allowed the website, among the grants still alive. */
  grantedAt: string | null
}

/** The person this browser is signed in as at the sign-in server, or null when Core no longer accepts them. */
async function signedInPerson(provider: Provider, ctx: KoaContext): Promise<string | null> {
  const session = await provider.Session.get(ctx as Parameters<typeof provider.Session.get>[0])
  const accountId = session.accountId
  if (!accountId) return null
  return (await loadAccount(accountId, session.loginTs)) ? accountId : null
}

/** The names of these packages, as the registry read them from their manifests; the package name otherwise. */
async function miniappNames(packageNames: string[]): Promise<Map<string, string>> {
  if (packageNames.length === 0) return new Map()
  const rows = await MiniappRegistryEntryModel.find({packageName: {$in: packageNames}, name: {$ne: null}})
    .select({_id: 0, packageName: 1, name: 1})
    .lean<Array<{packageName: string; name: string}>>()
  return new Map(rows.map(row => [row.packageName, row.name]))
}

/** The websites and AI clients a person has allowed, one entry each, however many times they signed in. */
export async function connectionsOf(mentraUserId: string): Promise<Connection[]> {
  const grants = (await listGrants(mentraUserId)).filter(grant => isWebsiteClientId(grant.clientId) || isMcpClientId(grant.clientId))
  const clientIds = [...new Set(grants.map(grant => grant.clientId))]
  const [websiteNames, mcpNames] = await Promise.all([
    websiteClientNames(clientIds.filter(isWebsiteClientId)),
    mcpClientNames(clientIds.filter(isMcpClientId)),
  ])
  const resource = mcpResource()
  const packagesOf = (grant: (typeof grants)[number]) => (resource ? [...anyGrantedPackage(grantedPackagesOf(grant.resources[resource] ?? []))] : [])
  const packageNames = await miniappNames([...new Set(grants.flatMap(packagesOf))])
  const byClient = new Map<string, Connection & {packages: Set<string>}>()
  for (const grant of grants) {
    const kind = isMcpClientId(grant.clientId) ? "mcp" : "website"
    // A client that was removed or expired has no name to show and no tokens to end.
    const name = (kind === "mcp" ? mcpNames : websiteNames).get(grant.clientId)
    if (name === undefined) continue
    const existing = byClient.get(grant.clientId)
    if (existing) {
      existing.scopes = [...new Set([...existing.scopes, ...grant.scopes])]
      for (const packageName of packagesOf(grant)) existing.packages.add(packageName)
    } else {
      byClient.set(grant.clientId, {
        clientId: grant.clientId,
        name,
        kind,
        scopes: grant.scopes,
        miniapps: [],
        packages: new Set(packagesOf(grant)),
        grantedAt: grant.grantedAt?.toISOString() ?? null,
      })
    }
  }
  return [...byClient.values()].map(({packages, ...connection}) => ({
    ...connection,
    miniapps: [...packages].map(packageName => packageNames.get(packageName) ?? packageName),
  }))
}

async function list(provider: Provider, ctx: KoaContext): Promise<void> {
  const mentraUserId = await signedInPerson(provider, ctx)
  if (!mentraUserId) return json(ctx, 401, {error: "sign_in_required"})
  // `mcpUrl`: what the person adds to an AI client to connect it, shown on the page with the steps.
  return json(ctx, 200, {connections: await connectionsOf(mentraUserId), mcpUrl: mcpResource()})
}

async function revoke(provider: Provider, ctx: KoaContext, issuer: string): Promise<void> {
  // The body is read in full before anything else, so every answer leaves the connection clean.
  const body = await readJsonBody(ctx.req)
  if (!isSameOrigin(ctx, issuer)) return json(ctx, 403, {error: "forbidden"})
  if (!(await withinLimit(`oidc-connections-revoke:ip:${clientIp(ctx)}`, REVOKE_LIMIT_PER_MINUTE))) return json(ctx, 429, {error: "too_many_requests"})
  const mentraUserId = await signedInPerson(provider, ctx)
  if (!mentraUserId) return json(ctx, 401, {error: "sign_in_required"})
  const clientId = typeof body?.clientId === "string" ? body.clientId : ""
  if (!(isWebsiteClientId(clientId) || isMcpClientId(clientId)) || clientId.length > 64) return json(ctx, 400, {error: "invalid_request"})
  const ended = await revokeGrantsOfClient(mentraUserId, clientId)
  if (ended > 0) logger.info({mentraUserId, clientId, grants: ended}, "a person revoked a connected app")
  return json(ctx, 200, {revoked: true})
}

async function signIn(ctx: KoaContext, issuer: string): Promise<void> {
  if (!(await withinLimit(`oidc-connections-sign-in:ip:${clientIp(ctx)}`, SIGN_IN_LIMIT_PER_MINUTE))) return json(ctx, 429, {error: "too_many_requests"})
  const url = new URL(`${issuer}${OIDC_ROUTES.authorization}`)
  url.search = new URLSearchParams({
    client_id: ACCOUNT_CLIENT_ID,
    response_type: "code",
    scope: "openid",
    redirect_uri: `${issuer}${CONNECTIONS_PATH}`,
    // The verifier is thrown away here: the code this request ends in can never be redeemed.
    code_challenge: s256(randomBytes(32).toString("base64url")),
    code_challenge_method: "S256",
    state: randomBytes(16).toString("base64url"),
  }).toString()
  return redirect(ctx, url.href)
}

/** Mount Connected apps on a provider. */
export function installConnectionRoutes(provider: Provider): void {
  provider.use(async (ctx, next) => {
    if (ctx.path !== BASE && !ctx.path.startsWith(`${BASE}/`)) return next()
    const issuer = oidcIssuer()
    if (!issuer) return json(ctx, 404, {error: "not_found"})
    try {
      if (ctx.path === BASE && ctx.method === "GET") return await list(provider, ctx)
      if (ctx.path === `${BASE}/revoke` && ctx.method === "POST") return await revoke(provider, ctx, issuer)
      if (ctx.path === `${BASE}/sign-in` && ctx.method === "GET") return await signIn(ctx, issuer)
      return json(ctx, 404, {error: "not_found"})
    } catch (err) {
      logger.error({errorName: (err as Error)?.name}, "connected apps request failed")
      return json(ctx, 503, {error: "temporarily_unavailable"})
    }
  })
}

extendProvider(installConnectionRoutes)
