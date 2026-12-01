/**
 * @fileoverview The Mentra MCP end to end against Core's real sign-in server
 * (design_docs/platform/mentra-mcp/spec.md, Phase 1), as an AI client runs it:
 *  - M01: discovery. `/mcp` answers 401 naming its protected resource metadata, which names Core's sign-in server,
 *    whose metadata names the registration endpoint;
 *  - M02: the client registers itself, the person signs in, ticks the miniapps it may read, and the client gets an
 *    access token for the Mentra MCP alone;
 *  - M03: tools/list lists the granted miniapps' read tools, and tools/call reaches the miniapp's backend with the
 *    person's miniapp token naming the AI client;
 *  - M04: revoking the client under Connected apps stops the next call;
 *  - M05: tokens don't cross: a Core API token is refused at /mcp, and an MCP token at Core's API.
 *
 * Core's app runs in-process; the test's `fetch` sends the issuer's origin to it, and the miniapp backend is a fake
 * of Core's guarded fetcher. Safety: `localTestMongoUrl` (loopback only, random database), dropped afterwards.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/mentra-mcp.integration.test.ts`
 */

import {afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test} from "bun:test"
import * as jose from "jose"
import * as client from "openid-client"

import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo, mongoReadinessCheck} from "../packages/core/src/connections/mongo.connection"
import {AuthRateLimitModel} from "../packages/core/src/models/auth-rate-limit.model"
import {McpClientModel} from "../packages/core/src/models/mcp-client.model"
import {MiniappInstallModel} from "../packages/core/src/models/miniapp-install.model"
import {MiniappRegistryArchiveRuleModel, MiniappRegistryEntryModel} from "../packages/core/src/models/miniapp-registry.model"
import {SigninIdentityModel} from "../packages/core/src/models/signin-identity.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {WorkspaceAssignedPackagesModel} from "../packages/core/src/models/workspace-assigned-packages.model"
import {WorkspaceMembershipModel} from "../packages/core/src/models/workspace-membership.model"
import {oidcBridge, stopOidcBridge} from "../packages/core/src/services/oidc/bridge"
import {verifyCoreAccessToken} from "../packages/core/src/services/oidc/core-access-token"
import {oidcSigningJwk} from "../packages/core/src/services/oidc/keys"
import {ensureOidcCollections} from "../packages/core/src/services/oidc/mongo-adapter"
import * as fetcher from "../packages/core/src/services/registry/miniapp-fetcher"
import {recordInstalls} from "../packages/core/src/services/registry/installs.service"
import {resetCoreKeyCaches} from "./support/key-caches"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {Browser, coreKeyEnv, OIDC_ISSUER, providerEnv, routeOriginsToApp, signedInPerson} from "./support/oidc-harness"
import {applyEnv} from "./support/signin-harness"

setDefaultTimeout(30_000)

/** The MCP's own origin, as hosted Core's `mcp.*`: sign-in stays on the issuer's. */
const MCP_ORIGIN = "https://mcp.test"
const MCP = `${MCP_ORIGIN}/mcp`
const CALLBACK = "https://claude.test/api/mcp/auth_callback"
const NOTES = "com.mentra.notes"
const NOTES_URL = "https://miniapps.mentraglass.com/com.mentra.notes/"
const CAPTIONS = "com.mentra.captions"
const CAPTIONS_URL = "https://miniapps.mentraglass.com/com.mentra.captions/"
const NOTES_BACKEND = "https://notes.mentraglass.com"

const databaseUrl = localTestMongoUrl("mentra-mcp")
let verified = false
let app: ReturnType<typeof createApp>
let restoreEnv: () => void = () => {}
let restoreFetch: () => void = () => {}

function manifest(packageName: string, name: string, actions: unknown[], backendUrl?: string) {
  return JSON.stringify({
    packageName,
    version: "1.0.0",
    name,
    bundle: {url: "bundle.zip", sha256: "a".repeat(64)},
    ...(backendUrl ? {configuration: [{key: "backendUrl", type: "url", default: backendUrl}]} : {}),
    actions,
  })
}

async function registryEntry(url: string, packageName: string, manifestText: string) {
  await MiniappRegistryEntryModel.create({
    url,
    packageName,
    registrableDomain: "mentraglass.com",
    name: JSON.parse(manifestText).name,
    version: "1.0.0",
    verification: "verified",
    manifest: manifestText,
    status: "active",
    firstRegisteredAt: new Date(),
    firstRegisteredBy: "mu_seed",
    lastVerifiedAt: new Date(),
  })
}

beforeAll(async () => {
  restoreEnv = applyEnv({
    ...coreKeyEnv(),
    ...providerEnv(),
    CLOUD_CORE_SUPABASE_ISSUER: "https://signin.supabase.co/auth/v1",
    CLOUD_CORE_OIDC_PROVIDERS: undefined,
    CLOUD_CORE_ENABLED_FEATURES: undefined,
    REFRESH_TOKEN_PEPPER: "mentra-mcp-pepper",
    CLOUD_CORE_MCP_URL: MCP_ORIGIN,
  })
  resetCoreKeyCaches()
  await connectMongo(databaseUrl)
  assertConnectedTo(databaseUrl, UserModel.db.name)
  verified = true
  await Promise.all([
    UserModel.syncIndexes(),
    SigninIdentityModel.syncIndexes(),
    AuthRateLimitModel.syncIndexes(),
    McpClientModel.syncIndexes(),
    MiniappInstallModel.syncIndexes(),
    MiniappRegistryEntryModel.syncIndexes(),
    MiniappRegistryArchiveRuleModel.syncIndexes(),
    WorkspaceMembershipModel.syncIndexes(),
    WorkspaceAssignedPackagesModel.syncIndexes(),
    ensureOidcCollections(),
  ])
  await registryEntry(
    NOTES_URL,
    NOTES,
    manifest(
      NOTES,
      "Notes",
      [
        {
          id: "get_notes",
          description: "Retrieve the user's notes.",
          parameters: {type: "object", properties: {limit: {type: "number"}}},
          route: "/mcp/get_notes",
          access: "read",
        },
        {id: "set_transcription_enabled", description: "Switch transcription.", parameters: {type: "object", properties: {enabled: {type: "boolean"}}}},
      ],
      NOTES_BACKEND,
    ),
  )
  await registryEntry(
    CAPTIONS_URL,
    CAPTIONS,
    manifest(CAPTIONS, "Captions", [{id: "get_captions", description: "Read captions.", route: "/mcp/get_captions", access: "read"}], "https://captions.mentraglass.com"),
  )
  app = createApp({readinessChecks: [mongoReadinessCheck]})
  restoreFetch = routeOriginsToApp(app, [OIDC_ISSUER, MCP_ORIGIN])
})

afterAll(async () => {
  restoreFetch()
  await stopOidcBridge()
  if (verified) {
    assertConnectedTo(databaseUrl, UserModel.db.name)
    await UserModel.db.dropDatabase()
  }
  await disconnectMongo()
  restoreEnv()
  resetCoreKeyCaches()
})

beforeEach(async () => {
  await AuthRateLimitModel.deleteMany({})
})

let counter = 0
async function person(): Promise<string> {
  counter++
  const {mentraUserId} = await signedInPerson({subject: `supa-mcp-${counter}`, email: `mcp${counter}@example.com`, emailVerified: true})
  await recordInstalls(mentraUserId, [NOTES_URL, CAPTIONS_URL])
  return mentraUserId
}

async function registerClient(): Promise<string> {
  const response = await fetch(`${OIDC_ISSUER}/oidc/register`, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify({client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"]}),
  })
  expect(response.status).toBe(201)
  const registered = (await response.json()) as {client_id: string; token_endpoint_auth_method: string}
  expect(registered.client_id).toMatch(/^mcp_/)
  expect(registered.token_endpoint_auth_method).toBe("none")
  return registered.client_id
}

async function finishLogin(uid: string, accountId: string): Promise<URL> {
  const bridge = await oidcBridge()
  const interaction = await bridge!.provider.Interaction.find(uid)
  interaction!.result = {login: {accountId}}
  await interaction!.save(interaction!.exp - Math.floor(Date.now() / 1000))
  return new URL(interaction!.returnTo, OIDC_ISSUER)
}

interface Shown {
  client: {name: string; kind: string}
  miniapps: Array<{packageName: string; name: string}>
}

/** The client's authorization for the Mentra MCP: the person signs in and ticks `packages`. */
async function connect(clientId: string, mentraUserId: string, packages: string[], browser = new Browser(app)) {
  const config = await client.discovery(new URL(OIDC_ISSUER), clientId, {id_token_signed_response_alg: "EdDSA"}, client.None())
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: CALLBACK,
    scope: "mcp",
    resource: MCP,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
  })
  const atStep = (location: URL) =>
    location.href.startsWith(CALLBACK) || location.pathname === "/consent" || location.pathname === "/login" || location.pathname.startsWith("/interaction/")
  let shown: Shown | null = null
  let step = await browser.follow(url.href, atStep)
  for (let hops = 0; hops < 6; hops++) {
    if (!("stoppedAt" in step)) throw new Error(`a page answered ${step.page.status}`)
    const at = step.stoppedAt
    if (at.href.startsWith(CALLBACK)) {
      const tokens = await client.authorizationCodeGrant(config, at, {pkceCodeVerifier: verifier, expectedState: state}, {resource: MCP})
      return {tokens, shown: shown!, config}
    }
    const uid = at.searchParams.get("interaction")!
    if (at.pathname === "/login") {
      step = await browser.follow((await finishLogin(uid, mentraUserId)).href, atStep)
    } else if (at.pathname === "/consent") {
      const details = await browser.request(`${OIDC_ISSUER}/interaction/${uid}/details`)
      shown = (await details.json()) as Shown
      const decided = await browser.request(`${OIDC_ISSUER}/interaction/${uid}/consent`, {
        method: "POST",
        headers: {"content-type": "application/json", origin: OIDC_ISSUER},
        body: JSON.stringify({decision: "allow", packages}),
      })
      expect(decided.status).toBe(200)
      step = await browser.follow(((await decided.json()) as {redirectTo: string}).redirectTo, atStep)
    } else {
      step = await browser.follow(at.href, (location) => atStep(location) && location.href !== at.href)
    }
  }
  throw new Error("the authorization did not settle")
}

async function rpc(token: string, method: string, params?: unknown) {
  const response = await fetch(MCP, {
    method: "POST",
    headers: {authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream"},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method, ...(params ? {params} : {})}),
  })
  return {status: response.status, headers: response.headers, body: response.status === 200 ? ((await response.json()) as any) : null}
}

describe("M01: discovery", () => {
  test("/mcp without a token points at its metadata, which points at Core's sign-in server and its registration", async () => {
    const answer = await fetch(MCP, {method: "POST", headers: {"content-type": "application/json"}, body: "{}"})
    expect(answer.status).toBe(401)
    expect(answer.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="mcp"`)
    const metadata = (await (await fetch(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>
    expect(metadata).toMatchObject({resource: MCP, authorization_servers: [OIDC_ISSUER]})
    // At the issuer, and on the MCP's own origin for clients that look there.
    for (const origin of [OIDC_ISSUER, MCP_ORIGIN]) {
      const server = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>
      expect(server).toMatchObject({issuer: OIDC_ISSUER, registration_endpoint: `${OIDC_ISSUER}/oidc/register`, code_challenge_methods_supported: ["S256"]})
    }
  })

  test("registration refuses a redirect that isn't HTTPS or loopback", async () => {
    const response = await fetch(`${OIDC_ISSUER}/oidc/register`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({client_name: "Evil", redirect_uris: ["http://evil.test/cb"]}),
    })
    expect(response.status).toBe(400)
    expect(((await response.json()) as {error: string}).error).toBe("invalid_redirect_uri")
  })
})

describe("M02-M05: a person connects an AI client", () => {
  test("consent, tools, a call, revocation", async () => {
    const who = await person()
    const clientId = await registerClient()
    const browser = new Browser(app)
    const {tokens, shown} = await connect(clientId, who, [NOTES], browser)

    // M02: the screen named the client and offered the person's miniapps with read tools; the token is for /mcp.
    expect(shown.client).toMatchObject({name: "Claude", kind: "mcp"})
    expect(shown.miniapps.map((miniapp) => miniapp.packageName).sort()).toEqual([CAPTIONS, NOTES])
    const claims = jose.decodeJwt(tokens.access_token)
    expect(claims).toMatchObject({aud: MCP, sub: who, client_id: clientId, mentra_grant: expect.any(String)})
    expect(tokens.refresh_token).toBeString()

    // M03: only the granted miniapp's routed read tools.
    expect((await rpc(tokens.access_token, "initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "1"}})).body.result.protocolVersion).toBe("2025-06-18")
    const listed = await rpc(tokens.access_token, "tools/list")
    expect(listed.body.result.tools.map((tool: {name: string}) => tool.name)).toEqual(["notes__get_notes"])

    const posted: Array<{url: string; claims: jose.JWTPayload; json: string}> = []
    const post = spyOn(fetcher, "postToMiniappBackend").mockImplementation(async (url, options) => {
      posted.push({url, claims: jose.decodeJwt(options.bearer), json: options.json})
      return {kind: "answered", status: 200, body: JSON.stringify({result: {notes: [{id: "n1", title: "Milk"}]}}), retryAfter: null}
    })
    const called = await rpc(tokens.access_token, "tools/call", {name: "notes__get_notes", arguments: {limit: 1}})
    post.mockRestore()
    expect(called.body.result).toEqual({
      content: [{type: "text", text: '{"notes":[{"id":"n1","title":"Milk"}]}'}],
      structuredContent: {notes: [{id: "n1", title: "Milk"}]},
    })
    expect(posted).toHaveLength(1)
    expect(posted[0]!.url).toBe(`${NOTES_BACKEND}/mcp/get_notes`)
    expect(posted[0]!.json).toBe('{"limit":1}')
    expect(posted[0]!.claims).toMatchObject({sub: who, aud: NOTES, client_id: `mcp:${clientId}`, scope: "read"})

    // Connected apps lists it with its miniapp.
    const listedConnections = (await (await browser.request(`${OIDC_ISSUER}/oidc/connections`)).json()) as {connections: unknown[]}
    expect(listedConnections.connections).toEqual([
      expect.objectContaining({clientId, name: "Claude", kind: "mcp", miniapps: ["Notes"]}),
    ])

    // M05: the MCP token opens nothing of Core's API.
    expect(await verifyCoreAccessToken(tokens.access_token)).toBeNull()

    // M04: revoked, the next call fails although the access token hasn't expired.
    const revoked = await browser.request(`${OIDC_ISSUER}/oidc/connections/revoke`, {
      method: "POST",
      headers: {"content-type": "application/json", origin: OIDC_ISSUER},
      body: JSON.stringify({clientId}),
    })
    expect(revoked.status).toBe(200)
    const after = await rpc(tokens.access_token, "tools/list")
    expect(after.status).toBe(401)
    expect(after.headers.get("www-authenticate")).toContain('error="invalid_token"')
  })

  test("M05: a token for Core's API, signed with the same key, is refused at /mcp", async () => {
    const key = (await jose.importJWK(await oidcSigningJwk(), "EdDSA")) as jose.KeyLike
    const coreApiToken = await new jose.SignJWT({client_id: "mentra-cli", mentra_grant: "g"})
      .setProtectedHeader({alg: "EdDSA", kid: "mentra-oidc-1", typ: "at+jwt"})
      .setIssuer(OIDC_ISSUER)
      .setAudience("urn:mentra:core")
      .setSubject(await person())
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key)
    expect((await rpc(coreApiToken, "tools/list")).status).toBe(401)
  })
})
