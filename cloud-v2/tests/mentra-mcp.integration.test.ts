/**
 * @fileoverview The Mentra MCP end to end against Core's real sign-in server
 * (design_docs/platform/mentra-mcp/spec.md, Phase 1), as an AI client runs it:
 *  - M01: discovery. The MCP's own origin answers 401 naming its protected resource metadata, which names Core's sign-in server,
 *    whose metadata names the registration endpoint;
 *  - M02: the client registers itself, the person signs in, allows Read and, if they tick it, Write, and the client
 *    gets an access token for the Mentra MCP alone;
 *  - M03: tools/list lists the person's miniapps' read tools, and their write tools with Write, including miniapps
 *    installed after the grant; tools/call reaches the miniapp's backend with the person's miniapp token naming the AI
 *    client;
 *  - M04: revoking the client under Connected apps stops the next call;
 *  - M05: tokens don't cross: a Core API token is refused at the MCP, and an MCP token at Core's API;
 *  - M06: a workspace key with `tools.read` lists and calls its creator's own miniapps' and its workspace's assigned
 *    miniapps' read tools, over the MCP and over REST (`/api/tools`), as its creator; a token names the key's own
 *    workspace, with the creator's role there now, only for a miniapp that workspace assigns.
 *
 * Core's app runs in-process; the test's `fetch` sends the issuer's origin to it, and the miniapp backend is a fake
 * of Core's guarded fetcher. Safety: `localTestMongoUrl` (loopback only, random database), dropped afterwards.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/mentra-mcp.integration.test.ts`
 */

import {afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test} from "bun:test"
import type {WorkspaceToolsResponse} from "@mentra/workspace-contract"
import * as jose from "jose"
import * as client from "openid-client"

import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo, mongoReadinessCheck} from "../packages/core/src/connections/mongo.connection"
import {AuthRateLimitModel} from "../packages/core/src/models/auth-rate-limit.model"
import {McpClientModel} from "../packages/core/src/models/mcp-client.model"
import {MiniappInstallModel} from "../packages/core/src/models/miniapp-install.model"
import {MiniappRegistryArchiveRuleModel, MiniappRegistryEntryModel} from "../packages/core/src/models/miniapp-registry.model"
import {SigninIdentityModel} from "../packages/core/src/models/signin-identity.model"
import {AccessCredentialModel} from "../packages/core/src/models/access-credential.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {WorkspaceModel} from "../packages/core/src/models/workspace.model"
import {WorkspaceAssignedPackagesModel} from "../packages/core/src/models/workspace-assigned-packages.model"
import {WorkspaceMembershipModel} from "../packages/core/src/models/workspace-membership.model"
import {oidcBridge, stopOidcBridge} from "../packages/core/src/services/oidc/bridge"
import {verifyCoreAccessToken} from "../packages/core/src/services/oidc/core-access-token"
import {oidcSigningJwk} from "../packages/core/src/services/oidc/keys"
import {ensureOidcCollections} from "../packages/core/src/services/oidc/mongo-adapter"
import * as fetcher from "../packages/core/src/services/registry/miniapp-fetcher"
import {recordInstalls} from "../packages/core/src/services/registry/installs.service"
import {createPortalSession} from "../packages/core/src/services/signin/browser-session.service"
import {createWorkspaceCredential, revokeCredential} from "../packages/core/src/services/workspaces/credential.service"
import {createWorkspace} from "../packages/core/src/services/workspaces/workspace.service"
import {resetCoreKeyCaches} from "./support/key-caches"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {Browser, coreKeyEnv, OIDC_ISSUER, providerEnv, routeOriginsToApp, signedInPerson} from "./support/oidc-harness"
import {applyEnv, PORTAL_COOKIE, PORTAL_ORIGIN} from "./support/signin-harness"

setDefaultTimeout(30_000)

/** The MCP's own origin, as hosted Core's `mcp.*`: sign-in stays on the issuer's. */
const MCP_ORIGIN = "https://mcp.test"
/** The MCP and its resource: the bare origin, written as URLs are normalized. */
const MCP = `${MCP_ORIGIN}/`
const CALLBACK = "https://claude.test/api/mcp/auth_callback"
const NOTES = "com.mentra.notes"
const NOTES_URL = "https://miniapps.mentraglass.com/com.mentra.notes/"
const CAPTIONS = "com.mentra.captions"
const CAPTIONS_URL = "https://miniapps.mentraglass.com/com.mentra.captions/"
const NOTES_BACKEND = "https://notes.mentraglass.com"
const DOCS = "com.mentra.documentation"
const DOCS_URL = "https://miniapps.mentraglass.com/com.mentra.documentation/"
const DOCS_BACKEND = "https://documentation.mentraglass.com"
const ACME = "com.acme.fieldnotes"
const ACME_URL = "https://miniapps.acme.example/com.acme.fieldnotes/"
const ACME_BACKEND = "https://fieldnotes.acme.example"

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

async function registryEntry(url: string, packageName: string, manifestText: string, registrableDomain = "mentraglass.com") {
  await MiniappRegistryEntryModel.create({
    url,
    packageName,
    registrableDomain,
    name: JSON.parse(manifestText).name,
    version: "1.0.0",
    verification: "verified",
    manifest: manifestText,
    status: "active",
    firstRegisteredAt: new Date(),
    firstRegisteredBy: "mu_seed",
    iconUrl: `${url}icon.png`,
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
    CLOUD_CORE_ENTERPRISE_PORTAL_URL: PORTAL_ORIGIN,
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
    WorkspaceModel.syncIndexes(),
    AccessCredentialModel.syncIndexes(),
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
        {id: "create_note", description: "Write a note.", parameters: {type: "object", properties: {text: {type: "string"}}}, route: "/mcp/create_note", access: "write"},
      ],
      NOTES_BACKEND,
    ),
  )
  await registryEntry(
    CAPTIONS_URL,
    CAPTIONS,
    manifest(CAPTIONS, "Captions", [{id: "get_captions", description: "Read captions.", route: "/mcp/get_captions", access: "read"}], "https://captions.mentraglass.com"),
  )
  await registryEntry(
    DOCS_URL,
    DOCS,
    manifest(
      DOCS,
      "Docs",
      [
        {
          id: "export_reports",
          description: "Export the workspace's reports.",
          parameters: {type: "object", properties: {since: {type: "string"}, format: {type: "string", enum: ["csv", "json"]}}},
          route: "/mcp/export_reports",
          access: "read",
          role: "admin",
        },
        {id: "get_report", description: "One report.", parameters: {type: "object", properties: {id: {type: "string"}}, required: ["id"]}, route: "/mcp/get_report", access: "read"},
        {id: "delete_report", description: "Delete a report.", route: "/mcp/delete_report"},
      ],
      DOCS_BACKEND,
    ),
  )
  await registryEntry(
    ACME_URL,
    ACME,
    manifest(ACME, "Field notes", [{id: "get_field_notes", description: "Read field notes.", route: "/mcp/get_field_notes", access: "read"}], ACME_BACKEND),
    "acme.example",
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
}

/**
 * The client's authorization for the Mentra MCP: the person signs in and allows Read, and Write when `write`. `request`
 * is what else the client asks for; Claude asks `prompt=consent` with `offline_access` among its scopes.
 */
async function connect(
  clientId: string,
  mentraUserId: string,
  write: boolean,
  browser = new Browser(app),
  request: {scope?: string; prompt?: string} = {},
) {
  const config = await client.discovery(new URL(OIDC_ISSUER), clientId, {id_token_signed_response_alg: "EdDSA"}, client.None())
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: CALLBACK,
    scope: request.scope ?? "mcp",
    resource: MCP,
    ...(request.prompt ? {prompt: request.prompt} : {}),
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
        body: JSON.stringify({decision: "allow", write}),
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
  test("the MCP's origin without a token points at its metadata, which points at Core's sign-in server and its registration", async () => {
    const answer = await fetch(MCP_ORIGIN, {method: "POST", headers: {"content-type": "application/json"}, body: "{}"})
    expect(answer.status).toBe(401)
    expect(answer.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource", scope="mcp"`)
    const metadata = (await (await fetch(`${MCP_ORIGIN}/.well-known/oauth-protected-resource`)).json()) as Record<string, unknown>
    expect(metadata).toMatchObject({resource: MCP, authorization_servers: [OIDC_ISSUER]})
    // At the issuer, and on the MCP's own origin for clients that look there.
    for (const origin of [OIDC_ISSUER, MCP_ORIGIN]) {
      const server = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>
      expect(server).toMatchObject({issuer: OIDC_ISSUER, registration_endpoint: `${OIDC_ISSUER}/oidc/register`, code_challenge_methods_supported: ["S256"]})
    }
  })

  test("on its own origin the MCP is at / alone: /mcp is not found", async () => {
    expect((await fetch(`${MCP_ORIGIN}/mcp`, {method: "POST", headers: {"content-type": "application/json"}, body: "{}"})).status).toBe(404)
    expect((await fetch(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404)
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
    const {tokens, shown} = await connect(clientId, who, true, browser)

    // M02: the screen named the client and lists no miniapps: the grant covers every one; the token is for the MCP.
    expect(shown.client).toMatchObject({name: "Claude", kind: "mcp"})
    expect(shown).not.toHaveProperty("miniapps")
    const claims = jose.decodeJwt(tokens.access_token)
    expect(claims).toMatchObject({aud: MCP, sub: who, client_id: clientId, mentra_grant: expect.any(String)})
    expect(tokens.refresh_token).toBeString()

    // M03: every installed miniapp's routed tools, read and write; a phone-only action isn't one.
    expect((await rpc(tokens.access_token, "initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "1"}})).body.result.protocolVersion).toBe("2025-06-18")
    const listed = await rpc(tokens.access_token, "tools/list")
    expect(listed.body.result.tools.map((tool: {name: string; annotations: {readOnlyHint: boolean}}) => [tool.name, tool.annotations.readOnlyHint])).toEqual([
      ["captions__get_captions", true],
      ["notes__get_notes", true],
      ["notes__create_note", false],
    ])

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

    // Connected apps lists it with its access.
    const listedConnections = (await (await browser.request(`${OIDC_ISSUER}/oidc/connections`)).json()) as {connections: unknown[]}
    expect(listedConnections.connections).toEqual([
      expect.objectContaining({clientId, name: "Claude", kind: "mcp", access: "read_write"}),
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

  test("Allow finishes for a client that asks prompt=consent with offline_access, as Claude does", async () => {
    // Every scope it asks for is in the grant Allow saves: one left out sends the provider back to the consent screen.
    const {tokens} = await connect(await registerClient(), await person(), false, new Browser(app), {
      scope: "openid profile email offline_access mcp",
      prompt: "consent",
    })
    expect(jose.decodeJwt(tokens.access_token)).toMatchObject({aud: MCP})
    expect(tokens.refresh_token).toBeString()
  })


  test("a Read grant lists and calls read tools only, reaches miniapps installed after it, and a per-miniapp grant with a write scope reads as Read/Write", async () => {
    const who = await person()
    const clientId = await registerClient()
    const browser = new Browser(app)
    const {tokens} = await connect(clientId, who, false, browser)
    const names = async () => ((await rpc(tokens.access_token, "tools/list")).body.result.tools as Array<{name: string}>).map((tool) => tool.name).sort()
    expect(await names()).toEqual(["captions__get_captions", "notes__get_notes"])

    // A write tool is not the grant's: the call never reaches the backend.
    const post = spyOn(fetcher, "postToMiniappBackend")
    const refused = await rpc(tokens.access_token, "tools/call", {name: "notes__create_note", arguments: {text: "x"}})
    expect(post).not.toHaveBeenCalled()
    post.mockRestore()
    expect(refused.body.error ?? refused.body.result?.isError).toBeTruthy()

    // Installed after the grant: listed at the next call, without connecting again.
    await recordInstalls(who, [NOTES_URL, CAPTIONS_URL, DOCS_URL])
    expect(await names()).toEqual(["captions__get_captions", "documentation__get_report", "notes__get_notes"])

    const connections = async () => ((await (await browser.request(`${OIDC_ISSUER}/oidc/connections`)).json()) as {connections: Array<{access: string}>}).connections
    expect((await connections()).map((connection) => connection.access)).toEqual(["read"])

    // A grant made when a person ticked miniapps one by one: any write: scope makes it Read/Write, over every miniapp.
    const bridge = await oidcBridge()
    const grant = await bridge!.provider.Grant.find(String(jose.decodeJwt(tokens.access_token).mentra_grant))
    grant!.addResourceScope(MCP, `read:${NOTES} write:${NOTES}`)
    await grant!.save()
    expect(await names()).toEqual([
      "captions__get_captions",
      "documentation__delete_report",
      "documentation__get_report",
      "notes__create_note",
      "notes__get_notes",
    ])
    expect((await connections()).map((connection) => connection.access)).toEqual(["read_write"])
  })

  test("M05: a token for Core's API, signed with the same key, is refused at the MCP", async () => {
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

describe("M06: a workspace key", () => {
  async function member(label: string) {
    const {mentraUserId} = await signedInPerson({subject: `supa-mcp-key-${label}`, email: `key-${label}@example.com`, emailVerified: true})
    return {kind: "user" as const, mentraUserId, email: `key-${label}@example.com`, emailVerified: true, isOrganizationAdmin: false}
  }

  async function assign(workspaceId: string, packageNames: string[]) {
    await WorkspaceAssignedPackagesModel.create({workspaceId, packageNames, revision: 1})
  }

  function rest(path: string, token: string, body?: unknown) {
    return fetch(`${OIDC_ISSUER}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {authorization: `Bearer ${token}`, "content-type": "application/json"},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    })
  }

  test("lists and calls the workspace's read tools over REST and the MCP, as its creator in its own workspace", async () => {
    const owner = await member("owner")
    const workspace = await createWorkspace(owner, {name: "Key workspace"})
    // The creator's other workspace assigns Docs too: the key's token must still name the key's own.
    const other = await createWorkspace(owner, {name: "Other workspace"})
    await assign(workspace.workspaceId, [DOCS])
    await assign(other.workspaceId, [DOCS])
    const {token, credential} = await createWorkspaceCredential(owner, workspace.workspaceId, {name: "IT export"})
    // A key from before keys were Read or Read/Write, not yet converted, grants nothing.
    const old = await createWorkspaceCredential(owner, workspace.workspaceId, {name: "CI"})
    await AccessCredentialModel.updateOne({credentialId: old.credential.credentialId}, {$set: {scopes: ["miniapps.publish"]}})
    const publishOnly = old.token

    // A key that grants nothing, or none, can't call tools.
    expect((await rest("/api/tools", publishOnly)).status).toBe(401)
    expect((await fetch(`${OIDC_ISSUER}/api/tools`)).status).toBe(401)
    expect((await rpc(publishOnly, "tools/list")).status).toBe(401)

    // The assigned miniapp's read tools, the admin one included for an owner; never the write one.
    const listed = (await (await rest("/api/tools", token)).json()) as {tools: Array<{name: string; path: string}>}
    expect(listed.tools.map((tool) => [tool.name, tool.path])).toEqual([
      ["documentation__export_reports", "/api/tools/documentation/export_reports"],
      ["documentation__get_report", "/api/tools/documentation/get_report"],
    ])
    const overMcp = await rpc(token, "tools/list")
    expect(overMcp.body.result.tools.map((tool: {name: string}) => tool.name)).toEqual(["documentation__export_reports", "documentation__get_report"])

    const posted: Array<{url: string; claims: jose.JWTPayload; json: string}> = []
    const post = spyOn(fetcher, "postToMiniappBackend").mockImplementation(async (url, options) => {
      posted.push({url, claims: jose.decodeJwt(options.bearer), json: options.json})
      return {kind: "answered", status: 200, body: JSON.stringify({result: {url: "https://bucket.test/export.csv", reports: 3}}), retryAfter: null}
    })
    const called = await rest("/api/tools/documentation/export_reports", token, {format: "csv"})
    expect(called.status).toBe(200)
    expect(await called.json()).toEqual({result: {url: "https://bucket.test/export.csv", reports: 3}})
    expect(posted[0]!.url).toBe(`${DOCS_BACKEND}/mcp/export_reports`)
    expect(posted[0]!.json).toBe('{"format":"csv"}')
    expect(posted[0]!.claims).toMatchObject({
      sub: owner.mentraUserId,
      aud: DOCS,
      client_id: `key:${credential.credentialId}`,
      scope: "read",
      workspaceId: workspace.workspaceId,
      workspaceRole: "owner",
    })

    // The same tool over the MCP.
    const viaMcp = await rpc(token, "tools/call", {name: "documentation__get_report", arguments: {id: "r1"}})
    expect(viaMcp.body.result.structuredContent).toEqual({url: "https://bucket.test/export.csv", reports: 3})

    // Checked arguments, unknown tools and the backend's own errors answer with a status.
    const bad = await rest("/api/tools/documentation/get_report", token, {})
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as {error: {code: string}}).error.code).toBe("invalid_arguments")
    expect((await rest("/api/tools/documentation/delete_report", token, {})).status).toBe(404)
    post.mockImplementation(async () => ({kind: "answered", status: 404, body: JSON.stringify({error: {code: "report_not_found", message: "No such report."}}), retryAfter: null}))
    const missing = await rest("/api/tools/documentation/get_report", token, {id: "nope"})
    expect(missing.status).toBe(422)
    expect(await missing.json()).toEqual({error: {code: "report_not_found", message: "No such report."}})
    post.mockRestore()

    // Revoked, the next call fails.
    await revokeCredential(owner, credential.credentialId)
    expect((await rest("/api/tools", token)).status).toBe(401)
  })

  test("a key with tools.write also lists and calls the write tools, with the write scope", async () => {
    const owner = await member("writer")
    const workspace = await createWorkspace(owner, {name: "Writers"})
    await assign(workspace.workspaceId, [DOCS])
    const {token} = await createWorkspaceCredential(owner, workspace.workspaceId, {name: "IT", access: ["read", "write"]})
    const listed = (await (await rest("/api/tools", token)).json()) as {tools: Array<{name: string}>}
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      "documentation__export_reports",
      "documentation__get_report",
      "documentation__delete_report",
    ])
    const scopes: unknown[] = []
    const post = spyOn(fetcher, "postToMiniappBackend").mockImplementation(async (_url, options) => {
      scopes.push(jose.decodeJwt(options.bearer).scope)
      return {kind: "answered", status: 200, body: JSON.stringify({result: {deleted: true}}), retryAfter: null}
    })
    expect((await rest("/api/tools/documentation/delete_report", token, {})).status).toBe(200)
    expect((await rest("/api/tools/documentation/get_report", token, {id: "r1"})).status).toBe(200)
    post.mockRestore()
    expect(scopes).toEqual(["read write", "read"])
  })

  test("a person's AI client reaches the miniapps their workspace assigns, as them in that workspace, reported installed or not", async () => {
    const owner = await member("assigned")
    const workspace = await createWorkspace(owner, {name: "Field team"})
    await assign(workspace.workspaceId, [DOCS])
    const clientId = await registerClient()
    const {tokens} = await connect(clientId, owner.mentraUserId, true)
    // The workspace assigns it, and they are its owner there: its admin tool too, as for a key they made.
    const listed = await rpc(tokens.access_token, "tools/list")
    expect(listed.body.result.tools.map((tool: {name: string}) => tool.name)).toEqual([
      "documentation__export_reports",
      "documentation__get_report",
      "documentation__delete_report",
    ])
    const post = spyOn(fetcher, "postToMiniappBackend").mockResolvedValue({kind: "answered", status: 200, body: JSON.stringify({result: {id: "r1"}}), retryAfter: null})
    await rpc(tokens.access_token, "tools/call", {name: "documentation__get_report", arguments: {id: "r1"}})
    expect(jose.decodeJwt(post.mock.calls[0]![1].bearer)).toMatchObject({sub: owner.mentraUserId, client_id: `mcp:${clientId}`, workspaceId: workspace.workspaceId, workspaceRole: "owner"})
    post.mockRestore()
  })

  test("Portal lists each member the tools a key they made would reach, by their role, without making one", async () => {
    const owner = await member("portal")
    const workspace = await createWorkspace(owner, {name: "Portal tools"})
    await assign(workspace.workspaceId, [DOCS])
    const tools = async () => {
      const {cookieValue} = await createPortalSession("portal", {
        mentraUserId: owner.mentraUserId,
        tenantId: "mentra",
        sourceId: "mentra",
        subject: "supa-mcp-key-portal",
        email: owner.email,
        emailVerified: true,
        authTime: new Date(),
      })
      const response = await app.request(`http://localhost/api/portal/workspaces/${workspace.workspaceId}/tools`, {
        headers: {cookie: `${PORTAL_COOKIE}=${cookieValue}`},
      })
      expect(response.status).toBe(200)
      return ((await response.json()) as {items: Array<{name: string; access: string; path: string}>}).items
    }
    expect((await tools()).map((tool) => [tool.name, tool.access, tool.path])).toEqual([
      ["documentation__export_reports", "read", "/api/tools/documentation/export_reports"],
      ["documentation__get_report", "read", "/api/tools/documentation/get_report"],
      ["documentation__delete_report", "write", "/api/tools/documentation/delete_report"],
    ])
    await WorkspaceMembershipModel.updateOne({workspaceId: workspace.workspaceId, mentraUserId: owner.mentraUserId}, {$set: {role: "member"}})
    expect((await tools()).map((tool) => tool.name)).toEqual(["documentation__get_report", "documentation__delete_report"])
  })

  test("a key and a sign-in reach the creator's own miniapps, a third party's too, naming the key's workspace only for what it assigns, as Portal shows", async () => {
    const owner = await member("own-installs")
    const workspace = await createWorkspace(owner, {name: "Own installs"})
    // The creator's other workspace assigns Captions: the key never reaches it through that workspace.
    const other = await createWorkspace(owner, {name: "Other installs"})
    await assign(workspace.workspaceId, [DOCS])
    await assign(other.workspaceId, [CAPTIONS])
    // Field notes reported last: the most recently reported first.
    await recordInstalls(owner.mentraUserId, [NOTES_URL], new Date(Date.now() - 60_000))
    await recordInstalls(owner.mentraUserId, [ACME_URL])
    const {token, credential} = await createWorkspaceCredential(owner, workspace.workspaceId, {name: "IT"})
    const {cookieValue} = await createPortalSession("portal", {
      mentraUserId: owner.mentraUserId,
      tenantId: "mentra",
      sourceId: "mentra",
      subject: "supa-mcp-key-own-installs",
      email: owner.email,
      emailVerified: true,
      authTime: new Date(),
    })
    const portal = await app.request(`http://localhost/api/portal/workspaces/${workspace.workspaceId}/tools`, {
      headers: {cookie: `${PORTAL_COOKIE}=${cookieValue}`},
    })
    expect(portal.status).toBe(200)
    const body = (await portal.json()) as WorkspaceToolsResponse
    expect(Object.keys(body)).toEqual(["items"])
    expect(body.items.map((tool) => [tool.name, tool.miniappIconUrl])).toEqual([
      ["com_acme_fieldnotes__get_field_notes", `${ACME_URL}icon.png`],
      ["notes__get_notes", `${NOTES_URL}icon.png`],
      ["notes__create_note", `${NOTES_URL}icon.png`],
      ["documentation__export_reports", `${DOCS_URL}icon.png`],
      ["documentation__get_report", `${DOCS_URL}icon.png`],
      ["documentation__delete_report", `${DOCS_URL}icon.png`],
    ])

    // A Read key: the read ones of the same list.
    const listed = (await (await rest("/api/tools", token)).json()) as {tools: Array<{name: string}>}
    expect(listed.tools.map((tool) => tool.name)).toEqual(body.items.filter((tool) => tool.access === "read").map((tool) => tool.name))

    const claims: jose.JWTPayload[] = []
    const post = spyOn(fetcher, "postToMiniappBackend").mockImplementation(async (_url, options) => {
      claims.push(jose.decodeJwt(options.bearer))
      return {kind: "answered", status: 200, body: JSON.stringify({result: {ok: true}}), retryAfter: null}
    })
    expect((await rest("/api/tools/notes/get_notes", token, {})).status).toBe(200)
    expect((await rest("/api/tools/com_acme_fieldnotes/get_field_notes", token, {})).status).toBe(200)
    expect((await rest("/api/tools/documentation/get_report", token, {id: "r1"})).status).toBe(200)
    expect((await rest("/api/tools/captions/get_captions", token, {})).status).toBe(404)

    // Signed in, every workspace of theirs is in play: Captions comes through the other one, naming it.
    const clientId = await registerClient()
    const {tokens} = await connect(clientId, owner.mentraUserId, false)
    const viaClient = await rpc(tokens.access_token, "tools/list")
    expect(viaClient.body.result.tools.map((tool: {name: string}) => tool.name)).toEqual([
      "com_acme_fieldnotes__get_field_notes",
      "notes__get_notes",
      "documentation__export_reports",
      "documentation__get_report",
      "captions__get_captions",
    ])
    await rpc(tokens.access_token, "tools/call", {name: "notes__get_notes", arguments: {}})
    await rpc(tokens.access_token, "tools/call", {name: "captions__get_captions", arguments: {}})
    post.mockRestore()

    const named = claims.map((claim) => [claim.aud, claim.client_id, claim.workspaceId ?? null, claim.workspaceRole ?? null])
    expect(named).toEqual([
      [NOTES, `key:${credential.credentialId}`, null, null],
      [ACME, `key:${credential.credentialId}`, null, null],
      [DOCS, `key:${credential.credentialId}`, workspace.workspaceId, "owner"],
      [NOTES, `mcp:${clientId}`, null, null],
      [CAPTIONS, `mcp:${clientId}`, other.workspaceId, "owner"],
    ])
  })

  test("a key whose creator left its workspace lists and calls nothing, own miniapps included", async () => {
    const owner = await member("left")
    const workspace = await createWorkspace(owner, {name: "Left"})
    await recordInstalls(owner.mentraUserId, [NOTES_URL])
    const {token} = await createWorkspaceCredential(owner, workspace.workspaceId, {name: "IT"})
    expect(((await (await rest("/api/tools", token)).json()) as {tools: Array<{name: string}>}).tools.map((tool) => tool.name)).toEqual([
      "notes__get_notes",
    ])
    await WorkspaceMembershipModel.updateOne({workspaceId: workspace.workspaceId, mentraUserId: owner.mentraUserId}, {$set: {status: "ended"}})
    const post = spyOn(fetcher, "postToMiniappBackend")
    expect((await rest("/api/tools", token)).status).toBe(401)
    expect((await rest("/api/tools/notes/get_notes", token, {})).status).toBe(401)
    expect((await rpc(token, "tools/call", {name: "notes__get_notes", arguments: {}})).status).toBe(401)
    expect(post).not.toHaveBeenCalled()
    post.mockRestore()
  })

  test("a member's role hides an admin tool; a workspace that doesn't assign the miniapp lists nothing", async () => {
    const owner = await member("owner2")
    const workspace = await createWorkspace(owner, {name: "Unassigned"})
    const {token} = await createWorkspaceCredential(owner, workspace.workspaceId, {name: "IT"})
    expect(((await (await rest("/api/tools", token)).json()) as {tools: unknown[]}).tools).toEqual([])

    await assign(workspace.workspaceId, [DOCS])
    // Demote the owner's membership to developer: the key narrows at once.
    await WorkspaceMembershipModel.updateOne({workspaceId: workspace.workspaceId, mentraUserId: owner.mentraUserId}, {$set: {role: "developer"}})
    const listed = (await (await rest("/api/tools", token)).json()) as {tools: Array<{name: string}>}
    expect(listed.tools.map((tool) => tool.name)).toEqual(["documentation__get_report"])
  })
})
