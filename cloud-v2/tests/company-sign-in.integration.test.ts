/**
 * @fileoverview Company sign-in with Microsoft on hosted Core, end to end
 * against a fake Microsoft (`support/fake-microsoft.ts`):
 *
 *   - finding the company from a work email (personal, not found, US
 *     Government, a directory that hasn't connected, a connected one; the
 *     cache; Microsoft unreachable is not "not found");
 *   - a company that is connected already, asked to connect again: its
 *     workspace is named to its members only, the work email goes straight to
 *     its Microsoft sign-in, and a withdrawn approval is connected again;
 *   - an admin connecting their directory in the Portal: Microsoft sign-in,
 *     the approval, and the `Connect` role check that ignores the redirect's
 *     `tenant`, and the person's own directory role (`wids`); a non-admin,
 *     even where the directory approved Mentra already, a declined approval
 *     and a replayed answer;
 *     connecting a workspace the admin already owns;
 *   - the phone's exchange of a Microsoft token: refused for a directory that
 *     hasn't connected, a forged issuer, a personal account, another app or
 *     scope; accepted as `(entra:<tid>, oid)` in the company's workspace,
 *     never refreshed, and never longer than the Microsoft token's bound;
 *   - a website's sign-in through Core's sign-in server with Microsoft, good
 *     for an hour, then back to Microsoft; no refresh tokens. A browser whose
 *     company was disconnected, or whom Microsoft keeps, is asked to sign in
 *     instead of sent back there, and every page has a way on;
 *   - calling as the person's own Teams user: Runtime's ACS exchange for any
 *     connected directory, against a fake ACS (`ms.acs`);
 *   - "Require Microsoft sign-in", by key and never by email;
 *   - deleting a connected workspace: its directories are disconnected with
 *     it, so they connect to a new one and its people join that;
 *   - approving Intune app protection on its own, from Settings: only a
 *     directory with Intune can, and failing it never touches the connection;
 *   - removing a company person: their next sign-in, on the web or the phone,
 *     doesn't add them back, and they are told; an invitation accepted, or
 *     Allow back, lets them in again; removing an invited Mentra account is as
 *     before;
 *   - Core authenticates to Microsoft only with its certificate.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/company-sign-in.integration.test.ts`
 */

import {createHash, randomBytes, randomUUID} from "node:crypto"

import {afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test} from "bun:test"
import * as jose from "jose"

import {resetRuntimeAuthCache} from "../packages/shared/src/auth"

import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo, mongoReadinessCheck, withTransaction} from "../packages/core/src/connections/mongo.connection"
import {AccessCredentialModel} from "../packages/core/src/models/access-credential.model"
import {AuthRateLimitModel} from "../packages/core/src/models/auth-rate-limit.model"
import {BrowserSessionModel} from "../packages/core/src/models/browser-session.model"
import {CompanyConnectAttemptModel} from "../packages/core/src/models/company-connect-attempt.model"
import {CompanyAccountDeletionModel} from "../packages/core/src/models/company-account-deletion.model"
import {CompanyConnectionModel} from "../packages/core/src/models/company-connection.model"
import {CompanySignInRemovalModel} from "../packages/core/src/models/company-sign-in-removal.model"
import {LoginTransactionModel} from "../packages/core/src/models/login-transaction.model"
import {RefreshTokenModel} from "../packages/core/src/models/refresh-token.model"
import {SigninIdentityModel} from "../packages/core/src/models/signin-identity.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {WorkspaceAuditEventModel} from "../packages/core/src/models/workspace-audit-event.model"
import {WorkspaceAuditCounterModel} from "../packages/core/src/models/workspace-audit-counter.model"
import {WorkspaceInvitationModel} from "../packages/core/src/models/workspace-invitation.model"
import {WorkspaceMembershipModel} from "../packages/core/src/models/workspace-membership.model"
import {WorkspaceModel} from "../packages/core/src/models/workspace.model"
import {COMPANY_APPROVED_PERMISSIONS, COMPANY_INTUNE_APPROVED_PERMISSION} from "../packages/protocol/src/company-sign-in"
import {resetMicrosoftApp} from "../packages/core/src/services/microsoft/app"
import {placeInWorkspace, signInFromDirectory} from "../packages/core/src/services/microsoft/connection.service"
import {resetDiscoveryCache} from "../packages/core/src/services/microsoft/discovery"
import {stopOidcBridge} from "../packages/core/src/services/oidc/bridge"
import {ensureOidcCollections} from "../packages/core/src/services/oidc/mongo-adapter"
import {resetIdpTokenCaches} from "../packages/core/src/services/signin/idp-tokens"
import {resetKeySets} from "../packages/core/src/services/signin/key-sets"
import {startRuntime, type RuntimeHandle} from "../packages/runtime/src"
import {resetAcsTeamsAuthCache, setAcsIdentityClientForTests} from "../packages/runtime/src/services/meetings/acs-teams.service"
import {resetPortalSigninCaches} from "../packages/core/src/services/signin/portal-signin.service"
import {findOrCreateUser} from "../packages/core/src/services/user.service"
import {authorize} from "../packages/core/src/services/workspaces/authorization.service"
import {createOperatorKey, validateCredentialToken} from "../packages/core/src/services/workspaces/credential.service"
import {acceptInvitationById, createInvitation} from "../packages/core/src/services/workspaces/invitation.service"
import {changeRole, countActiveOwners, createWorkspace, leaveWorkspace, listWorkspacesForUser, removeMember} from "../packages/core/src/services/workspaces/workspace.service"
import {installFakeIdp, type FakeIdp} from "./support/fake-idp"
import {INTUNE_SCOPE, installFakeMicrosoft, type FakeMicrosoft, type MsPerson} from "./support/fake-microsoft"
import {resetCoreKeyCaches} from "./support/key-caches"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {Browser, CLI_CALLBACK, routeOriginsToApp} from "./support/oidc-harness"
import {
  ADMIN_ORIGIN,
  applyEnv,
  coreAccessToken,
  HOSTED_ENV,
  OIDC_ISSUER,
  PORTAL_COOKIE,
  PORTAL_ORIGIN,
  portalSignIn,
  SUPABASE_ISSUER,
  SUPABASE_JWKS,
  SUPABASE_PROJECT,
  SUPABASE_SECRET,
} from "./support/signin-harness"

setDefaultTimeout(60_000)

const databaseUrl = localTestMongoUrl("company-sign-in")
const CONNECT_COOKIE = "__Host-mentra_connect"
const CONNECT_DISCOVER = "/api/portal/connect/discover"
const ACME = "4a1c2b3d-0000-4000-8000-00000000a001"
const GLOBEX = "4a1c2b3d-0000-4000-8000-00000000b002"
const CONSUMER = "9188040d-6c67-4c5b-b112-36a304b66dad"
// Entra role template IDs, as `wids` carries them.
const GLOBAL_ADMINISTRATOR = "62e90394-69f5-4237-9190-012177145e10"
const CLOUD_APPLICATION_ADMINISTRATOR = "158c047a-c907-4556-b7ef-446551a6b5f7"
const APPLICATION_ADMINISTRATOR = "9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3"
const USER_ADMINISTRATOR = "fe930be7-5e62-47db-91af-98c3a49a38b1"

let app: ReturnType<typeof createApp>
let ms: FakeMicrosoft
let supabase: FakeIdp
let verified = false
let restoreEnv: () => void = () => {}
let restoreRoute: () => void = () => {}

const MODELS = [
  UserModel, BrowserSessionModel, LoginTransactionModel, AuthRateLimitModel, SigninIdentityModel, RefreshTokenModel,
  WorkspaceModel, WorkspaceMembershipModel, WorkspaceAuditEventModel, WorkspaceAuditCounterModel, WorkspaceInvitationModel,
  CompanyAccountDeletionModel, CompanyConnectionModel, CompanyConnectAttemptModel, CompanySignInRemovalModel, AccessCredentialModel,
]

beforeAll(async () => {
  ms = await installFakeMicrosoft()
  supabase = await installFakeIdp({issuer: SUPABASE_ISSUER, jwksUrl: SUPABASE_JWKS, hs256Secret: SUPABASE_SECRET, projectUrl: SUPABASE_PROJECT})
  restoreEnv = applyEnv({
    ...HOSTED_ENV,
    REFRESH_TOKEN_PEPPER: "company-sign-in-pepper",
    CLOUD_CORE_MICROSOFT_APP_CLIENT_ID: ms.clientId,
    CLOUD_CORE_MICROSOFT_APP_CERTIFICATE: ms.certificatePem,
    CLOUD_CORE_MICROSOFT_APP_PRIVATE_KEY: ms.privateKeyPem,
    // Runtime on hosted Mentra: Core's runtime tokens, Mentra's ACS resource, and Teams users of every connected directory.
    CLOUD_RUNTIME_AUTH_ISSUERS: JSON.stringify([
      {issuer: "cloud-core", publicKeyEnv: "MENTRA_JWT_PUBLIC_KEY", userIdClaim: "sub", tenantIdClaim: "tenant_id", algorithms: ["EdDSA"]},
    ]),
    CLOUD_RUNTIME_AUTH_AUDIENCE: "cloud-runtime",
    ACS_CONNECTION_STRING: "endpoint=https://mentra-test.communication.azure.com/;accesskey=not-used-by-the-fake",
    ENTRA_TENANT_ID: "organizations",
    ENTRA_CLIENT_ID: ms.clientId,
    // The Intune approval is offered on dev (`intuneApprovalOffered`).
    CLOUD_CORE_ENVIRONMENT: "dev",
  })
  resetRuntimeAuthCache()
  setAcsIdentityClientForTests(ms.acs)
  resetCoreKeyCaches()
  resetMicrosoftApp()
  await connectMongo(databaseUrl)
  assertConnectedTo(databaseUrl, UserModel.db.name)
  verified = true
  for (const model of MODELS) {
    await model.createCollection().catch(() => {})
    await model.syncIndexes()
  }
  await ensureOidcCollections()
  app = createApp({readinessChecks: [mongoReadinessCheck]})
  restoreRoute = routeOriginsToApp(app, [OIDC_ISSUER, PORTAL_ORIGIN])
})

afterAll(async () => {
  restoreRoute()
  await stopOidcBridge()
  if (verified) {
    assertConnectedTo(databaseUrl, UserModel.db.name)
    await UserModel.db.dropDatabase()
  }
  await disconnectMongo()
  supabase?.restore()
  ms?.restore()
  resetAcsTeamsAuthCache()
  restoreEnv()
  resetRuntimeAuthCache()
  resetCoreKeyCaches()
  resetMicrosoftApp()
})

beforeEach(async () => {
  assertConnectedTo(databaseUrl, UserModel.db.name)
  await Promise.all(MODELS.map(model => model.deleteMany({})))
  resetDiscoveryCache()
  resetKeySets()
  resetIdpTokenCaches()
  resetPortalSigninCaches()
  ms.domains.clear()
  ms.domains.set("acme.test", ACME)
  ms.domains.set("globex.test", GLOBEX)
  ms.domains.set("gmail.example", "9cd80435-793b-4f48-844b-6b3f37d1c1f3")
  ms.domains.set("army.test", "gov")
  ms.domains.set("flaky.test", "error")
  ms.approved.clear()
  ms.approvalLagging.clear()
  ms.userConsented.clear()
  ms.withoutAcs.clear()
  ms.intune.clear()
  ms.intuneApproved.clear()
  ms.keepsIntune.clear()
  ms.lookups.length = 0
  ms.tokenRequests.length = 0
  ms.teamsUnlicensed.clear()
  ms.acsExchanges.length = 0
  setAcsIdentityClientForTests(ms.acs)
})

// --- helpers -----------------------------------------------------------------------------

async function discover(email: string, path = "/api/client/auth/discover") {
  const response = await app.request(`${PORTAL_ORIGIN}${path}`, {
    method: "POST",
    headers: {"content-type": "application/json", "x-forwarded-for": `10.0.0.${Math.floor(Math.random() * 250)}`},
    body: JSON.stringify({email}),
  })
  return {status: response.status, body: (await response.json()) as Record<string, unknown>}
}

async function exchange(subjectToken: string) {
  const response = await app.request(`${PORTAL_ORIGIN}/api/client/auth/exchange`, {
    method: "POST",
    headers: {"content-type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: subjectToken,
    }),
  })
  return {status: response.status, body: (await response.json()) as Record<string, string>}
}

/** An admin connects their directory in the Portal, from the connect page's first step to Microsoft's answer. */
async function connect(
  admin: MsPerson,
  opts: {
    approve?: boolean
    choice?: {workspaceId: string} | {newWorkspaceName: string}
    browser?: Browser
    /** What starts it: the connect page's own link unless given. */
    startUrl?: string
    tamperState?: boolean
    /** Microsoft's answer to the silent Intune check, when the connect asks for one: its own, or this error. */
    checkError?: string
  } = {},
) {
  const browser = opts.browser ?? new Browser(app)
  const start = await browser.request(opts.startUrl ?? `${PORTAL_ORIGIN}/api/portal/connect/start?email=${encodeURIComponent(admin.email ?? "")}`)
  expect(start.status).toBe(302)
  const signInAt = new URL(start.headers.get("location")!)
  expect(`${signInAt.origin}${signInAt.pathname}`).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize")
  const signedIn = await browser.request(ms.signIn(signInAt, admin))
  expect(signedIn.status).toBe(302)
  const afterSignIn = new URL(signedIn.headers.get("location")!)
  if (afterSignIn.searchParams.get("error")) return {browser, error: afterSignIn.searchParams.get("error"), view: null, done: null}
  const attempt = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/attempt`)
  const view = (await attempt.json()) as Record<string, any>
  const approve = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
    method: "POST",
    headers: {"content-type": "application/json", origin: PORTAL_ORIGIN},
    body: JSON.stringify(opts.choice ?? {newWorkspaceName: "Acme"}),
  })
  if (approve.status !== 200) return {browser, error: ((await approve.json()) as {error: string}).error, view, done: null}
  const {approvalUrl} = (await approve.json()) as {approvalUrl: string}
  let back = ms.adminConsent(approvalUrl, {approve: opts.approve !== false})
  if (opts.tamperState) back.searchParams.set("state", "forged")
  // The redirect's `tenant` can be forged: Core must not read it.
  back.searchParams.set("tenant", GLOBEX)
  const approved = await browser.request(back)
  expect(approved.status).toBe(302)
  let done = new URL(approved.headers.get("location")!)
  // A directory that had approved Intune: Microsoft is asked, without a page, whether it still does.
  const checkUrl = done.pathname.endsWith("/authorize") ? done : null
  if (checkUrl) {
    const checked = await browser.request(ms.silentSignIn(checkUrl, {error: opts.checkError}))
    expect(checked.status).toBe(302)
    done = new URL(checked.headers.get("location")!)
  }
  return {browser, view, approvalUrl: new URL(approvalUrl), checkUrl, done, error: done.searchParams.get("error")}
}

/** The connect page's "Check again", from `browser`. */
function checkAgain(browser: Browser) {
  return browser.request(`${PORTAL_ORIGIN}/api/portal/connect/check`, {method: "POST", headers: {origin: PORTAL_ORIGIN}})
}

/** An Owner with a Mentra account, without whom the workspace's last directory can't be disconnected. */
async function addMentraOwner(workspaceId: string, tenantUserId = "supa-backup") {
  const user = await findOrCreateUser({tenantId: "mentra", tenantUserId})
  await placeInWorkspace({workspaceId, mentraUserId: user.mentraUserId, email: `${tenantUserId}@example.com`, role: "owner"})
  return {kind: "user" as const, mentraUserId: user.mentraUserId, email: `${tenantUserId}@example.com`, emailVerified: true, isOrganizationAdmin: false}
}

const acmeAdmin = (): MsPerson => ({tid: ACME, oid: randomUUID(), name: "Ada Admin", email: "ada@acme.test", roles: [GLOBAL_ADMINISTRATOR]})

// --- discovery ---------------------------------------------------------------------------

describe("finding the company from a work email", () => {
  test("personal providers, Microsoft's personal directories, US Government, not found and unreachable", async () => {
    expect((await discover("someone@gmail.com")).body).toEqual({result: "personal", domain: "gmail.com"})
    expect(ms.lookups).toEqual([]) // the list answers without asking Microsoft
    expect((await discover("someone@gmail.example")).body).toEqual({result: "personal", domain: "gmail.example"})
    expect((await discover("someone@army.test")).body).toEqual({result: "unsupported_cloud", domain: "army.test"})
    expect((await discover("someone@nowhere.test")).body).toEqual({result: "not_found", domain: "nowhere.test"})
    expect((await discover("not an email")).status).toBe(400)
    const flaky = await discover("someone@flaky.test")
    expect(flaky.status).toBe(503)
    expect(flaky.body).toEqual({result: "unavailable", domain: "flaky.test"})
    // Unreachable is never cached; "not found" is.
    await discover("someone@flaky.test")
    await discover("someone@nowhere.test")
    expect(ms.lookups.filter(d => d === "flaky.test")).toHaveLength(2)
    expect(ms.lookups.filter(d => d === "nowhere.test")).toHaveLength(1)
  })

  test("a directory that hasn't connected gets the connect link; once connected, the company's name", async () => {
    const before = await discover("bob@acme.test")
    expect(before.body).toEqual({
      result: "not_connected",
      domain: "acme.test",
      // To send to the IT team: it doesn't say who sent it.
      connectUrl: `${PORTAL_ORIGIN}/connect`,
      connectStartUrl: `${PORTAL_ORIGIN}/api/portal/connect/start?email=bob%40acme.test`,
    })
    const {done} = await connect(acmeAdmin())
    expect(done!.searchParams.get("connected")).toMatch(/^ws_/)
    // The directory was cached; whether it is connected is read from the database.
    const after = await discover("bob@acme.test")
    expect(after.body).toEqual({result: "connected", domain: "acme.test", organizationName: "Acme", signIn: "microsoft"})
    expect(ms.lookups.filter(d => d === "acme.test")).toHaveLength(1)
    // The connect page, where anyone can type any email, isn't told which workspace it is.
    expect((await discover("bob@acme.test", CONNECT_DISCOVER)).body).toEqual({result: "connected", domain: "acme.test", workspace: null, portalAccount: null})
  })
})

// --- connecting ----------------------------------------------------------------------------

describe("connecting a company that is connected already", () => {
  const ask = async (browser: Browser, email: string) => {
    const response = await browser.request(`${PORTAL_ORIGIN}${CONNECT_DISCOVER}`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({email}),
    })
    return (await response.json()) as Record<string, unknown>
  }
  /** Signs `browser` in to the Portal at `login`, with Microsoft as `person`; the page it lands on. */
  async function signInWithMicrosoft(browser: Browser, login: string, person: MsPerson): Promise<{microsoft: URL; landed: string}> {
    const started = await browser.request(`${PORTAL_ORIGIN}${login}`)
    const step = await browser.follow(started.headers.get("location")!, location => location.host === "login.microsoftonline.com")
    if (!("stoppedAt" in step)) throw new Error("no Microsoft sign-in")
    const back = await browser.request(ms.signIn(step.stoppedAt, person))
    const atPortal = (location: URL) => location.pathname === "/api/portal/auth/callback"
    let toPortal = await browser.follow(new URL(back.headers.get("location")!, OIDC_ISSUER).href, atPortal)
    if ("page" in toPortal) {
      // Another account's session: the sign-in server ends it first, with a form the page submits by itself.
      const form = await toPortal.page.text()
      expect(form).toContain("document.forms[0].submit()")
      const ended = await browser.request(/action="([^"]+)"/.exec(form)![1]!, {
        method: "POST",
        headers: {"content-type": "application/x-www-form-urlencoded", origin: OIDC_ISSUER},
        body: new URLSearchParams([...form.matchAll(/name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name!, value!])),
      })
      toPortal = await browser.follow(new URL(ended.headers.get("location")!, OIDC_ISSUER).href, atPortal)
    }
    if (!("stoppedAt" in toPortal)) throw new Error("no redirect to the portal")
    const landed = await browser.request(toPortal.stoppedAt)
    return {microsoft: step.stoppedAt, landed: landed.headers.get("location")!}
  }
  const portalUser = async (browser: Browser) =>
    ((await (await browser.request(`${PORTAL_ORIGIN}/api/portal/me`)).json()) as {user: {mentraUserId: string; email: string}}).user

  test("signed in to another Mentra account, the work email goes straight to its Microsoft sign-in and into the workspace", async () => {
    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    const browser = new Browser(app)
    const casey = await portalSignIn(app, supabase, {portal: "portal", browser, person: {sub: randomUUID(), email: "casey@example.test"}})
    browser.cookies(PORTAL_ORIGIN).set(PORTAL_COOKIE, {value: casey.sessionCookie!, path: "/", secure: true})
    // Not a member: the page can say who is signed in, and not which workspace the company has.
    expect(await ask(browser, "bob@acme.test")).toEqual({
      result: "connected",
      domain: "acme.test",
      workspace: null,
      portalAccount: {email: "casey@example.test"},
    })

    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const {microsoft, landed} = await signInWithMicrosoft(browser, "/api/portal/auth/login?login_hint=bob%40acme.test&return_to=%2Fconnect%3Fopen%3Dbob%2540acme.test", bob)
    expect(microsoft.searchParams.get("login_hint")).toBe("bob@acme.test")
    expect(microsoft.searchParams.get("domain_hint")).toBe("acme.test")
    // The account is known: Microsoft isn't asked for its account picker.
    expect(microsoft.searchParams.get("prompt")).toBeNull()
    expect(landed).toBe("/connect?open=bob%40acme.test")
    // The Portal is theirs now, and the page can open the company's workspace.
    expect((await portalUser(browser)).email).toBe("bob@acme.test")
    expect(await ask(browser, "bob@acme.test")).toMatchObject({workspace: {workspaceId, name: "Acme"}, portalAccount: {email: "bob@acme.test"}})
  })

  test("Use another account on that sign-in gets the sign-in page, not the named account's Microsoft again", async () => {
    await connect(acmeAdmin())
    const browser = new Browser(app)
    const started = await browser.request(`${PORTAL_ORIGIN}/api/portal/auth/login?login_hint=bob%40acme.test`)
    const step = await browser.follow(started.headers.get("location")!, location => location.pathname.startsWith("/interaction/"))
    if (!("stoppedAt" in step)) throw new Error("no interaction")
    const next = async (query: string) => new URL((await browser.request(`${step.stoppedAt.href}${query}`)).headers.get("location")!, OIDC_ISSUER)
    expect((await next("")).host).toBe("login.microsoftonline.com")
    expect((await next("?account=choose")).pathname).toBe("/login")
  })

  test("an email of no connected company, or none, gets the sign-in page as before", async () => {
    for (const hint of ["bob@acme.test", "someone@gmail.com", "nonsense"]) {
      const browser = new Browser(app)
      const started = await browser.request(`${PORTAL_ORIGIN}/api/portal/auth/login?login_hint=${encodeURIComponent(hint)}`)
      const step = await browser.follow(started.headers.get("location")!, location => location.pathname === "/login" || location.host === "login.microsoftonline.com")
      expect("stoppedAt" in step && step.stoppedAt.pathname).toBe("/login")
    }
  })

  test("after Microsoft's sign-in, the page is told whether the Portal's account is in the workspace", async () => {
    await connect(acmeAdmin())
    // Another admin of the directory, who owns nothing in Mentra.
    const second = acmeAdmin()
    const {browser, view} = await connect(second, {browser: new Browser(app)})
    expect(view).toMatchObject({connected: {name: "Acme", yours: false, member: false}, portalAccount: null})
    await signInWithMicrosoft(browser, "/api/portal/auth/login?login_hint=ada%40acme.test", second)
    const again = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/attempt`)
    expect(await again.json()).toMatchObject({connected: {yours: false, member: true}, portalAccount: {email: "ada@acme.test"}})
  })

  test("a company that withdrew its approval connects again from here, by an Owner who has no other account", async () => {
    const admin = acmeAdmin()
    const {done} = await connect(admin)
    const workspaceId = done!.searchParams.get("connected")!
    ms.approved.delete(ACME)
    expect((await discover("ada@acme.test", CONNECT_DISCOVER)).body).toEqual({result: "not_approved", domain: "acme.test"})
    // Signing in isn't connecting: the app and the sign-in page are answered as before.
    expect((await discover("ada@acme.test")).body.result).toBe("connected")
    const again = await connect(admin, {choice: {workspaceId}})
    expect(again.view!.connected).toMatchObject({workspaceId, yours: true})
    expect(again.done!.searchParams.get("connected")).toBe(workspaceId)
    expect((await discover("ada@acme.test", CONNECT_DISCOVER)).body.result).toBe("connected")
  })
})

describe("an admin connects their directory", () => {
  test("a new workspace, with the admin as Owner, checked by the Connect role in Core's app token", async () => {
    const admin = acmeAdmin()
    const {view, approvalUrl, done, error} = await connect(admin)
    expect(error).toBeNull()
    expect(view).toMatchObject({step: "signed_in", admin: {name: "Ada Admin", email: "ada@acme.test"}, domain: "acme.test", connected: null, workspaces: []})
    expect(`${approvalUrl!.origin}${approvalUrl!.pathname}`).toBe(`https://login.microsoftonline.com/${ACME}/adminconsent`)
    expect(approvalUrl!.searchParams.get("redirect_uri")).toBe(`${PORTAL_ORIGIN}/api/portal/connect/approved`)
    const workspaceId = done!.searchParams.get("connected")!

    const connection = await CompanyConnectionModel.findOne({tid: ACME}).lean()
    expect(connection).toMatchObject({workspaceId, status: "connected", domain: "acme.test"})
    // The forged `tenant` in the redirect connected nothing.
    expect(await CompanyConnectionModel.findOne({tid: GLOBEX}).lean()).toBeNull()

    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: admin.oid}).lean()
    expect(user).toBeTruthy()
    const membership = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: user!.mentraUserId, status: "active"}).lean()
    expect(membership?.role).toBe("owner")
    expect(await WorkspaceAuditEventModel.findOne({workspaceId, action: "company_sign_in.connected"}).lean()).toBeTruthy()
    expect(await SigninIdentityModel.findOne({mentraUserId: user!.mentraUserId}).lean()).toMatchObject({
      tenantId: `entra:${ACME}`,
      sourceId: "microsoft",
      subject: admin.oid,
      email: "ada@acme.test",
      emailVerified: true,
    })
    // Core only ever authenticated with its certificate: code exchange at `organizations`, app token in Acme's directory.
    expect(ms.tokenRequests).toEqual([
      {tenant: "organizations", grantType: "authorization_code", assertionValid: true},
      {tenant: ACME, grantType: "client_credentials", assertionValid: true},
    ])
    // The attempt is gone, and its cookie with it.
    expect(await CompanyConnectAttemptModel.countDocuments({})).toBe(0)
  })

  test("someone who isn't an admin is refused at sign-in, before Microsoft's approval page", async () => {
    ms.userConsented.add(ACME)
    const browser = new Browser(app)
    const {error, view} = await connect({tid: ACME, oid: randomUUID(), email: "eve@acme.test"}, {browser})
    expect(error).toBe("not_admin")
    expect(view).toBeNull()
    // Nothing was asked of Microsoft but the sign-in, no account was made, and the attempt goes no further.
    expect(ms.tokenRequests).toEqual([{tenant: "organizations", grantType: "authorization_code", assertionValid: true}])
    expect(await UserModel.countDocuments({tenantId: `entra:${ACME}`})).toBe(0)
    const approve = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
      method: "POST",
      headers: {"content-type": "application/json", origin: PORTAL_ORIGIN},
      body: JSON.stringify({newWorkspaceName: "Acme"}),
    })
    expect(approve.status).toBe(404)
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
    // A directory role that can't approve apps (User Administrator) is no admin here either.
    expect((await connect({tid: ACME, oid: randomUUID(), email: "uma@acme.test", roles: [USER_ADMINISTRATOR]})).error).toBe("not_admin")
  })

  test("with Mentra approved in the directory already, a non-admin still can't connect it; an admin can", async () => {
    // Approved earlier, outside the connect page or by a connect since disconnected: the app token has the Connect role.
    ms.approved.add(ACME)
    const eve = await connect({tid: ACME, oid: randomUUID(), email: "eve@acme.test"})
    expect(eve.error).toBe("not_admin")
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)

    // Even an attempt that got past sign-in without the role (forged here) is refused at approve and at the answer.
    const browser = new Browser(app)
    const start = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/start?email=ada%40acme.test`)
    await browser.request(ms.signIn(new URL(start.headers.get("location")!), acmeAdmin()))
    const approve = () =>
      browser.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
        method: "POST",
        headers: {"content-type": "application/json", origin: PORTAL_ORIGIN},
        body: JSON.stringify({newWorkspaceName: "Acme"}),
      })
    const first = await approve()
    expect(first.status).toBe(200)
    const url = new URL(((await first.json()) as {approvalUrl: string}).approvalUrl)
    await CompanyConnectAttemptModel.updateMany({}, {$set: {consentAdmin: false}})
    const refused = await approve()
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({error: "not_admin"})
    const back = new URL(url.searchParams.get("redirect_uri")!)
    back.searchParams.set("state", url.searchParams.get("state")!)
    back.searchParams.set("admin_consent", "True")
    const answered = await browser.request(back)
    expect(new URL(answered.headers.get("location")!).searchParams.get("error")).toBe("not_admin")
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)

    // A Cloud Application Administrator connects it.
    const ada = await connect({...acmeAdmin(), roles: [CLOUD_APPLICATION_ADMINISTRATOR]})
    expect(ada.error).toBeNull()
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({status: "connected", workspaceId: ada.done!.searchParams.get("connected")})
  })

  test("an admin who declines Microsoft's approval connects nothing", async () => {
    ms.userConsented.add(ACME)
    const {done, error} = await connect(acmeAdmin(), {approve: false})
    expect(done!.pathname).toBe("/connect")
    expect(error).toBe("approval_declined")
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
  })

  test("an approval answer without the Connect role is pending, never \"not an admin\", and connects nothing", async () => {
    const browser = new Browser(app)
    // An admin by role, but the directory never approved Mentra.
    const admin = {tid: ACME, oid: randomUUID(), email: "eve@acme.test", roles: [APPLICATION_ADMINISTRATOR]}
    const start = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/start?email=eve%40acme.test`)
    await browser.request(ms.signIn(new URL(start.headers.get("location")!), admin))
    const approve = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
      method: "POST",
      headers: {"content-type": "application/json", origin: PORTAL_ORIGIN},
      body: JSON.stringify({newWorkspaceName: "Acme"}),
    })
    const {approvalUrl} = (await approve.json()) as {approvalUrl: string}
    const url = new URL(approvalUrl)
    // A forged "success" that Microsoft never gave: no admin approved anything.
    const back = new URL(url.searchParams.get("redirect_uri")!)
    back.searchParams.set("state", url.searchParams.get("state")!)
    back.searchParams.set("admin_consent", "True")
    back.searchParams.set("tenant", ACME)
    const answered = await browser.request(back)
    expect(new URL(answered.headers.get("location")!).searchParams.get("error")).toBe("approval_pending")
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
    // The answer is read once.
    const replay = await browser.request(back)
    expect(new URL(replay.headers.get("location")!).searchParams.get("error")).toBe("expired")
    // Checking again asks Microsoft again: still no role, still nothing connected.
    const check = await checkAgain(browser)
    expect(check.status).toBe(409)
    expect(await check.json()).toEqual({error: "approval_pending"})
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
  })

  test("an approval Microsoft's tokens don't show yet: pending, then Check again connects once they do", async () => {
    ms.approvalLagging.add(ACME)
    const {browser, done, error} = await connect(acmeAdmin())
    expect(error).toBe("approval_pending")
    expect(done!.pathname).toBe("/connect")
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
    // Each check is a new app token: nothing is cached between them.
    const tokensBefore = ms.tokenRequests.filter(request => request.grantType === "client_credentials").length
    expect((await checkAgain(browser)).status).toBe(409)
    expect(ms.tokenRequests.filter(request => request.grantType === "client_credentials").length).toBe(tokensBefore + 1)

    // Only the same browser, from the Portal's own origin.
    expect((await checkAgain(new Browser(app))).status).toBe(404)
    const crossOrigin = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/check`, {method: "POST", headers: {origin: "https://evil.test"}})
    expect(crossOrigin.status).toBe(403)

    // Microsoft catches up.
    ms.approvalLagging.delete(ACME)
    const check = await checkAgain(browser)
    expect(check.status).toBe(200)
    const body = (await check.json()) as {workspaceId: string}
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({status: "connected", workspaceId: body.workspaceId})
    // The attempt is spent.
    expect(await CompanyConnectAttemptModel.countDocuments({})).toBe(0)
    expect((await checkAgain(browser)).status).toBe(404)
  })

  test("Check again needs Microsoft's success answer first", async () => {
    // Declined: nothing to check again; the page offers to start again.
    ms.userConsented.add(ACME)
    const declined = await connect(acmeAdmin(), {approve: false})
    expect(declined.error).toBe("approval_declined")
    expect((await checkAgain(declined.browser)).status).toBe(404)
    // Signed in but never sent to Microsoft's approval page.
    const browser = new Browser(app)
    const start = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/start?email=ada%40acme.test`)
    await browser.request(ms.signIn(new URL(start.headers.get("location")!), acmeAdmin()))
    ms.approved.add(ACME)
    expect((await checkAgain(browser)).status).toBe(404)
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
  })

  test("Microsoft's \"an admin must approve\" error is not_admin, a missing service is its own reason, and its other errors are declined", async () => {
    for (const [description, expected] of [
      ["AADSTS90094: Admin consent is required for the permissions requested by this application.", "not_admin"],
      // The service is named by its ID, or, in Microsoft's older message, not at all.
      ["AADSTS650052: The app is trying to access a service '1fd5118e-2576-4263-8130-9503064c837a'(Azure Communication Services) that your organization 'x' lacks a service principal for.", "calling_service_missing"],
      ["AADSTS650052: The app needs access to a service that your organization has not subscribed to or enabled.", "calling_service_missing"],
      ["AADSTS65005: Mentra is requesting access to a resource Azure Communication Services that isn't available in your organization Acme.", "calling_service_missing"],
      // Another service, a request that doesn't match the registration, and anything unclear: not this service's commands.
      ["AADSTS650052: The app is trying to access a service '384eabaa-1140-4c74-88da-a19c687b152e'(Mentra) that your organization 'x' lacks a service principal for.", "approval_declined"],
      ["AADSTS65005: The app requested consent to access resource Azure Communication Services. This request failed because it doesn't match how the app was preconfigured during app registration. Contact the app vendor.", "approval_declined"],
      ["AADSTS65005: Mentra is requesting access to a resource Contoso API that isn't available in your organization Acme.", "approval_declined"],
      ["AADSTS65005: Invalid resource.", "approval_declined"],
      ["AADSTS500014: The service principal for resource '1fd5118e-2576-4263-8130-9503064c837a' is disabled.", "approval_declined"],
      ["AADSTS65004: User declined to consent to access the app.", "approval_declined"],
      ["AADSTS90090: The sign-in process encountered an intermittent problem.", "approval_declined"],
    ] as const) {
      const browser = new Browser(app)
      const start = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/start?email=ada%40acme.test`)
      await browser.request(ms.signIn(new URL(start.headers.get("location")!), acmeAdmin()))
      const approve = await browser.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
        method: "POST",
        headers: {"content-type": "application/json", origin: PORTAL_ORIGIN},
        body: JSON.stringify({newWorkspaceName: "Acme"}),
      })
      const url = new URL(((await approve.json()) as {approvalUrl: string}).approvalUrl)
      const back = new URL(url.searchParams.get("redirect_uri")!)
      back.searchParams.set("state", url.searchParams.get("state")!)
      back.searchParams.set("error", "invalid_request")
      back.searchParams.set("error_description", description)
      const answered = new URL((await browser.request(back)).headers.get("location")!)
      expect(answered.searchParams.get("error")).toBe(expected)
      expect(answered.searchParams.get("code")).toBe(description.slice(0, description.indexOf(":")))
    }
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
  })

  test("a directory without Azure Communication Services: Microsoft refuses, the admin is told which service, and the same attempt connects once it's there", async () => {
    ms.withoutAcs.add(ACME)
    const first = await connect(acmeAdmin())
    expect(first.error).toBe("calling_service_missing")
    expect(first.done!.searchParams.get("code")).toBe("AADSTS650052")
    expect(await CompanyConnectionModel.countDocuments({})).toBe(0)
    // The page resumes the attempt, with the directory its commands are for: no second sign-in.
    const attempt = await first.browser.request(`${PORTAL_ORIGIN}/api/portal/connect/attempt`)
    expect(await attempt.json()).toMatchObject({step: "signed_in", directoryId: ACME})

    ms.withoutAcs.delete(ACME)
    const approve = await first.browser.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
      method: "POST",
      headers: {"content-type": "application/json", origin: PORTAL_ORIGIN},
      body: JSON.stringify({newWorkspaceName: "Acme"}),
    })
    const {approvalUrl} = (await approve.json()) as {approvalUrl: string}
    const back = await first.browser.request(ms.adminConsent(approvalUrl, {approve: true}))
    expect(new URL(back.headers.get("location")!).searchParams.get("connected")).toBeTruthy()
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({status: "connected"})
  })

  test("a reconnect Microsoft refuses for a missing service leaves the connection as it was", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const before = await CompanyConnectionModel.findOne({tid: ACME}).lean()
    ms.withoutAcs.add(ACME)
    const again = await connect(ada, {choice: {workspaceId: done!.searchParams.get("connected")!}})
    // The earlier approval still stands, so its Connect role does too.
    expect(again.error).toBeNull()
    expect((await CompanyConnectionModel.findOne({tid: ACME}).lean())?.approvedPermissions).toEqual(before?.approvedPermissions)
  })

  test("a forged state, another browser, or a cross-origin approve are refused", async () => {
    const {error} = await connect(acmeAdmin(), {tamperState: true})
    expect(error).toBe("expired")
    // Another browser has no attempt: the page's start, not an error.
    const none = await app.request(`${PORTAL_ORIGIN}/api/portal/connect/attempt`)
    expect(none.status).toBe(204)
    expect(await none.text()).toBe("")
    const crossOrigin = await app.request(`${PORTAL_ORIGIN}/api/portal/connect/approve`, {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://evil.test"},
      body: JSON.stringify({newWorkspaceName: "Acme"}),
    })
    expect(crossOrigin.status).toBe(403)
  })

  test("a personal Microsoft account cannot connect", async () => {
    const {error} = await connect({tid: CONSUMER, oid: randomUUID(), email: "me@outlook.com"})
    expect(error).toBe("personal_account")
  })

  test("a workspace the admin already owns, from a pilot on a Mentra account, keeps that Owner too", async () => {
    // The pilot's Owner signs in to the Portal with their Mentra account.
    const pilot = await portalSignIn(app, supabase, {portal: "portal", person: {sub: "supa-pilot", email: "pilot@acme.test", emailConfirmed: true}})
    const pilotUser = await UserModel.findOne({tenantId: "mentra", tenantUserId: "supa-pilot"}).lean()
    const workspace = await createWorkspace(
      {kind: "user", mentraUserId: pilotUser!.mentraUserId, email: "pilot@acme.test", emailVerified: true, isOrganizationAdmin: false},
      {name: "Acme pilot"},
    )
    const browser = new Browser(app)
    browser.cookies(PORTAL_ORIGIN).set(PORTAL_COOKIE, {value: pilot.sessionCookie!, path: "/", secure: true})
    const admin = acmeAdmin()
    const {view, done, error} = await connect(admin, {
      browser,
      startUrl: `${PORTAL_ORIGIN}/api/portal/connect/start?email=ada%40acme.test&workspaceId=${workspace.workspaceId}`,
      choice: {workspaceId: workspace.workspaceId},
    })
    expect(error).toBeNull()
    expect(view!.workspaces).toEqual([{workspaceId: workspace.workspaceId, name: "Acme pilot"}])
    expect(done!.searchParams.get("connected")).toBe(workspace.workspaceId)
    const owners = await WorkspaceMembershipModel.find({workspaceId: workspace.workspaceId, role: "owner", status: "active"}).lean()
    expect(owners).toHaveLength(2)

    // Nobody can connect a workspace they don't own.
    const other = await connect(
      {tid: GLOBEX, oid: randomUUID(), email: "gil@globex.test", roles: [GLOBAL_ADMINISTRATOR]},
      {choice: {workspaceId: workspace.workspaceId}},
    )
    expect(other.error).toBe("workspace_not_allowed")
  })
})

// --- the phone -----------------------------------------------------------------------------

describe("the phone's exchange of a Microsoft token", () => {
  test("refused until the directory connects; then (entra:<tid>, oid) in the company's workspace, never refreshed", async () => {
    const person: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const before = await exchange(await ms.sessionToken(person))
    expect(before.status).toBe(401)
    expect(before.body).toEqual({error: "unauthorized_client", error_description: "organization_not_connected"})
    expect(await UserModel.countDocuments({tenantId: `entra:${ACME}`})).toBe(0)

    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    const after = await exchange(await ms.sessionToken(person))
    expect(after.status).toBe(200)
    expect(after.body.access_token).toBeTruthy()
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: person.oid}).lean()
    expect(user).toBeTruthy()
    expect((await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: user!.mentraUserId, status: "active"}).lean())?.role).toBe("member")
    expect(await SigninIdentityModel.findOne({mentraUserId: user!.mentraUserId}).lean()).toMatchObject({sourceId: "microsoft", email: "bob@acme.test", name: "Bob"})
    // A second sign-in finds the same account and membership.
    await exchange(await ms.sessionToken(person))
    expect(await UserModel.countDocuments({tenantId: `entra:${ACME}`, tenantUserId: person.oid})).toBe(1)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: user!.mentraUserId})).toBe(1)

    const refresh = await app.request(`${PORTAL_ORIGIN}/api/client/auth/refresh`, {
      method: "POST",
      headers: {"content-type": "application/x-www-form-urlencoded"},
      body: new URLSearchParams({grant_type: "refresh_token", refresh_token: after.body.refresh_token!}),
    })
    expect(refresh.status).toBe(400)
    expect(((await refresh.json()) as {error: string}).error).toBe("invalid_grant")
  })

  test("a session never outlives the Microsoft token, nor the hour after Microsoft issued it", async () => {
    await connect(acmeAdmin())
    const person: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    const now = Math.floor(Date.now() / 1000)
    const coreExp = (token: string) => (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as {exp: number}).exp

    // A fresh token: the usual hour.
    const fresh = await exchange(await ms.sessionToken(person))
    expect(fresh.status).toBe(200)
    expect(Number(fresh.body.expires_in)).toBeGreaterThan(3590)

    // A cached 90-minute token, issued 50 minutes ago: ten minutes left, however late it is exchanged.
    const cached = await ms.sessionToken(person, {iat: now - 50 * 60, exp: now + 40 * 60})
    const late = await exchange(cached)
    expect(late.status).toBe(200)
    expect(Number(late.body.expires_in)).toBeLessThanOrEqual(600)
    expect(Number(late.body.expires_in)).toBeGreaterThan(590)
    expect(coreExp(late.body.access_token!)).toBeLessThanOrEqual(now - 50 * 60 + 3600)
    // The session's record ends with it.
    const row = await RefreshTokenModel.findOne({}, {}, {sort: {_id: -1}}).lean()
    expect(row!.expiresAt.getTime()).toBeLessThanOrEqual((now - 50 * 60 + 3600) * 1000)
    // Exchanging the same token again buys no time.
    const again = await exchange(cached)
    expect(again.status).toBe(200)
    expect(coreExp(again.body.access_token!)).toBe(coreExp(late.body.access_token!))

    // A day-long token (a client that handles Continuous Access Evaluation) still gets an hour from its issue.
    const long = await exchange(await ms.sessionToken(person, {iat: now, exp: now + 86_400}))
    expect(Number(long.body.expires_in)).toBeLessThanOrEqual(3600)
    // A token ending before the Core hour sets the end.
    const short = await exchange(await ms.sessionToken(person, {iat: now - 60, exp: now + 20 * 60}))
    expect(Number(short.body.expires_in)).toBeLessThanOrEqual(20 * 60)

    // Less than five minutes left of either: refused, so the app gets a fresh token.
    for (const claims of [{iat: now - 10 * 60, exp: now + 3 * 60}, {iat: now - 57 * 60, exp: now + 30 * 60}]) {
      const refused = await exchange(await ms.sessionToken(person, claims))
      expect(refused.status).toBe(400)
      expect(refused.body.error).toBe("invalid_grant")
    }
  })

  test("forged issuer, personal account, another app, another scope, a v1 token", async () => {
    await connect(acmeAdmin())
    const person: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    expect((await exchange(await ms.sessionToken(person))).status).toBe(200)
    // A token from Globex's directory claiming to be Acme's: its `iss` names Globex, so it isn't Acme's.
    expect((await exchange(await ms.sessionToken({tid: GLOBEX, oid: randomUUID(), claims: {tid: ACME}}))).status).toBe(400)
    expect((await exchange(await ms.sessionToken({tid: CONSUMER, oid: randomUUID()}))).status).toBe(400)
    expect((await exchange(await ms.sessionToken(person, {azp: randomUUID()}))).status).toBe(400)
    expect((await exchange(await ms.sessionToken(person, {scp: "User.Read"}))).status).toBe(400)
    expect((await exchange(await ms.sessionToken(person, {aud: "00000003-0000-0000-c000-000000000000"}))).status).toBe(400)
    expect((await exchange(await ms.sessionToken(person, {ver: "1.0"}))).status).toBe(400)
  })
})

// --- calling ---------------------------------------------------------------------------

describe("calling as the person's own Teams user", () => {
  // Runtime as hosted Mentra runs it: meetings on, with Mentra's ACS resource, and no deployment manifest of its own.
  let runtime: RuntimeHandle
  let restoreRuntimeEnv: () => void
  beforeAll(async () => {
    restoreRuntimeEnv = applyEnv({RUNTIME_SERVICES: "meetings", MEETING_PROVIDERS: "acs-teams"})
    runtime = await startRuntime({httpPort: 0})
  })
  afterAll(async () => {
    await runtime?.stop()
    restoreRuntimeEnv?.()
  })

  test("hosted Runtime serves the meetings routes, and no deployment manifest", async () => {
    const base = `http://127.0.0.1:${runtime.httpPort}`
    expect((await fetch(`${base}/api/meetings/acs/token`, {method: "POST"})).status).toBe(401)
    expect((await fetch(`${base}/.well-known/mentra-deployment.json`)).status).toBe(404)
  })

  /** The phone's Core session, then its Runtime token, for a company person whose directory has connected. */
  async function runtimeTokenOf(person: MsPerson): Promise<string> {
    const session = await exchange(await ms.sessionToken(person))
    expect(session.status).toBe(200)
    return runtimeTokenFor(session.body.access_token!)
  }

  async function runtimeTokenFor(accessToken: string): Promise<string> {
    const response = await app.request(`${PORTAL_ORIGIN}/api/client/auth/runtime-token`, {
      method: "POST",
      headers: {authorization: `Bearer ${accessToken}`},
    })
    expect(response.status).toBe(200)
    return ((await response.json()) as {access_token: string}).access_token
  }

  async function acsCredential(runtimeToken: string, teamsUserAadToken?: string) {
    const response = await fetch(`http://127.0.0.1:${runtime.httpPort}/api/meetings/acs/token`, {
      method: "POST",
      headers: {authorization: `Bearer ${runtimeToken}`, "content-type": "application/json"},
      body: JSON.stringify(teamsUserAadToken ? {teamsUserAadToken} : {}),
    })
    return {status: response.status, body: (await response.json()) as Record<string, string>}
  }

  test("any connected directory's people get ACS tokens as themselves, for Mentra's app", async () => {
    await connect(acmeAdmin())
    const gil: MsPerson = {tid: GLOBEX, oid: randomUUID(), name: "Gil", email: "gil@globex.test", roles: [GLOBAL_ADMINISTRATOR]}
    await connect(gil, {choice: {newWorkspaceName: "Globex"}})
    for (const person of [{tid: ACME, oid: randomUUID(), email: "bob@acme.test"}, {tid: GLOBEX, oid: randomUUID(), email: "gia@globex.test"}]) {
      const runtimeToken = await runtimeTokenOf(person)
      // Core's runtime token names the person's directory as Microsoft does, `microsoft-entra` like every Entra source.
      expect(jose.decodeJwt(runtimeToken)).toMatchObject({
        tenant_id: `entra:${person.tid}`,
        federated_identity: {
          provider_kind: "microsoft-entra",
          issuer: `https://login.microsoftonline.com/${person.tid}/v2.0`,
          subject: person.oid,
          directory_tenant_id: person.tid,
        },
      })
      const credential = await acsCredential(runtimeToken, await ms.teamsToken(person))
      expect(credential.status).toBe(200)
      expect(credential.body).toMatchObject({identityMode: "teams-user", token: `acs-teams-user:${person.tid}:${person.oid}`})
    }
    // ACS was asked for Mentra's app and each person's own object ID, never anything from the request.
    expect(ms.acsExchanges.map(e => e.clientId)).toEqual([ms.clientId, ms.clientId])
    expect(ms.acsExchanges.every(e => e.issued)).toBe(true)
  })

  test("someone else's Teams token, or one for another app, is refused and never becomes a guest", async () => {
    await connect(acmeAdmin())
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    const eve: MsPerson = {tid: ACME, oid: randomUUID(), email: "eve@acme.test"}
    const runtimeToken = await runtimeTokenOf(bob)
    for (const teamsToken of [await ms.teamsToken(eve), await ms.teamsToken(bob, {appid: randomUUID(), azp: randomUUID()})]) {
      const refused = await acsCredential(runtimeToken, teamsToken)
      expect(refused.status).toBe(403)
      expect(refused.body.identityMode).toBeUndefined()
      expect(JSON.stringify(refused.body)).not.toContain(teamsToken)
    }
    expect(ms.acsExchanges.map(e => e.userObjectId)).toEqual([bob.oid, bob.oid])
  })

  test("a directory that withdrew its approval: Microsoft refuses the exchange", async () => {
    await connect(acmeAdmin())
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    const runtimeToken = await runtimeTokenOf(bob)
    ms.approved.delete(ACME)
    expect((await acsCredential(runtimeToken, await ms.teamsToken(bob))).status).toBe(403)
  })

  test("only Microsoft's missing-license answer gives a guest token, and says why", async () => {
    await connect(acmeAdmin())
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    ms.teamsUnlicensed.add(bob.oid)
    const credential = await acsCredential(await runtimeTokenOf(bob), await ms.teamsToken(bob))
    expect(credential.status).toBe(200)
    expect(credential.body).toMatchObject({identityMode: "guest", guestReason: "teams-license-unavailable"})
  })

  test("a Mentra account has no Teams identity: refused with a Teams token, a guest without one", async () => {
    const supabaseSession = await new jose.SignJWT({role: "authenticated", aud: "authenticated", email: "pat@gmail.com"})
      .setProtectedHeader({alg: "HS256"})
      .setIssuer(SUPABASE_ISSUER)
      .setSubject(randomUUID())
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(new TextEncoder().encode(SUPABASE_SECRET))
    const session = await exchange(supabaseSession)
    expect(session.status).toBe(200)
    const runtimeToken = await runtimeTokenFor(session.body.access_token!)
    // Whatever Microsoft token it brings: there is no directory or object ID to bind it to.
    const refused = await acsCredential(runtimeToken, await ms.teamsToken({tid: ACME, oid: randomUUID()}))
    expect(refused.status).toBe(403)
    expect(refused.body.error).toBe("Teams identity exchange rejected")
    expect(ms.acsExchanges).toEqual([])
    expect((await acsCredential(runtimeToken)).body).toMatchObject({identityMode: "guest"})
  })
})

// --- website sign-in -----------------------------------------------------------------------

describe("a website signs in with Microsoft through Core's sign-in server", () => {
  async function portalMicrosoftSignIn(person: MsPerson) {
    const browser = new Browser(app)
    const login = await browser.request(`${PORTAL_ORIGIN}/api/portal/auth/login`)
    const step = await browser.follow(login.headers.get("location")!, location => location.pathname === "/login")
    if (!("stoppedAt" in step)) throw new Error("no sign-in page")
    const uid = step.stoppedAt.searchParams.get("interaction")!
    const details = (await (await browser.request(`${OIDC_ISSUER}/interaction/${uid}/details`)).json()) as {companySignIn: boolean}
    expect(details.companySignIn).toBe(true)
    // What the person types: their work email, or their sign-in name when they have no mailbox.
    const typed = person.email ?? person.username!
    const toMicrosoft = await browser.request(`${OIDC_ISSUER}/interaction/${uid}/microsoft?email=${encodeURIComponent(typed)}`)
    expect(toMicrosoft.status).toBe(303)
    const authorize = new URL(toMicrosoft.headers.get("location")!)
    expect(authorize.searchParams.get("login_hint")).toBe(typed)
    expect(authorize.searchParams.get("domain_hint")).toBe(typed.split("@")[1]!)
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${OIDC_ISSUER}/interaction/callback/microsoft`)
    const back = await browser.request(ms.signIn(authorize, person))
    if (back.status !== 303) return {browser, page: back, session: null}
    const toPortal = await browser.follow(new URL(back.headers.get("location")!, OIDC_ISSUER).href, location => location.pathname === "/api/portal/auth/callback")
    if (!("stoppedAt" in toPortal)) throw new Error("no redirect to the portal")
    await browser.request(toPortal.stoppedAt)
    return {browser, page: null, session: browser.cookies(PORTAL_ORIGIN).get(PORTAL_COOKIE)?.value ?? null}
  }

  test("refused until the directory connects; then the person is in the Portal as (entra:<tid>, oid)", async () => {
    const person: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const refused = await portalMicrosoftSignIn(person)
    expect(refused.page!.status).toBe(403)
    expect(await refused.page!.text()).toContain("acme.test isn&#39;t connected to Mentra")

    await connect(acmeAdmin())
    const {session} = await portalMicrosoftSignIn(person)
    expect(session).toBeTruthy()
    const me = await app.request(`${PORTAL_ORIGIN}/api/portal/me`, {headers: {cookie: `${PORTAL_COOKIE}=${session}`}})
    expect(me.status).toBe(200)
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: person.oid}).lean()
    expect(((await me.json()) as {user: {mentraUserId: string; email: string}}).user).toMatchObject({mentraUserId: user!.mentraUserId, email: "bob@acme.test"})
  })

  test("a Microsoft sign-in is never an Organization Admin, even with a verified Mentra email; a Mentra account is", async () => {
    // Mentra's own directory: its domain is verified there, so Microsoft sends `xms_edov` true, and it is on the allowlist.
    const restore = applyEnv({CLOUD_CORE_ADMIN_EMAIL_DOMAINS: "mentra.glass, mentraglass.com"})
    try {
      ms.domains.set("mentra.glass", ACME)
      await connect(acmeAdmin())
      const alex: MsPerson = {tid: ACME, oid: randomUUID(), name: "Alex", email: "alex@mentra.glass", roles: [GLOBAL_ADMINISTRATOR]}
      const {session} = await portalMicrosoftSignIn(alex)
      expect(session).toBeTruthy()
      const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: alex.oid}).lean()
      // Core trusts the email as verified, for display and invitations, and still grants nothing for it.
      expect(await SigninIdentityModel.findOne({mentraUserId: user!.mentraUserId}).lean()).toMatchObject({email: "alex@mentra.glass", emailVerified: true})

      // The Portal session: no organization capability, no license reset.
      const me = await app.request(`${PORTAL_ORIGIN}/api/portal/me`, {headers: {cookie: `${PORTAL_COOKIE}=${session}`}})
      expect(me.status).toBe(200)
      expect(((await me.json()) as {organization: unknown}).organization).toEqual({capabilities: [], licenseReset: false})

      // A Core access token for the same company account, at the admin portal's API.
      const bearer = await coreAccessToken({sub: alex.oid, tenantId: `entra:${ACME}`, sourceId: "microsoft", email: "alex@mentra.glass", emailVerified: true})
      const adminMe = await app.request(`${ADMIN_ORIGIN}/api/admin/me`, {headers: {authorization: `Bearer ${bearer}`}})
      expect(adminMe.status).toBe(200)
      const adminBody = (await adminMe.json()) as {user: {isOrganizationAdmin: boolean}; organization: {capabilities: string[]}}
      expect(adminBody.user).toMatchObject({mentraUserId: user!.mentraUserId, email: "alex@mentra.glass", emailVerified: true, isOrganizationAdmin: false})
      expect(adminBody.organization.capabilities).toEqual([])

      // An operator key or invitation recorded as theirs before this rule (when they counted as one) gives nothing now.
      const asAdmin = {kind: "user" as const, mentraUserId: user!.mentraUserId, email: "alex@mentra.glass", emailVerified: true, isOrganizationAdmin: true}
      const {token} = await createOperatorKey(asAdmin, {name: "made by a company account", scopes: ["organization.workspaces.administer"]})
      expect(await validateCredentialToken(token)).toBeNull()
      const owner = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-owner"})
      const {workspaceId} = await createWorkspace(
        {kind: "user", mentraUserId: owner.mentraUserId, email: "owner@example.test", emailVerified: true, isOrganizationAdmin: false},
        {name: "Elsewhere"},
      )
      await expect(createInvitation(asAdmin, workspaceId, {email: "someone@example.test", role: "owner"})).rejects.toMatchObject({code: "forbidden"})

      // A Mentra account (Google or email sign-in) with a verified address on the same domain is an Organization Admin.
      const sam = await portalSignIn(app, supabase, {portal: "portal", person: {sub: "supa-sam", email: "sam@mentra.glass", emailConfirmed: true}})
      const samMe = await app.request(`${PORTAL_ORIGIN}/api/portal/me`, {headers: {cookie: `${PORTAL_COOKIE}=${sam.sessionCookie}`}})
      expect(((await samMe.json()) as {organization: {capabilities: string[]}}).organization.capabilities).toContain("organization.workspaces.administer")
      const samBearer = await coreAccessToken({sub: "supa-sam", email: "sam@mentra.glass", emailVerified: true})
      const samAdmin = (await (await app.request(`${ADMIN_ORIGIN}/api/admin/me`, {headers: {authorization: `Bearer ${samBearer}`}})).json()) as {
        user: {isOrganizationAdmin: boolean}
      }
      expect(samAdmin.user.isOrganizationAdmin).toBe(true)
      const samUser = await UserModel.findOne({tenantId: "mentra", tenantUserId: "supa-sam"}).lean()
      const samKey = await createOperatorKey(
        {kind: "user", mentraUserId: samUser!.mentraUserId, email: "sam@mentra.glass", emailVerified: true, isOrganizationAdmin: true},
        {name: "made by staff", scopes: ["organization.workspaces.administer"]},
      )
      expect(await validateCredentialToken(samKey.token)).not.toBeNull()
    } finally {
      restore()
    }
  })

  /** The Portal's sign-in from `browser`: where it leaves Core's sign-in server for (Microsoft, the sign-in page or the Portal). */
  async function portalLoginGoesTo(browser: Browser): Promise<URL> {
    const login = await browser.request(`${PORTAL_ORIGIN}/api/portal/auth/login`)
    const step = await browser.follow(
      login.headers.get("location")!,
      location => location.origin === "https://login.microsoftonline.com" || location.pathname === "/login" || location.pathname === "/api/portal/auth/callback",
    )
    if (!("stoppedAt" in step)) throw new Error(`the sign-in stopped at a page (${step.page.status})`)
    return step.stoppedAt
  }

  test("good for an hour, as on the phone; then the sign-in goes back to Microsoft; Mentra accounts are unchanged", async () => {
    await connect(acmeAdmin())
    const person: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const {browser, session} = await portalMicrosoftSignIn(person)
    expect(session).toBeTruthy()
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: person.oid}).lean()

    // The Portal session ends an hour after the Microsoft sign-in, not in 30 days.
    const row = await BrowserSessionModel.findOne({mentraUserId: user!.mentraUserId}).lean()
    expect(row!.absoluteExpiresAt.getTime() - row!.authTime.getTime()).toBe(60 * 60_000)

    // Within the hour, the sign-in server's session signs the Portal in again without Microsoft.
    expect((await portalLoginGoesTo(browser)).pathname).toBe("/api/portal/auth/callback")

    // An hour later the sign-in server no longer accepts that sign-in: straight back to Microsoft, for Bob.
    await UserModel.db.collection("oidc_session").updateMany({accountId: user!.mentraUserId}, {$inc: {"payload.loginTs": -3601}})
    const again = await portalLoginGoesTo(browser)
    expect(`${again.origin}${again.pathname}`).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize")
    expect(again.searchParams.get("login_hint")).toBe("bob@acme.test")
    expect(again.searchParams.get("prompt")).toBeNull()
    // Microsoft signs him in again (it would refuse him had Acme disabled him), and he is back in the Portal.
    const back = await browser.request(ms.signIn(again, person))
    expect(back.status).toBe(303)
    const toPortal = await browser.follow(new URL(back.headers.get("location")!, OIDC_ISSUER).href, location => location.pathname === "/api/portal/auth/callback")
    if (!("stoppedAt" in toPortal)) throw new Error("no redirect to the portal")
    const callback = await browser.request(toPortal.stoppedAt)
    expect(callback.status).toBe(302)
    const fresh = browser.cookies(PORTAL_ORIGIN).get(PORTAL_COOKIE)!.value
    expect((await app.request(`${PORTAL_ORIGIN}/api/portal/me`, {headers: {cookie: `${PORTAL_COOKIE}=${fresh}`}})).status).toBe(200)

    // A Mentra account's Portal session is still 30 days.
    await portalSignIn(app, supabase, {portal: "portal", person: {sub: "supa-carol", email: "carol@example.test", emailConfirmed: true}})
    const carol = await UserModel.findOne({tenantId: "mentra", tenantUserId: "supa-carol"}).lean()
    const carolRow = await BrowserSessionModel.findOne({mentraUserId: carol!.mentraUserId}).lean()
    expect(carolRow!.absoluteExpiresAt.getTime() - carolRow!.createdAt.getTime()).toBe(30 * 86_400_000)
  })

  test("someone without a mailbox signs in, and after the hour goes back to Microsoft by their sign-in name", async () => {
    await connect(acmeAdmin())
    const person: MsPerson = {tid: ACME, oid: randomUUID(), name: "Noel", username: "noel@acme.test"}
    const {browser, session} = await portalMicrosoftSignIn(person)
    expect(session).toBeTruthy()
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: person.oid}).lean()
    expect(await SigninIdentityModel.findOne({mentraUserId: user!.mentraUserId}).lean()).toMatchObject({
      email: null,
      emailVerified: false,
      signInName: "noel@acme.test",
    })
    await UserModel.db.collection("oidc_session").updateMany({accountId: user!.mentraUserId}, {$inc: {"payload.loginTs": -3601}})
    const again = await portalLoginGoesTo(browser)
    expect(`${again.origin}${again.pathname}`).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize")
    expect(again.searchParams.get("login_hint")).toBe("noel@acme.test")
  })

  /** The link a page's button `label` leads to. */
  async function button(response: Response, label: string): Promise<string> {
    const html = await response.text()
    const href = new RegExp(`<a class="button [^"]*" href="([^"]+)">${label}</a>`).exec(html)?.[1]
    if (!href) throw new Error(`no "${label}" button in: ${html.slice(html.indexOf("<h1>"))}`)
    return new URL(href.replaceAll("&amp;", "&"), OIDC_ISSUER).href
  }
  const detailsOf = async (browser: Browser, signInPage: URL) =>
    (await (await browser.request(`${OIDC_ISSUER}/interaction/${signInPage.searchParams.get("interaction")}/details`)).json()) as Record<string, unknown>

  /** Ada connects Acme, Bob signs in to the Portal, and Ada disconnects it while Bob's browser is still signed in. */
  async function disconnectedWhileSignedIn(): Promise<{browser: Browser; bob: MsPerson; workspaceId: string}> {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    await addMentraOwner(workspaceId)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const {browser, session} = await portalMicrosoftSignIn(bob)
    expect(session).toBeTruthy()
    const disconnected = await portalApi(await signInAdminToPortal(ada), `/company-sign-in/${workspaceId}/directories/${ACME}`, {method: "DELETE"})
    expect(disconnected.status).toBe(200)
    return {browser, bob, workspaceId}
  }

  /** The sign-in page's hand-off of a Mentra account signed in with Google or an email, on to the Portal. */
  async function finishWithMentraAccount(browser: Browser, signInPage: URL, method: "google" | "email"): Promise<string> {
    const person = {sub: `supa-${method}`, email: `${method}@example.test`, emailConfirmed: true}
    supabase.registerUser(person)
    const started = supabase.startSession(person.sub, null)
    const token = await supabase.mint({
      sub: person.sub,
      aud: "authenticated",
      role: "authenticated",
      email: person.email,
      session_id: started.sessionId,
      app_metadata: {provider: method},
      amr: [{method: method === "google" ? "oauth" : "password", timestamp: started.startedAt}],
    })
    const handoff = await browser.request(`${OIDC_ISSUER}/interaction/${signInPage.searchParams.get("interaction")}/supabase`, {
      method: "POST",
      headers: {"content-type": "application/json", origin: OIDC_ISSUER},
      body: JSON.stringify({access_token: token}),
    })
    expect(handoff.status).toBe(200)
    const atPortal = (location: URL) => location.pathname === "/api/portal/auth/callback"
    // Someone else than the browser was signed in as: the provider first ends that session, with a form that submits itself.
    const switching = await browser.follow(((await handoff.json()) as {redirectTo: string}).redirectTo, atPortal)
    if (!("page" in switching)) throw new Error("the last person's session wasn't ended")
    const form = await switching.page.text()
    expect(form).toContain("document.forms[0].submit()")
    const ended = await browser.request(/action="([^"]+)"/.exec(form)![1]!, {
      method: "POST",
      headers: {"content-type": "application/x-www-form-urlencoded", origin: OIDC_ISSUER},
      body: new URLSearchParams([...form.matchAll(/name="([^"]+)" value="([^"]+)"/g)].map(([, name, value]) => [name!, value!])),
    })
    const toPortal = await browser.follow(ended.headers.get("location")!, atPortal)
    if (!("stoppedAt" in toPortal)) throw new Error("no redirect to the portal")
    expect((await browser.request(toPortal.stoppedAt)).status).toBe(302)
    return browser.cookies(PORTAL_ORIGIN).get(PORTAL_COOKIE)!.value
  }

  /** Ada connects Acme, signs in to the Portal and deletes the workspace, which disconnects Acme and signs her out. */
  async function deletedOwnWorkspace(): Promise<{browser: Browser; ada: MsPerson}> {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const {browser, session} = await portalMicrosoftSignIn(ada)
    const deleted = await portalApi(`${PORTAL_COOKIE}=${session}`, `/workspaces/${done!.searchParams.get("connected")}`, {method: "DELETE", body: {confirmName: "Acme"}})
    expect(deleted.status).toBe(204)
    return {browser, ada}
  }

  test("the Owner who deleted their connected workspace gets the sign-in page on every visit, and gets in with another account", async () => {
    const {browser} = await deletedOwnWorkspace()
    expect((await portalLoginGoesTo(browser)).pathname).toBe("/login")
    const signInPage = await portalLoginGoesTo(browser)
    expect(signInPage.pathname).toBe("/login")
    expect(await finishWithMentraAccount(browser, signInPage, "google")).toBeTruthy()
    expect((await portalLoginGoesTo(browser)).pathname).toBe("/api/portal/auth/callback")
  })

  test("the Owner who deleted their connected workspace connects the company again from the sign-in page, with their work email", async () => {
    const {browser, ada} = await deletedOwnWorkspace()
    const signInPage = await portalLoginGoesTo(browser)
    expect(signInPage.pathname).toBe("/login")
    // The page offers a work email, and Core's answer to hers is Microsoft's sign-in to connect the company.
    expect(await detailsOf(browser, signInPage)).toMatchObject({companySignIn: true})
    const {body} = await discover("ada@acme.test")
    expect(body.result).toBe("not_connected")
    const {done, error} = await connect(ada, {browser, startUrl: body.connectStartUrl as string})
    expect(error).toBeNull()
    expect(done!.searchParams.get("connected")).toBeTruthy()
    // Her Microsoft account signs her in to the Portal again.
    const toPortal = await portalLoginGoesTo(browser)
    expect(toPortal.pathname).toBe("/api/portal/auth/callback")
    expect((await browser.request(toPortal)).status).toBe(302)
    const me = await portalApi(`${PORTAL_COOKIE}=${browser.cookies(PORTAL_ORIGIN).get(PORTAL_COOKIE)!.value}`, "/me")
    expect(me.status).toBe(200)
    expect(((await me.json()) as {user: {email: string}}).user.email).toBe("ada@acme.test")
  })

  for (const method of ["google", "email"] as const) {
    test(`disconnected while signed in: the Portal asks to sign in, and a Mentra account (${method}) gets in and stays in`, async () => {
      const {browser} = await disconnectedWhileSignedIn()
      // Every visit, not only the first: the sign-in page, never Microsoft, which would answer and be refused again.
      expect((await portalLoginGoesTo(browser)).pathname).toBe("/login")
      const signInPage = await portalLoginGoesTo(browser)
      expect(signInPage.pathname).toBe("/login")
      expect(await detailsOf(browser, signInPage)).toMatchObject({companySignIn: true})

      const session = await finishWithMentraAccount(browser, signInPage, method)
      const me = await app.request(`${PORTAL_ORIGIN}/api/portal/me`, {headers: {cookie: `${PORTAL_COOKIE}=${session}`}})
      expect(me.status).toBe(200)
      expect(((await me.json()) as {user: {email: string}}).user.email).toBe(`${method}@example.test`)
      // The browser's sign-in is theirs now: the next visit needs no sign-in at all.
      expect((await portalLoginGoesTo(browser)).pathname).toBe("/api/portal/auth/callback")
    })
  }

  test("a company that isn't connected, at Microsoft's answer: the page names it, and goes on with the same sign-in or connects the company", async () => {
    const {browser, bob} = await disconnectedWhileSignedIn()
    const signInPage = await portalLoginGoesTo(browser)
    const uid = signInPage.searchParams.get("interaction")!
    const toMicrosoft = await browser.request(`${OIDC_ISSUER}/interaction/${uid}/microsoft?email=bob%40acme.test`)
    const page = await browser.request(ms.signIn(toMicrosoft.headers.get("location")!, bob))
    expect(page.status).toBe(403)
    expect(await page.clone().text()).toContain("<title>acme.test isn&#39;t connected to Mentra</title>")
    // To Microsoft's sign-in to connect it, with his account; not an admin, he lands on the page that says so.
    const refused = await connect(bob, {browser, startUrl: await button(page.clone(), "Connect your organization")})
    expect(refused.error).toBe("not_admin")

    const another = await browser.request(await button(page, "Use another account"))
    expect(another.headers.get("location")).toBe(`${OIDC_ISSUER}/login?interaction=${uid}`)
    expect(await finishWithMentraAccount(browser, new URL(another.headers.get("location")!), "google")).toBeTruthy()
  })

  test("someone Microsoft keeps on its own page (their company disabled them, or didn't assign Mentra) gets the sign-in page next time", async () => {
    await connect(acmeAdmin())
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const {browser} = await portalMicrosoftSignIn(bob)
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    const hourOver = () => UserModel.db.collection("oidc_session").updateMany({accountId: user!.mentraUserId}, {$inc: {"payload.loginTs": -3601}})
    await hourOver()
    expect((await portalLoginGoesTo(browser)).origin).toBe("https://login.microsoftonline.com")
    // Microsoft shows its error and never sends him back. The next visit doesn't go there again.
    const signInPage = await portalLoginGoesTo(browser)
    expect(signInPage.pathname).toBe("/login")
    expect(await detailsOf(browser, signInPage)).toMatchObject({companySignIn: true})
    // Allowed again, he signs in from there with his company, and his renewals are silent as before.
    const toMicrosoft = await browser.request(`${OIDC_ISSUER}/interaction/${signInPage.searchParams.get("interaction")}/microsoft?email=bob%40acme.test`)
    const back = await browser.request(ms.signIn(toMicrosoft.headers.get("location")!, bob))
    expect(back.status).toBe(303)
    await browser.follow(new URL(back.headers.get("location")!, OIDC_ISSUER).href, location => location.pathname === "/api/portal/auth/callback")
    await hourOver()
    expect((await portalLoginGoesTo(browser)).origin).toBe("https://login.microsoftonline.com")
  })

  test("someone removed from the workspace still signs in, and someone who deleted their data gets the sign-in page", async () => {
    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const {browser} = await portalMicrosoftSignIn(bob)
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: user!.mentraUserId}, {$set: {status: "ended", endedAt: new Date(), endedReason: "removed"}})
    expect((await portalLoginGoesTo(browser)).pathname).toBe("/api/portal/auth/callback")
    // As a deletion leaves it (`finishAccountDeletion`): no sign-in record, and an account Core refuses.
    await SigninIdentityModel.deleteOne({mentraUserId: user!.mentraUserId})
    await UserModel.updateOne({mentraUserId: user!.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})
    expect((await portalLoginGoesTo(browser)).pathname).toBe("/login")
  })

  test("every page that ends a sign-in has a way on: this sign-in as someone else, or the Portal once it's gone", async () => {
    await connect(acmeAdmin())
    const browser = new Browser(app)
    const signInPage = await portalLoginGoesTo(browser)
    const uid = signInPage.searchParams.get("interaction")!
    const toMicrosoft = async () => new URL((await browser.request(`${OIDC_ISSUER}/interaction/${uid}/microsoft?email=bob%40acme.test`)).headers.get("location")!)

    // Cancelled at Microsoft, which answers with an error and no code.
    const cancelled = new URL(`${OIDC_ISSUER}/interaction/callback/microsoft`)
    cancelled.searchParams.set("state", (await toMicrosoft()).searchParams.get("state")!)
    cancelled.searchParams.set("error", "access_denied")
    const refused = await browser.request(cancelled)
    expect(refused.status).toBe(400)
    const another = await browser.request(await button(refused, "Use another account"))
    expect(another.headers.get("location")).toBe(`${OIDC_ISSUER}/login?interaction=${uid}`)

    const personal = await browser.request(ms.signIn(await toMicrosoft(), {tid: CONSUMER, oid: randomUUID(), name: "Pat", email: "pat@outlook.test"}))
    expect(await personal.clone().text()).toContain("That&#39;s a personal Microsoft account")
    expect(new URL(await button(personal, "Use another account")).pathname).toBe(`/interaction/${uid}`)

    // The same answer again: its sign-in transaction is used.
    const expired = await browser.request(cancelled)
    expect(expired.status).toBe(400)
    expect(await button(expired, "Go to Mentra Portal")).toBe(`${PORTAL_ORIGIN}/`)
  })

  test("a company person's refresh token is refused: the site signs in again", async () => {
    await connect(acmeAdmin())
    const person: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    const {browser} = await portalMicrosoftSignIn(person)
    // The CLI signs in through the same sign-in server session (a first-party client that gets refresh tokens).
    const verifier = randomBytes(32).toString("base64url")
    const authorize = new URL(`${OIDC_ISSUER}/oidc/auth`)
    for (const [key, value] of Object.entries({
      client_id: "mentra-cli",
      redirect_uri: CLI_CALLBACK,
      response_type: "code",
      scope: "openid email profile",
      state: randomBytes(8).toString("hex"),
      nonce: randomBytes(8).toString("hex"),
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    })) {
      authorize.searchParams.set(key, value)
    }
    const step = await browser.follow(authorize.href, location => location.href.startsWith(CLI_CALLBACK))
    if (!("stoppedAt" in step)) throw new Error("no code for the CLI")
    const token = async (form: Record<string, string>) => {
      const response = await browser.request(`${OIDC_ISSUER}/oidc/token`, {
        method: "POST",
        headers: {"content-type": "application/x-www-form-urlencoded"},
        body: new URLSearchParams({client_id: "mentra-cli", ...form}),
      })
      return {status: response.status, body: (await response.json()) as Record<string, string>}
    }
    const issued = await token({grant_type: "authorization_code", code: step.stoppedAt.searchParams.get("code")!, redirect_uri: CLI_CALLBACK, code_verifier: verifier})
    expect(issued.status).toBe(200)
    expect(issued.body.access_token).toBeTruthy()
    expect(issued.body.refresh_token).toBeTruthy()
    const refreshed = await token({grant_type: "refresh_token", refresh_token: issued.body.refresh_token!})
    expect(refreshed.status).toBe(400)
    expect(refreshed.body.error).toBe("invalid_grant")
  })
})

// --- no email -------------------------------------------------------------------------------

/** The Portal's API as the person behind `cookie`: an Origin header for the writes, as the Portal sends. */
function portalApi(cookie: string, path: string, init: {method?: string; body?: unknown} = {}) {
  return app.request(`${PORTAL_ORIGIN}/api/portal${path}`, {
    method: init.method ?? "GET",
    headers: {cookie, origin: PORTAL_ORIGIN, ...(init.body !== undefined ? {"content-type": "application/json"} : {})},
    ...(init.body !== undefined ? {body: JSON.stringify(init.body)} : {}),
  })
}

/** Runs `run` with Core sending email through a fake Resend; the emails it sent. */
async function capturingEmail(run: () => Promise<void>): Promise<Array<{to: string[]; subject: string; text: string; html: string}>> {
  const sent: Array<{to: string[]; subject: string; text: string; html: string}> = []
  const inner = globalThis.fetch
  const previousKey = process.env.RESEND_API_KEY
  process.env.RESEND_API_KEY = "re_test_company_sign_in"
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    if (new URL(request.url).origin !== "https://api.resend.com") return inner(input as RequestInfo, init)
    sent.push((await request.json()) as (typeof sent)[number])
    return new Response(JSON.stringify({id: "email"}), {status: 200, headers: {"content-type": "application/json"}})
  }) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = inner
    if (previousKey === undefined) delete process.env.RESEND_API_KEY
    else process.env.RESEND_API_KEY = previousKey
  }
  return sent
}

describe("company accounts without a verified email", () => {
  // An account with no mailbox: `mail` is empty in Entra, so Microsoft's tokens carry no `email`, only the sign-in name.
  const noMailbox = (name: string, roles: string[] = []): MsPerson => ({tid: ACME, oid: randomUUID(), name, username: `${name.toLowerCase()}@acme.test`, roles})

  test("an admin without a mailbox connects, and invites and revokes from Members; the email names nobody", async () => {
    const admin = noMailbox("Nia", [GLOBAL_ADMINISTRATOR])
    const {view, done, error} = await connect(admin)
    expect(error).toBeNull()
    // The connect page names the admin by their sign-in name, and finds the company's domain from it.
    expect(view).toMatchObject({admin: {name: "Nia", email: "nia@acme.test"}, domain: "acme.test", suggestedName: "Acme"})
    const workspaceId = done!.searchParams.get("connected")!
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId, domain: "acme.test"})
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: admin.oid}).lean()
    // The sign-in name is shown, never taken for an email: no verified email is recorded.
    expect(await SigninIdentityModel.findOne({mentraUserId: user!.mentraUserId}).lean()).toMatchObject({
      email: null,
      emailVerified: false,
      signInName: "nia@acme.test",
    })
    expect(await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: user!.mentraUserId, status: "active"}).lean()).toMatchObject({
      role: "owner",
      email: "nia@acme.test",
    })

    const cookie = await signInAdminToPortal(admin)
    const me = (await (await portalApi(cookie, "/me")).json()) as {user: {email: string | null; emailVerified: boolean}; workspaceCreation: {allowed: boolean}}
    expect(me.user).toMatchObject({email: null, emailVerified: false})
    // The directory vouches for who they are: they may make a workspace, as they did by connecting.
    expect(me.workspaceCreation).toEqual({allowed: true, reason: null})

    // No email, so no invitation is addressed to them: an empty list, not an error.
    const mine = await portalApi(cookie, "/workspaces/invitations/mine")
    expect(mine.status).toBe(200)
    expect(await mine.json()).toEqual({items: []})

    // Members lists them by their sign-in name.
    const members = (await (await portalApi(cookie, `/workspaces/${workspaceId}/members`)).json()) as {items: Array<{mentraUserId: string; email: string | null}>}
    expect(members.items.find(m => m.mentraUserId === user!.mentraUserId)?.email).toBe("nia@acme.test")

    let invitationId = ""
    const emails = await capturingEmail(async () => {
      const invited = await portalApi(cookie, `/workspaces/${workspaceId}/invitations`, {method: "POST", body: {email: "someone@example.com", role: "member"}})
      expect(invited.status).toBe(201)
      invitationId = ((await invited.json()) as {invitationId: string}).invitationId
    })
    // The invitation email names a sender only by a verified email, so this one names nobody.
    expect(emails).toHaveLength(1)
    expect(emails[0]!.to).toEqual(["someone@example.com"])
    expect(emails[0]!.text).toContain("You've been invited to join Acme on Mentra as a Member.")
    expect(`${emails[0]!.text}${emails[0]!.html}`).not.toContain("nia@")
    expect(await WorkspaceInvitationModel.findOne({invitationId}).lean()).toMatchObject({
      status: "pending",
      invitedByAuthority: "membership",
      invitedByMentraUserId: user!.mentraUserId,
    })
    const pending = (await (await portalApi(cookie, `/workspaces/${workspaceId}/invitations`)).json()) as {items: Array<{invitationId: string}>}
    expect(pending.items.map(i => i.invitationId)).toEqual([invitationId])

    const revoked = await portalApi(cookie, `/workspaces/${workspaceId}/invitations/${invitationId}`, {method: "DELETE"})
    expect(revoked.status).toBe(204)
    expect((await WorkspaceInvitationModel.findOne({invitationId}).lean())?.status).toBe("revoked")
    const actions = (await WorkspaceAuditEventModel.find({workspaceId}).sort({_id: 1}).lean()).map(event => event.action)
    expect(actions).toEqual(expect.arrayContaining(["company_sign_in.connected", "invitation.created", "invitation.revoked"]))
  })

  test("a member without a verified email sees no invitations and can accept none, by link or by address", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const adaUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: ada.oid}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}
    // Another workspace of Ada's, so the people below are not its members already.
    const side = await createWorkspace(adaActor, {name: "Side project"})

    // Noel has no mailbox; Eve's email is one the directory set on a domain it hasn't verified.
    const noel = noMailbox("Noel")
    const eve: MsPerson = {tid: ACME, oid: randomUUID(), name: "Eve", email: "ceo@globex.test", edov: false, username: "eve@acme.test"}
    for (const person of [noel, eve]) {
      const invitation = await createInvitation(adaActor, side.workspaceId, {email: person.email ?? person.username!, role: "member"})
      const cookie = await signInAdminToPortal(person)
      const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: person.oid}).lean()
      // In the company's workspace by their directory, shown by their sign-in name, never the unverified address.
      expect(await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: user!.mentraUserId, status: "active"}).lean()).toMatchObject({
        role: "member",
        email: person.username,
      })
      const mine = await portalApi(cookie, "/workspaces/invitations/mine")
      expect(mine.status).toBe(200)
      expect(await mine.json()).toEqual({items: []})
      // Accepting an invitation addressed to an email still needs that email, verified.
      const byId = await portalApi(cookie, "/workspaces/invitations/accept", {method: "POST", body: {invitationId: invitation.invitationId}})
      expect(byId.status).toBe(403)
      expect(((await byId.json()) as {error: string}).error).toBe("email_mismatch")
      // The link's token, wherever the deployment's link template puts it.
      const link = new URL(invitation.inviteUrl)
      const token = [...link.searchParams.values(), ...link.pathname.split("/"), link.hash.slice(1)].find(part => /^[A-Za-z0-9_-]{43}$/.test(part))!
      const byLink = await portalApi(cookie, "/workspaces/invitations/accept", {method: "POST", body: {token}})
      expect(byLink.status).toBe(403)
      expect(((await byLink.json()) as {error: string}).error).toBe("email_mismatch")
      expect(await WorkspaceMembershipModel.countDocuments({workspaceId: side.workspaceId, mentraUserId: user!.mentraUserId})).toBe(0)

      // A workspace of their own shows them the same way: by their sign-in name, never an unverified address.
      const made = await portalApi(cookie, "/workspaces", {method: "POST", body: {name: `${person.name}'s team`}})
      expect(made.status).toBe(201)
      const own = ((await made.json()) as {workspaceId: string}).workspaceId
      expect(await WorkspaceMembershipModel.findOne({workspaceId: own, mentraUserId: user!.mentraUserId, status: "active"}).lean()).toMatchObject({
        role: "owner",
        email: person.username,
      })
    }

    // The phone asks the same question and gets the same answer.
    const phone = await exchange(await ms.sessionToken(noel))
    expect(phone.status).toBe(200)
    const onPhone = await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/invitations/mine`, {headers: {authorization: `Bearer ${phone.body.access_token}`}})
    expect(onPhone.status).toBe(200)
    expect(await onPhone.json()).toEqual({invitations: []})
    // Nor does an address the directory hasn't verified count there: Eve sees none and can accept none.
    const evePhone = await exchange(await ms.sessionToken(eve))
    expect(evePhone.status).toBe(200)
    const asEve = {authorization: `Bearer ${evePhone.body.access_token}`}
    expect(await (await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/invitations/mine`, {headers: asEve})).json()).toEqual({invitations: []})
    const eveInvitation = await WorkspaceInvitationModel.findOne({workspaceId: side.workspaceId, email: "ceo@globex.test"}).lean()
    const eveAccept = await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/invitations/${eveInvitation!.invitationId}/accept`, {method: "POST", headers: asEve})
    expect(eveAccept.status).toBe(403)
  })

  test("a company person's invitations show on the phone, by the email their directory verified, and they accept there", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const adaUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: ada.oid}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}
    const side = await createWorkspace(adaActor, {name: "Side project"})

    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "Bob@acme.test"}
    const invitation = await createInvitation(adaActor, side.workspaceId, {email: "bob@acme.test", role: "member"})
    const phone = await exchange(await ms.sessionToken(bob))
    expect(phone.status).toBe(200)
    const asBob = {authorization: `Bearer ${phone.body.access_token}`}
    const mine = await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/invitations/mine`, {headers: asBob})
    expect(mine.status).toBe(200)
    const listed = ((await mine.json()) as {invitations: Array<{invitationId: string}>}).invitations
    expect(listed.map(i => i.invitationId)).toEqual([invitation.invitationId])

    const accepted = await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/invitations/${invitation.invitationId}/accept`, {method: "POST", headers: asBob})
    expect(accepted.status).toBe(200)
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: side.workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"})).toBe(1)
    // Still in the company's workspace by their directory; the invitation is used.
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"})).toBe(1)
    expect((await WorkspaceInvitationModel.findOne({invitationId: invitation.invitationId}).lean())?.status).toBe("accepted")
    expect(await (await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/invitations/mine`, {headers: asBob})).json()).toEqual({invitations: []})
  })
})

// --- require Microsoft sign-in -------------------------------------------------------------

describe("Require Microsoft sign-in", () => {
  test("by key, never by email; Owners exempt; invitations only for the company's Microsoft accounts", async () => {
    const admin = acmeAdmin()
    const {done} = await connect(admin)
    const workspaceId = done!.searchParams.get("connected")!
    const adminUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: admin.oid}).lean()
    const adminActor = {kind: "user" as const, mentraUserId: adminUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}

    // A Mentra account with a company address, invited before the setting is on.
    const personal = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-mallory"})
    const personalActor = {kind: "user" as const, mentraUserId: personal.mentraUserId, email: "mallory@acme.test", emailVerified: true, isOrganizationAdmin: false}
    const invitation = await createInvitation(adminActor, workspaceId, {email: "mallory@acme.test", role: "member"})
    await acceptInvitationById(personalActor, invitation.invitationId)
    const principal = (id: string, email: string) => ({kind: "user" as const, mentraUserId: id, email, emailVerified: true, isOrganizationAdmin: false})
    expect((await authorize(principal(personal.mentraUserId, "mallory@acme.test") as any, {workspaceId})).allowed).toBe(true)

    // An admin sets it in Settings, Company sign-in; only an Owner may.
    const portal = await signInAdminToPortal(admin)
    const status = await app.request(`${PORTAL_ORIGIN}/api/portal/company-sign-in/${workspaceId}`, {headers: {cookie: portal}})
    expect(status.status).toBe(200)
    const before = (await status.json()) as Record<string, unknown>
    expect(before).toMatchObject({
      offered: true,
      requireMicrosoftSignIn: false,
      directories: [{directoryId: ACME, domain: "acme.test", approved: true}],
      connectUrl: `${PORTAL_ORIGIN}/connect?workspaceId=${workspaceId}`,
      shareUrl: `${PORTAL_ORIGIN}/connect`,
    })
    const set = await app.request(`${PORTAL_ORIGIN}/api/portal/company-sign-in/${workspaceId}`, {
      method: "PUT",
      headers: {cookie: portal, "content-type": "application/json", origin: PORTAL_ORIGIN},
      body: JSON.stringify({requireMicrosoftSignIn: true}),
    })
    expect(set.status).toBe(200)
    // The answer is GET's, the change made: the links and each directory's approval stay.
    expect(await set.json()).toEqual({...before, requireMicrosoftSignIn: true})

    // The personal account with the company's address is no member now; the company's people and Owners are.
    expect((await authorize(principal(personal.mentraUserId, "mallory@acme.test") as any, {workspaceId})).allowed).toBe(false)
    expect((await authorize(principal(adminUser!.mentraUserId, "ada@acme.test") as any, {workspaceId})).allowed).toBe(true)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    await exchange(await ms.sessionToken(bob))
    const bobUser = await UserModel.findOne({tenantUserId: bob.oid}).lean()
    expect((await authorize(principal(bobUser!.mentraUserId, "bob@acme.test") as any, {workspaceId})).allowed).toBe(true)
    // The workspace list offers it only to accounts it lets in.
    expect((await listWorkspacesForUser(personal.mentraUserId)).map(w => w.workspaceId)).not.toContain(workspaceId)
    expect((await listWorkspacesForUser(bobUser!.mentraUserId)).map(w => w.workspaceId)).toContain(workspaceId)
    expect((await listWorkspacesForUser(adminUser!.mentraUserId)).map(w => w.workspaceId)).toContain(workspaceId)

    // An invitation is accepted only by the company's Microsoft account, whatever the address.
    const another = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-trent"})
    const second = await createInvitation(adminActor, workspaceId, {email: "trent@acme.test", role: "member"})
    await expect(
      acceptInvitationById({kind: "user", mentraUserId: another.mentraUserId, email: "trent@acme.test", emailVerified: true, isOrganizationAdmin: false}, second.invitationId),
    ).rejects.toMatchObject({code: "microsoft_sign_in_required"})
  })

  test("needs a connected directory first", async () => {
    const owner = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-owner"})
    const workspace = await createWorkspace(
      {kind: "user", mentraUserId: owner.mentraUserId, email: "o@x.test", emailVerified: true, isOrganizationAdmin: false},
      {name: "No directory"},
    )
    const {setRequireMicrosoftSignIn} = await import("../packages/core/src/services/microsoft/company-sign-in.service")
    await expect(setRequireMicrosoftSignIn({kind: "system"}, workspace.workspaceId, true)).rejects.toMatchObject({code: "invalid_request"})
  })
})

// --- disconnecting a directory -------------------------------------------------------------

describe("disconnecting a directory", () => {
  const settings = (cookie: string, workspaceId: string, init: {method?: string; body?: unknown; path?: string} = {}) =>
    portalApi(cookie, `/company-sign-in/${workspaceId}${init.path ?? ""}`, init)

  /** The phone's call to its own workspaces with `accessToken`. */
  const mine = (accessToken: string) =>
    app.request(`${PORTAL_ORIGIN}/api/client/workspaces/mine`, {headers: {authorization: `Bearer ${accessToken}`}})
  const runtimeToken = (accessToken: string) =>
    app.request(`${PORTAL_ORIGIN}/api/client/auth/runtime-token`, {method: "POST", headers: {authorization: `Bearer ${accessToken}`}})

  test("an Owner disconnects: its people can't sign in, their sessions end at once, and reconnecting brings them back", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    await addMentraOwner(workspaceId)
    const owner = await signInAdminToPortal(ada)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const phone = await exchange(await ms.sessionToken(bob))
    expect(phone.status).toBe(200)
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    // A Mentra account in the workspace isn't the directory's: it isn't counted, and keeps its access.
    const mentra = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-carol"})
    await placeInWorkspace({workspaceId, mentraUserId: mentra.mentraUserId, email: "carol@example.com", role: "member"})
    // Bob's phone is in use: Core knows the directory is connected, and his runtime token is a company person's two minutes.
    expect((await mine(phone.body.access_token!)).status).toBe(200)
    const runtime = await runtimeToken(phone.body.access_token!)
    expect(runtime.status).toBe(200)
    expect(((await runtime.json()) as {expires_in: number}).expires_in).toBe(120)

    // Settings says who would lose access: the workspace's members who sign in with the directory.
    const before = (await (await settings(owner, workspaceId)).json()) as {directories: Array<Record<string, unknown>>}
    expect(before.directories).toEqual([
      expect.objectContaining({directoryId: ACME, domain: "acme.test", approved: true, newPermissions: [], members: 2, you: true}),
    ])

    const disconnected = await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})
    expect(disconnected.status).toBe(200)
    expect(await disconnected.json()).toMatchObject({directories: [], requireMicrosoftSignIn: false})
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId, status: "disconnected"})
    const event = await WorkspaceAuditEventModel.findOne({workspaceId, action: "company_sign_in.disconnected"}).lean()
    expect(event).toMatchObject({target: {workspaceId, directoryId: ACME}, before: {status: "connected"}, after: {status: "disconnected", domain: "acme.test"}})

    // Nobody from the directory signs in, on the phone or on the web.
    const refused = await exchange(await ms.sessionToken(bob))
    expect(refused.status).toBe(401)
    expect(refused.body).toEqual({error: "unauthorized_client", error_description: "organization_not_connected"})
    await expect(signInAdminToPortal(bob)).rejects.toThrow()
    expect((await discover("bob@acme.test")).body.result).toBe("not_connected")
    // The sessions they had end now, not when they run out: Bob's phone is refused as the exchange refuses him, and
    // gets no runtime token to keep its connection, and the Owner's Portal session, from the directory too, is over.
    const running = await mine(phone.body.access_token!)
    expect(running.status).toBe(401)
    expect(await running.json()).toEqual({error: "unauthorized_client", error_description: "organization_not_connected"})
    expect((await runtimeToken(phone.body.access_token!)).status).toBe(401)
    expect((await app.request(`${PORTAL_ORIGIN}/api/portal/me`, {headers: {cookie: owner}})).status).toBe(401)
    expect(await BrowserSessionModel.findOne({tenantId: `entra:${ACME}`, revokedAt: null}).lean()).toBeNull()
    // Their memberships stay, for when the directory connects again; the Mentra account keeps its access.
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"})).toBe(1)
    const carol = {kind: "user" as const, mentraUserId: mentra.mentraUserId, email: "carol@example.com", emailVerified: true, isOrganizationAdmin: false}
    expect((await authorize(carol as any, {workspaceId})).allowed).toBe(true)

    // Reconnecting is the connect page's, as any connect: the same people come back to the same workspace, at once.
    const again = await connect(ada, {choice: {workspaceId}})
    expect(again.error).toBeNull()
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId, status: "connected", disconnectedAt: null})
    const back = await exchange(await ms.sessionToken(bob))
    expect(back.status).toBe(200)
    expect((await mine(back.body.access_token!)).status).toBe(200)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: bobUser!.mentraUserId})).toBe(1)
    const actions = (await WorkspaceAuditEventModel.find({workspaceId, action: /^company_sign_in\./}).sort({_id: 1}).lean()).map(e => e.action)
    expect(actions).toEqual(["company_sign_in.connected", "company_sign_in.disconnected", "company_sign_in.connected"])
  })

  test("a sign-in under way at the disconnect leaves no session that works", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    await addMentraOwner(workspaceId)
    const owner = await signInAdminToPortal(ada)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const microsoftToken = await ms.sessionToken(bob)
    // Core doesn't serialize the two: the exchange may finish either side of the disconnect.
    const [signIn, disconnected] = await Promise.all([
      exchange(microsoftToken),
      settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`}),
    ])
    expect(disconnected.status).toBe(200)
    if (signIn.status === 200) expect((await mine(signIn.body.access_token!)).status).toBe(401)
    else expect(signIn.body).toEqual({error: "unauthorized_client", error_description: "organization_not_connected"})
  })

  const RULE = {error: "no_other_owner_sign_in", error_description: "Make someone who doesn't sign in with this Microsoft an Owner first, or delete the workspace."}
  const may = async (cookie: string, workspaceId: string) =>
    ((await (await settings(cookie, workspaceId)).json()) as {directories: Array<{directoryId: string; canDisconnect: boolean}>}).directories.map(d => [d.directoryId, d.canDisconnect])

  test("refused unless an Owner is left who can sign in without it", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const owner = await signInAdminToPortal(ada)
    const refused = async () => {
      const answer = await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})
      expect(answer.status).toBe(409)
      expect(await answer.json()).toEqual(RULE)
      expect(await may(owner, workspaceId)).toEqual([[ACME, false]])
      expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId, status: "connected"})
      expect(await WorkspaceAuditEventModel.countDocuments({workspaceId, action: "company_sign_in.disconnected"})).toBe(0)
    }
    // The only Owner; then with another from the same directory.
    await refused()
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    await exchange(await ms.sessionToken(bob))
    const bobUser = await UserModel.findOne({tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: bobUser!.mentraUserId}, {$set: {role: "owner"}})
    await refused()
    // Invited as an Owner, and an Admin with a Mentra account: neither is an Owner who can sign in.
    const adaUser = await UserModel.findOne({tenantUserId: ada.oid}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}
    await createInvitation(adaActor, workspaceId, {email: "later@example.com", role: "owner"})
    const carol = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-carol"})
    await placeInWorkspace({workspaceId, mentraUserId: carol.mentraUserId, email: "carol@example.com", role: "admin"})
    await refused()
    // From a directory no workspace has connected.
    const gil = await findOrCreateUser({tenantId: `entra:${GLOBEX}`, tenantUserId: randomUUID()})
    await placeInWorkspace({workspaceId, mentraUserId: gil.mentraUserId, email: "gil@globex.test", role: "owner"})
    await refused()
    // A deleted account.
    const gone = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-gone"})
    await placeInWorkspace({workspaceId, mentraUserId: gone.mentraUserId, email: "gone@example.com", role: "owner"})
    await UserModel.updateOne({mentraUserId: gone.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})
    await refused()

    // Carol becomes an Owner.
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: carol.mentraUserId}, {$set: {role: "owner"}})
    expect(await may(owner, workspaceId)).toEqual([[ACME, true]])
    expect((await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})).status).toBe(200)
  })

  test("with two directories, one goes while an Owner signs in with the other, and then the other stays", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const gil: MsPerson = {tid: GLOBEX, oid: randomUUID(), name: "Gil", email: "gil@globex.test", roles: [GLOBAL_ADMINISTRATOR]}
    await CompanyConnectionModel.create({tid: GLOBEX, workspaceId, status: "connected", domain: "globex.test", connectedByMentraUserId: "mu_gil", connectedAt: new Date()})
    expect((await exchange(await ms.sessionToken(gil))).status).toBe(200)
    const gilUser = await UserModel.findOne({tenantUserId: gil.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: gilUser!.mentraUserId}, {$set: {role: "owner"}})
    const adaPortal = await signInAdminToPortal(ada)
    const gilPortal = await signInAdminToPortal(gil)
    expect(await may(adaPortal, workspaceId)).toEqual([[ACME, true], [GLOBEX, true]])
    // Both at once: only one can go.
    const answers = await Promise.all([
      settings(adaPortal, workspaceId, {method: "DELETE", path: `/directories/${ACME}`}),
      settings(gilPortal, workspaceId, {method: "DELETE", path: `/directories/${GLOBEX}`}),
    ])
    expect(await CompanyConnectionModel.countDocuments({workspaceId, status: "connected"})).toBe(1)
    expect(answers.filter(answer => answer.status === 200)).toHaveLength(1)
  })

  test("a demotion of the only other Owner at the same moment: one of the two is refused", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const backup = await addMentraOwner(workspaceId)
    const owner = await signInAdminToPortal(ada)
    const adaUser = await UserModel.findOne({tenantUserId: ada.oid}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}
    const membership = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: backup.mentraUserId}).lean()
    const revision = (await WorkspaceModel.findOne({workspaceId}).lean())!.authorizationRevision
    const [disconnected, demoted] = await Promise.allSettled([
      settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`}),
      changeRole(adaActor, workspaceId, membership!.membershipId, "member", revision),
    ])
    const gone = disconnected.status === "fulfilled" && disconnected.value.status === 200
    expect(gone).toBe(demoted.status === "rejected")
    const backupRole = (await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: backup.mentraUserId}).lean())!.role
    expect(backupRole).toBe(gone ? "owner" : "member")
  })

  test("after it, the last Owner who can sign in can't leave, and the directory's Owners don't count until it's back", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const backup = await addMentraOwner(workspaceId)
    const owner = await signInAdminToPortal(ada)
    expect((await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})).status).toBe(200)
    const membershipOf = async (mentraUserId: string) => (await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId, status: "active"}).lean())!.membershipId
    const revision = async () => (await WorkspaceModel.findOne({workspaceId}).lean())!.authorizationRevision
    await expect(leaveWorkspace(backup, workspaceId)).rejects.toMatchObject({code: "last_owner"})
    await expect(changeRole(backup, workspaceId, await membershipOf(backup.mentraUserId), "admin", await revision())).rejects.toMatchObject({code: "last_owner"})
    // Connected again, Ada is an Owner who can sign in.
    await connect(ada, {choice: {workspaceId}})
    await leaveWorkspace(backup, workspaceId)
    // The other way round: an Owner of a directory that is gone can be removed while someone else is left.
    const second = await addMentraOwner(workspaceId, "supa-second")
    expect((await settings(await signInAdminToPortal(ada), workspaceId, {method: "DELETE", path: `/directories/${ACME}`})).status).toBe(200)
    const adaUser = await UserModel.findOne({tenantUserId: ada.oid}).lean()
    await removeMember(second, workspaceId, await membershipOf(adaUser!.mentraUserId), await revision())
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, role: "owner", status: "active"})).toBe(1)
  })

  test("only an Owner disconnects, and only a directory connected to that workspace", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const globexAdmin: MsPerson = {tid: GLOBEX, oid: randomUUID(), name: "Gil", email: "gil@globex.test", roles: [GLOBAL_ADMINISTRATOR]}
    const globex = await connect(globexAdmin, {choice: {newWorkspaceName: "Globex"}})
    const globexWorkspace = globex.done!.searchParams.get("connected")!

    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const member = await signInAdminToPortal(bob)
    expect((await settings(member, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})).status).toBe(403)
    // An Admin manages Settings and sees the directory, but disconnecting is an Owner's decision.
    const bobUser = await UserModel.findOne({tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"}, {$set: {role: "admin"}})
    expect((await settings(member, workspaceId)).status).toBe(200)
    expect((await settings(member, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})).status).toBe(403)

    // Another workspace's directory, or one never connected, isn't this workspace's to disconnect.
    const owner = await signInAdminToPortal(ada)
    expect((await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${GLOBEX}`})).status).toBe(404)
    expect((await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${CONSUMER}`})).status).toBe(404)
    expect(await CompanyConnectionModel.findOne({tid: GLOBEX}).lean()).toMatchObject({workspaceId: globexWorkspace, status: "connected"})
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId, status: "connected"})
  })

  test("Require Microsoft sign-in stays on: with no directory connected, only Owners act until an Owner turns it off", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    await addMentraOwner(workspaceId)
    const owner = await signInAdminToPortal(ada)
    const mentra = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-dave"})
    await placeInWorkspace({workspaceId, mentraUserId: mentra.mentraUserId, email: "dave@example.com", role: "member"})
    const dave = {kind: "user" as const, mentraUserId: mentra.mentraUserId, email: "dave@example.com", emailVerified: true, isOrganizationAdmin: false}
    expect((await settings(owner, workspaceId, {method: "PUT", body: {requireMicrosoftSignIn: true}})).status).toBe(200)

    const answer = await settings(owner, workspaceId, {method: "DELETE", path: `/directories/${ACME}`})
    expect(await answer.json()).toMatchObject({directories: [], requireMicrosoftSignIn: true})
    expect((await authorize(dave as any, {workspaceId})).allowed).toBe(false)
    const adaUser = await UserModel.findOne({tenantUserId: ada.oid}).lean()
    expect((await authorize({kind: "user", mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false} as any, {workspaceId})).allowed).toBe(true)
    // The Owner from the directory has lost their Portal session with it; an Owner with a Mentra account turns it off.
    expect((await settings(owner, workspaceId, {method: "PUT", body: {requireMicrosoftSignIn: false}})).status).toBe(401)
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: mentra.mentraUserId, status: "active"}, {$set: {role: "owner"}})
    const daveSignIn = await portalSignIn(app, supabase, {portal: "portal", person: {sub: "supa-dave", email: "dave@example.com", emailConfirmed: true}})
    const daveOwner = `${PORTAL_COOKIE}=${daveSignIn.sessionCookie!}`
    expect((await settings(daveOwner, workspaceId, {method: "PUT", body: {requireMicrosoftSignIn: false}})).status).toBe(200)
    expect((await authorize(dave as any, {workspaceId})).allowed).toBe(true)
  })
})

describe("deleting a workspace with a connected directory", () => {
  const remove = (cookie: string, workspaceId: string, confirmName: string) =>
    portalApi(cookie, `/workspaces/${workspaceId}`, {method: "DELETE", body: {confirmName}})

  test("disconnects it: everyone is signed out, and the same admin connects it to a new workspace, where its people land", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const owner = await signInAdminToPortal(ada)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const phone = await exchange(await ms.sessionToken(bob))
    const mine = (accessToken: string) =>
      app.request(`${PORTAL_ORIGIN}/api/client/workspaces/mine`, {headers: {authorization: `Bearer ${accessToken}`}})
    expect((await mine(phone.body.access_token!)).status).toBe(200)
    // Another company's connection isn't touched.
    await connect({tid: GLOBEX, oid: randomUUID(), name: "Gil", email: "gil@globex.test", roles: [GLOBAL_ADMINISTRATOR]}, {choice: {newWorkspaceName: "Globex"}})

    // A delete that is refused disconnects nothing.
    expect((await remove(owner, workspaceId, "Wrong name")).status).toBe(400)
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId, status: "connected"})

    expect((await remove(owner, workspaceId, "Acme")).status).toBe(204)
    const row = await CompanyConnectionModel.findOne({tid: ACME}).lean()
    expect(row).toMatchObject({workspaceId, status: "disconnected"})
    expect(row!.disconnectedAt).toBeInstanceOf(Date)
    expect(await CompanyConnectionModel.findOne({tid: GLOBEX}).lean()).toMatchObject({status: "connected"})
    const adaUser = await UserModel.findOne({tenantUserId: ada.oid}).lean()
    const events = await WorkspaceAuditEventModel.find({workspaceId}).sort({_id: 1}).lean()
    expect(events.slice(-2)).toMatchObject([
      {
        action: "company_sign_in.disconnected",
        actor: {kind: "user", mentraUserId: adaUser!.mentraUserId},
        target: {workspaceId, directoryId: ACME},
        before: {status: "connected"},
        after: {status: "disconnected", domain: "acme.test"},
      },
      {action: "workspace.deleted"},
    ])

    // Everyone from the directory is signed out, the Owner who deleted it included.
    expect((await portalApi(owner, "/me")).status).toBe(401)
    expect(await BrowserSessionModel.countDocuments({tenantId: `entra:${ACME}`, revokedAt: null})).toBe(0)
    expect((await mine(phone.body.access_token!)).status).toBe(401)
    expect((await exchange(await ms.sessionToken(bob))).body).toEqual({error: "unauthorized_client", error_description: "organization_not_connected"})
    expect((await discover("bob@acme.test")).body.result).toBe("not_connected")

    // The same admin starts at the connect page again, with a new workspace.
    const again = await connect(ada, {choice: {newWorkspaceName: "Acme again"}})
    expect(again.error).toBeNull()
    expect(again.view).toMatchObject({connected: null, workspaces: []})
    const next = again.done!.searchParams.get("connected")!
    expect(next).not.toBe(workspaceId)
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toMatchObject({workspaceId: next, status: "connected", disconnectedAt: null})
    // Bob, a member of the deleted one, is in the new one when he signs in.
    const back = await exchange(await ms.sessionToken(bob))
    expect(back.status).toBe(200)
    expect(((await (await mine(back.body.access_token!)).json()) as {workspace: unknown}).workspace).toMatchObject({workspaceId: next})
    const bobUser = await UserModel.findOne({tenantUserId: bob.oid}).lean()
    expect(await WorkspaceMembershipModel.find({mentraUserId: bobUser!.mentraUserId, status: "active"}).lean()).toMatchObject([{workspaceId: next, role: "member"}])
    expect((await portalApi(await signInAdminToPortal(ada), `/workspaces/${next}`)).status).toBe(200)
  })

  test("disconnects every directory it has, whoever deletes it; a Mentra account stays signed in", async () => {
    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    await CompanyConnectionModel.create({tid: GLOBEX, workspaceId, status: "connected", domain: "globex.test", connectedByMentraUserId: "mu_gil", connectedAt: new Date()})
    const signIn = await portalSignIn(app, supabase, {portal: "portal", person: {sub: "supa-olga", email: "olga@example.com", emailConfirmed: true}})
    const olga = `${PORTAL_COOKIE}=${signIn.sessionCookie!}`
    const user = await UserModel.findOne({tenantUserId: "supa-olga"}).lean()
    await placeInWorkspace({workspaceId, mentraUserId: user!.mentraUserId, email: "olga@example.com", role: "owner"})
    expect((await remove(olga, workspaceId, "Acme")).status).toBe(204)
    expect(await CompanyConnectionModel.countDocuments({status: "connected"})).toBe(0)
    expect(await WorkspaceAuditEventModel.distinct("target.directoryId", {workspaceId, action: "company_sign_in.disconnected"})).toEqual([ACME, GLOBEX])
    expect((await portalApi(olga, "/me")).status).toBe(200)
  })

  test("a connect finishing as the workspace is deleted never leaves the directory connected to it", async () => {
    const ada = acmeAdmin()
    const signIn = await portalSignIn(app, supabase, {portal: "portal", person: {sub: "supa-olga", email: "olga@example.com", emailConfirmed: true}})
    const user = await UserModel.findOne({tenantUserId: "supa-olga"}).lean()
    const olga = {kind: "user" as const, mentraUserId: user!.mentraUserId, email: "olga@example.com", emailVerified: true, isOrganizationAdmin: false}
    const adaUser = await findOrCreateUser({tenantId: `entra:${ACME}`, tenantUserId: ada.oid})
    for (let round = 0; round < 8; round++) {
      const {workspaceId} = await createWorkspace(olga, {name: "Pilot"})
      // An Owner already, so connecting changes no membership.
      await placeInWorkspace({workspaceId, mentraUserId: adaUser.mentraUserId, email: "ada@acme.test", role: "owner"})
      const [connected, deleted] = await Promise.all([
        connect(ada, {choice: {workspaceId}}),
        Bun.sleep(round * 5).then(() => remove(`${PORTAL_COOKIE}=${signIn.sessionCookie!}`, workspaceId, "Pilot")),
      ])
      expect(deleted.status).toBe(204)
      expect([null, "workspace_not_allowed"]).toContain(connected.error)
      expect(await CompanyConnectionModel.countDocuments({status: "connected"})).toBe(0)
    }
  })
})

describe("the permissions a directory approved", () => {
  test("recorded at connect; a directory that approved fewer than Mentra asks for now is asked to reconnect", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    expect((await CompanyConnectionModel.findOne({tid: ACME}).lean())?.approvedPermissions).toEqual([...COMPANY_APPROVED_PERMISSIONS])
    const owner = await signInAdminToPortal(ada)
    const read = async () => ((await (await portalApi(owner, `/company-sign-in/${workspaceId}`)).json()) as {directories: Array<Record<string, unknown>>}).directories[0]

    expect(await read()).toMatchObject({approved: true, newPermissions: []})
    // A directory that connected before the directory search's permissions were added.
    await CompanyConnectionModel.updateOne(
      {tid: ACME},
      {$set: {approvedPermissions: COMPANY_APPROVED_PERMISSIONS.filter(p => !["graph/User.Read.All", "graph/People.Read"].includes(p))}},
    )
    expect(await read()).toMatchObject({approved: true, newPermissions: ["graph/User.Read.All", "graph/People.Read"]})
    // One that connected before Core recorded them: unknown, so all of them.
    await CompanyConnectionModel.updateOne({tid: ACME}, {$unset: {approvedPermissions: 1}})
    expect(await read()).toMatchObject({approved: true, newPermissions: [...COMPANY_APPROVED_PERMISSIONS]})

    // A reconnect whose admin declines Microsoft's page still finds the earlier approval's Connect role, but granted
    // nothing new: the directory is still asked to reconnect.
    const older = COMPANY_APPROVED_PERMISSIONS.filter(p => p !== "graph/People.Read")
    await CompanyConnectionModel.updateOne({tid: ACME}, {$set: {approvedPermissions: older}})
    const declined = await connect(ada, {choice: {workspaceId}, approve: false})
    expect(declined.done!.searchParams.get("connected")).toBe(workspaceId)
    expect((await CompanyConnectionModel.findOne({tid: ACME}).lean())?.approvedPermissions).toEqual(older)
    expect(await read()).toMatchObject({approved: true, newPermissions: ["graph/People.Read"]})

    // Reconnecting approves what the app asks for now.
    expect((await connect(ada, {choice: {workspaceId}})).error).toBeNull()
    expect(await read()).toMatchObject({approved: true, newPermissions: []})
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId, action: "company_sign_in.reconnected"})).toBe(2)
  })
})

// --- Intune app protection -----------------------------------------------------------------

describe("approving Intune app protection", () => {
  /** Ada's workspace, connected to Acme, with her Portal session in the browser that goes to Microsoft and back. */
  async function connected() {
    const ada = acmeAdmin()
    const {done, approvalUrl} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const session = await signInAdminToPortal(ada)
    return {ada, workspaceId, session, connectApproval: approvalUrl!}
  }

  const start = (session: string, workspaceId: string, directoryId = ACME) =>
    portalApi(session, `/company-sign-in/${workspaceId}/directories/${directoryId}/intune`, {method: "POST"})

  /** From Settings to Microsoft's page, and its answer back to the Portal. */
  async function approveIntune(
    session: string,
    workspaceId: string,
    opts: {approve?: boolean; tamper?: (back: URL) => void; beforeCheck?: () => void; checkError?: string; tamperCheck?: (back: URL) => void} = {},
  ) {
    const started = await start(session, workspaceId)
    expect(started.status).toBe(200)
    const cookie = started.headers.get("set-cookie")!.split(";")[0]!
    expect(cookie.startsWith(`${CONNECT_COOKIE}=`)).toBe(true)
    const {approvalUrl} = (await started.json()) as {approvalUrl: string}
    const back = ms.adminConsent(approvalUrl, {approve: opts.approve !== false})
    opts.tamper?.(back)
    const answer = () => app.request(back.href, {headers: {cookie}})
    let answered = await answer()
    expect(answered.status).toBe(302)
    let to = new URL(answered.headers.get("location")!)
    // Approved: Microsoft is asked, without a page, whether it has the approval.
    if (to.pathname.endsWith("/authorize")) {
      opts.beforeCheck?.()
      const checked = ms.silentSignIn(to, {error: opts.checkError})
      opts.tamperCheck?.(checked)
      answered = await app.request(checked.href, {headers: {cookie: answered.headers.get("set-cookie")!.split(";")[0]!}})
      expect(answered.status).toBe(302)
      to = new URL(answered.headers.get("location")!)
    }
    return {approvalUrl: new URL(approvalUrl), to, answer}
  }

  const directory = async (session: string, workspaceId: string) =>
    ((await (await portalApi(session, `/company-sign-in/${workspaceId}`)).json()) as {directories: Array<Record<string, unknown>>}).directories[0]

  test("connecting never asks for it; an Owner whose company has Intune approves it alone", async () => {
    const {workspaceId, session, connectApproval} = await connected()
    expect(connectApproval.pathname).toBe(`/${ACME}/adminconsent`)
    expect(connectApproval.searchParams.has("scope")).toBe(false)
    // Not approved, and nothing asks for it: the connection is complete without it.
    expect(await directory(session, workspaceId)).toMatchObject({approved: true, newPermissions: [], intuneApproved: false})

    ms.intune.add(ACME)
    const {approvalUrl, to, answer} = await approveIntune(session, workspaceId)
    expect(approvalUrl.pathname).toBe(`/${ACME}/v2.0/adminconsent`)
    expect(approvalUrl.searchParams.get("scope")).toBe(INTUNE_SCOPE)
    // The redirect URI the app registration has already.
    expect(approvalUrl.searchParams.get("redirect_uri")).toBe(connectApproval.searchParams.get("redirect_uri"))
    expect(to.href).toBe(`${PORTAL_ORIGIN}/settings?workspace=${workspaceId}&tab=sign-in&intune=approved`)
    expect(await directory(session, workspaceId)).toMatchObject({approved: true, newPermissions: [], intuneApproved: true})
    const event = await WorkspaceAuditEventModel.findOne({workspaceId, action: "company_sign_in.intune_approved"}).lean()
    expect(event).toMatchObject({target: {workspaceId, directoryId: ACME}, after: {domain: "acme.test"}})
    // The answer is read once.
    expect(new URL((await answer()).headers.get("location")!).searchParams.get("error")).toBe("expired")
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId, action: "company_sign_in.intune_approved"})).toBe(1)
  })

  test("a reconnect drops it at Microsoft: Core checks, the connected page and Settings ask for it again, and approving it settles that", async () => {
    const {ada, workspaceId, session} = await connected()
    ms.intune.add(ACME)
    // Never approved: a reconnect asks for nothing and checks nothing.
    const plain = await connect(ada, {choice: {workspaceId}})
    expect(plain.checkUrl).toBeNull()
    expect(plain.done!.searchParams.has("intune")).toBe(false)
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: false, intuneNeedsApproval: false})

    await approveIntune(session, workspaceId)
    const again = await connect(ada, {choice: {workspaceId}})
    // The reconnect's own approval names no permission, so a directory without Intune's service is never asked for it.
    expect(again.approvalUrl!.searchParams.has("scope")).toBe(false)
    expect(again.checkUrl!.pathname).toBe(`/${ACME}/oauth2/v2.0/authorize`)
    expect(again.checkUrl!.searchParams.get("prompt")).toBe("none")
    expect(again.checkUrl!.searchParams.get("login_hint")).toBe("ada@acme.test")
    expect(again.done!.href).toBe(`${PORTAL_ORIGIN}/connect?connected=${workspaceId}&intune=again`)
    expect(await directory(session, workspaceId)).toMatchObject({approved: true, newPermissions: [], intuneApproved: false, intuneNeedsApproval: true})
    // It stays asked for through another reconnect, until it's approved.
    expect((await connect(ada, {choice: {workspaceId}})).done!.searchParams.get("intune")).toBe("again")
    expect((await approveIntune(session, workspaceId)).to.searchParams.get("intune")).toBe("approved")
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: true, intuneNeedsApproval: false})
  })

  test("after a reconnect, Microsoft still having it is approved, and an answer that doesn't say leaves it asked for", async () => {
    const {ada, workspaceId, session} = await connected()
    ms.intune.add(ACME)
    await approveIntune(session, workspaceId)
    const unsure = await connect(ada, {choice: {workspaceId}, checkError: "interaction_required"})
    expect(unsure.done!.searchParams.get("intune")).toBe("again")
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: false, intuneNeedsApproval: true})

    ms.intuneApproved.add(ACME)
    ms.keepsIntune.add(ACME)
    const kept = await connect(ada, {choice: {workspaceId}})
    expect(kept.done!.href).toBe(`${PORTAL_ORIGIN}/connect?connected=${workspaceId}`)
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: true, intuneNeedsApproval: false})
  })

  test("a reconnect Microsoft refused granted nothing, so the Intune approval stands", async () => {
    const {ada, workspaceId, session} = await connected()
    ms.intune.add(ACME)
    await approveIntune(session, workspaceId)
    const declined = await connect(ada, {choice: {workspaceId}, approve: false})
    expect(declined.checkUrl).toBeNull()
    expect(declined.done!.href).toBe(`${PORTAL_ORIGIN}/connect?connected=${workspaceId}`)
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: true, intuneNeedsApproval: false})
  })

  test("a directory that connects to another workspace after a disconnect is asked there, since the approval was the directory's", async () => {
    const {ada, workspaceId, session} = await connected()
    await addMentraOwner(workspaceId)
    ms.intune.add(ACME)
    await approveIntune(session, workspaceId)
    expect((await portalApi(session, `/company-sign-in/${workspaceId}/directories/${ACME}`, {method: "DELETE"})).status).toBe(200)
    const moved = await connect(ada, {choice: {newWorkspaceName: "Acme again"}})
    const other = moved.done!.searchParams.get("connected")!
    expect(other).not.toBe(workspaceId)
    expect(moved.done!.href).toBe(`${PORTAL_ORIGIN}/connect?connected=${other}&intune=again`)
    expect(await directory(await signInAdminToPortal(ada), other)).toMatchObject({intuneApproved: false, intuneNeedsApproval: true})
  })

  test("Check again, after an approval Microsoft's tokens didn't show yet, says so too", async () => {
    const {ada, workspaceId, session} = await connected()
    ms.intune.add(ACME)
    await approveIntune(session, workspaceId)
    ms.approvalLagging.add(ACME)
    const {browser, error} = await connect(ada, {choice: {workspaceId}})
    expect(error).toBe("approval_pending")
    ms.approvalLagging.clear()
    expect(await (await checkAgain(browser)).json()).toEqual({workspaceId, intuneNeedsApproval: true})
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: false, intuneNeedsApproval: true})
  })

  test("Core records what Microsoft has, not only what its approval page answered", async () => {
    const {workspaceId, session} = await connected()
    ms.intune.add(ACME)
    const redeemed = () => ms.tokenRequests.filter(request => request.grantType === "authorization_code").length
    const before = redeemed()
    // The page said yes, and Microsoft doesn't have the approval.
    const missing = await approveIntune(session, workspaceId, {beforeCheck: () => ms.intuneApproved.delete(ACME)})
    expect(missing.to.searchParams.get("intune")).toBe("unconfirmed")
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: false, intuneNeedsApproval: true})
    // An answer that doesn't settle it, or isn't this attempt's, changes nothing: the approval page's answer stands.
    for (const opts of [
      {checkError: "interaction_required"},
      {tamperCheck: (back: URL) => back.searchParams.set("state", "forged")},
      {checkError: "consent_required", tamperCheck: (back: URL) => back.searchParams.set("state", "forged")},
    ]) {
      expect((await approveIntune(session, workspaceId, opts)).to.searchParams.get("intune")).toBe("approved")
      expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: true, intuneNeedsApproval: false})
    }
    // Core asked, and redeemed no code: it never holds a token for Intune.
    expect(await CompanyConnectAttemptModel.countDocuments({step: "checking_intune"})).toBe(0)
    expect(redeemed()).toBe(before)
  })

  test("a company that has given up Intune stops being asked", async () => {
    const {ada, workspaceId, session} = await connected()
    ms.intune.add(ACME)
    await approveIntune(session, workspaceId)
    await connect(ada, {choice: {workspaceId}})
    ms.intune.delete(ACME)
    expect((await approveIntune(session, workspaceId)).to.searchParams.get("intune")).toBe("no_intune")
    expect(await directory(session, workspaceId)).toMatchObject({intuneApproved: false, intuneNeedsApproval: false})
  })

  test("without Intune, connecting works, and trying the Intune approval says why it can't and changes nothing", async () => {
    const {workspaceId, session} = await connected()
    const before = await CompanyConnectionModel.findOne({tid: ACME}).lean()
    const {to} = await approveIntune(session, workspaceId)
    expect(to.searchParams.get("intune")).toBe("no_intune")
    expect(to.searchParams.get("code")).toBe("AADSTS650052")
    expect(await CompanyConnectionModel.findOne({tid: ACME}).lean()).toEqual(before)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
  })

  test("a declined, forged or incomplete answer records nothing", async () => {
    const {workspaceId, session} = await connected()
    ms.intune.add(ACME)
    const outcome = async (opts: Parameters<typeof approveIntune>[2]) => (await approveIntune(session, workspaceId, opts)).to.searchParams.get("intune")
    expect(await outcome({approve: false})).toBe("declined")
    expect(await outcome({tamper: back => back.searchParams.set("state", "forged")})).toBe("expired")
    expect(await outcome({tamper: back => back.searchParams.delete("admin_consent")})).toBe("declined")
    expect(
      await outcome({
        approve: false,
        tamper: back => back.searchParams.set("error_description", "AADSTS90094: An administrator must approve this."),
      }),
    ).toBe("not_admin")
    // Only Microsoft saying that this service isn't there means "no Intune".
    for (const [description, expected] of [
      ["AADSTS65005: Mentra is requesting access to a resource Microsoft Mobile Application Management that isn't available in your organization Acme.", "no_intune"],
      ["AADSTS65005: The app requested consent to access resource Microsoft Mobile Application Management. This request failed because it doesn't match how the app was preconfigured during app registration.", "declined"],
      ["AADSTS650052: The app is trying to access a service '1fd5118e-2576-4263-8130-9503064c837a'(Azure Communication Services) that your organization 'x' lacks a service principal for.", "declined"],
      ["AADSTS500014: The service principal for resource '0a5f63c0-b750-4f38-a71c-4fc0d58b89e2' is disabled.", "declined"],
    ] as const) {
      const {to} = await approveIntune(session, workspaceId, {approve: false, tamper: back => back.searchParams.set("error_description", description)})
      expect(to.searchParams.get("intune")).toBe(expected)
      expect(to.searchParams.get("code")).toBe(description.slice(0, description.indexOf(":")))
    }
    await addMentraOwner(workspaceId)
    // Disconnected while the admin was at Microsoft: the approval isn't this workspace's any more.
    const started = await start(session, workspaceId)
    const {approvalUrl} = (await started.json()) as {approvalUrl: string}
    expect((await portalApi(session, `/company-sign-in/${workspaceId}/directories/${ACME}`, {method: "DELETE"})).status).toBe(200)
    const back = await app.request(ms.adminConsent(approvalUrl, {approve: true}).href, {headers: {cookie: started.headers.get("set-cookie")!.split(";")[0]!}})
    expect(new URL(back.headers.get("location")!).searchParams.get("intune")).toBe("expired")
    expect((await CompanyConnectionModel.findOne({tid: ACME}).lean())?.approvedPermissions).not.toContain(COMPANY_INTUNE_APPROVED_PERMISSION)
    expect(await WorkspaceAuditEventModel.countDocuments({action: "company_sign_in.intune_approved"})).toBe(0)
  })

  test("staging, prod, a Private Cloud and a local Core don't offer it, and its route answers 404", async () => {
    const {workspaceId, session} = await connected()
    const offered = async () => ((await (await portalApi(session, `/company-sign-in/${workspaceId}`)).json()) as {intuneOffered: boolean}).intuneOffered
    expect(await offered()).toBe(true)
    try {
      for (const environment of ["staging", "prod", "production", "local", undefined]) {
        if (environment === undefined) delete process.env.CLOUD_CORE_ENVIRONMENT
        else process.env.CLOUD_CORE_ENVIRONMENT = environment
        expect(await offered()).toBe(false)
        expect((await start(session, workspaceId)).status).toBe(404)
      }
    } finally {
      process.env.CLOUD_CORE_ENVIRONMENT = "dev"
    }
    expect(await CompanyConnectAttemptModel.countDocuments({step: "approving_intune"})).toBe(0)
  })

  test("only an Owner starts it, from the Portal, for a directory connected to the workspace; it never finishes a connect", async () => {
    const {workspaceId, session} = await connected()
    expect((await start(session, workspaceId, GLOBEX)).status).toBe(404)
    const crossOrigin = await app.request(`${PORTAL_ORIGIN}/api/portal/company-sign-in/${workspaceId}/directories/${ACME}/intune`, {
      method: "POST",
      headers: {cookie: session, origin: "https://evil.test"},
    })
    expect(crossOrigin.status).toBe(403)

    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const admin = await signInAdminToPortal(bob)
    const bobUser = await UserModel.findOne({tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"}, {$set: {role: "admin"}})
    expect((await start(admin, workspaceId)).status).toBe(403)

    // The attempt is no connect's: its cookie shows the connect page nothing, and checks and approves nothing.
    const cookie = (await start(session, workspaceId)).headers.get("set-cookie")!.split(";")[0]!
    expect((await app.request(`${PORTAL_ORIGIN}/api/portal/connect/attempt`, {headers: {cookie}})).status).toBe(204)
    for (const step of ["check", "approve"]) {
      const refused = await app.request(`${PORTAL_ORIGIN}/api/portal/connect/${step}`, {
        method: "POST",
        headers: {cookie, origin: PORTAL_ORIGIN, "content-type": "application/json"},
        body: JSON.stringify({workspaceId}),
      })
      expect(refused.status).toBe(404)
    }
  })
})

// --- removing a company person -------------------------------------------------------------

describe("removing a company person", () => {
  /** The workspace's revision, as the Portal reads it before a change. */
  async function revisionOf(cookie: string, workspaceId: string): Promise<number> {
    return ((await (await portalApi(cookie, `/workspaces/${workspaceId}`)).json()) as {authorizationRevision: number}).authorizationRevision
  }

  /** The admin removes the member with `mentraUserId` in the Portal (Members, Remove from workspace). */
  async function removeInPortal(cookie: string, workspaceId: string, mentraUserId: string) {
    const membership = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId, status: "active"}).lean()
    expect(membership).toBeTruthy()
    const removed = await portalApi(cookie, `/workspaces/${workspaceId}/members/${membership!.membershipId}`, {
      method: "DELETE",
      body: {expectedRevision: await revisionOf(cookie, workspaceId)},
    })
    expect(removed.status).toBe(204)
    return membership!.membershipId
  }

  const activeIn = (workspaceId: string, mentraUserId: string) =>
    WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId, status: "active"})

  /** The phone's `GET /api/client/workspaces/mine` with a Core token from the exchange. */
  async function phoneWorkspace(accessToken: string) {
    const mine = await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/mine`, {headers: {authorization: `Bearer ${accessToken}`}})
    expect(mine.status).toBe(200)
    return (await mine.json()) as {workspace: {workspaceId: string} | null; removedFrom?: {workspaceId: string; name: string} | null}
  }

  test("isn't added back by their next sign-in, on the web or on the phone, and is told why", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)

    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(1)

    // Members marks him as someone company sign-in adds, which the remove dialog says.
    const members = (await (await portalApi(admin, `/workspaces/${workspaceId}/members`)).json()) as {items: Array<{mentraUserId: string; companySignIn?: boolean}>}
    expect(members.items.find(m => m.mentraUserId === bobUser!.mentraUserId)?.companySignIn).toBe(true)

    const membershipId = await removeInPortal(admin, workspaceId, bobUser!.mentraUserId)
    expect(await CompanySignInRemovalModel.findOne({workspaceId}).lean()).toMatchObject({
      tenantId: `entra:${ACME}`,
      tenantUserId: bob.oid,
      mentraUserId: bobUser!.mentraUserId,
      membershipId,
    })
    const removal = await WorkspaceAuditEventModel.findOne({workspaceId, action: "membership.removed"}).lean()
    expect(removal?.after).toMatchObject({endedReason: "removed", companySignInBlocked: true})

    // The web: he signs in, and lands in no workspace, told why.
    const web = await signInAdminToPortal(bob)
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)
    const me = (await (await portalApi(web, "/me")).json()) as {removedFrom: Array<{workspaceId: string; name: string}>}
    expect(me.removedFrom).toEqual([{workspaceId, name: "Acme", removedAt: expect.any(String), left: false}])
    expect(((await (await portalApi(web, "/workspaces")).json()) as {items: unknown[]}).items).toEqual([])

    // The phone: the exchange signs him in, and adds nothing.
    const phone = await exchange(await ms.sessionToken(bob))
    expect(phone.status).toBe(200)
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)
    expect(await phoneWorkspace(phone.body.access_token!)).toEqual({workspace: null, removedFrom: {workspaceId, name: "Acme", removedAt: expect.any(String), left: false}})
    // Only the one removal, however often he signs in.
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: bobUser!.mentraUserId})).toBe(1)

    // The admin sees him on the removed list.
    const removed = (await (await portalApi(admin, `/workspaces/${workspaceId}/removed-members`)).json()) as {items: Array<Record<string, unknown>>}
    expect(removed.items).toEqual([
      {removalId: expect.stringMatching(/^csr_/), mentraUserId: bobUser!.mentraUserId, email: "bob@acme.test", name: "Bob", removedAt: expect.any(String), left: false},
    ])
    // A member can't read it.
    const carol: MsPerson = {tid: ACME, oid: randomUUID(), name: "Carol", email: "carol@acme.test"}
    const carolPortal = await signInAdminToPortal(carol)
    expect((await portalApi(carolPortal, `/workspaces/${workspaceId}/removed-members`)).status).toBe(403)
  })

  test("an invitation they accept lets them back in, and their sign-in keeps them there", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    await exchange(await ms.sessionToken(bob))
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    await removeInPortal(admin, workspaceId, bobUser!.mentraUserId)

    const invited = await portalApi(admin, `/workspaces/${workspaceId}/invitations`, {method: "POST", body: {email: "bob@acme.test", role: "member"}})
    expect(invited.status).toBe(201)
    const {invitationId} = (await invited.json()) as {invitationId: string}
    // An invitation sent isn't enough: his sign-in still adds nothing until he accepts it.
    const web = await signInAdminToPortal(bob)
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)
    const accepted = await portalApi(web, "/workspaces/invitations/accept", {method: "POST", body: {invitationId}})
    expect(accepted.status).toBe(200)
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(1)
    expect(await CompanySignInRemovalModel.countDocuments({workspaceId})).toBe(0)
    expect(((await (await portalApi(web, "/me")).json()) as {removedFrom: unknown[]}).removedFrom).toEqual([])

    // His next sign-in, on the phone, finds him a member, and no second membership is made.
    const phone = await exchange(await ms.sessionToken(bob))
    expect(phone.status).toBe(200)
    expect((await phoneWorkspace(phone.body.access_token!)).workspace?.workspaceId).toBe(workspaceId)
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(1)

    // Removed again, he is kept out again.
    await removeInPortal(admin, workspaceId, bobUser!.mentraUserId)
    await exchange(await ms.sessionToken(bob))
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)
  })

  test("Allow back: their next company sign-in adds them again", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)
    // Without a mailbox he can accept no invitation: Allow back is his way back.
    const noel: MsPerson = {tid: ACME, oid: randomUUID(), name: "Noel", username: "noel@acme.test"}
    await exchange(await ms.sessionToken(noel))
    const noelUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: noel.oid}).lean()
    await removeInPortal(admin, workspaceId, noelUser!.mentraUserId)
    await exchange(await ms.sessionToken(noel))
    expect(await activeIn(workspaceId, noelUser!.mentraUserId)).toBe(0)

    const [listed] = ((await (await portalApi(admin, `/workspaces/${workspaceId}/removed-members`)).json()) as {items: Array<{removalId: string; email: string | null}>}).items
    expect(listed!.email).toBe("noel@acme.test")
    const allowed = await portalApi(admin, `/workspaces/${workspaceId}/removed-members/${listed!.removalId}`, {method: "DELETE"})
    expect(allowed.status).toBe(204)
    expect(await CompanySignInRemovalModel.countDocuments({workspaceId})).toBe(0)
    expect((await WorkspaceAuditEventModel.findOne({workspaceId, action: "company_sign_in.allowed_back"}).lean())?.target).toMatchObject({
      mentraUserId: noelUser!.mentraUserId,
      email: "noel@acme.test",
    })
    // Once only: it is gone from the list.
    expect((await portalApi(admin, `/workspaces/${workspaceId}/removed-members/${listed!.removalId}`, {method: "DELETE"})).status).toBe(404)

    const phone = await exchange(await ms.sessionToken(noel))
    expect(phone.status).toBe(200)
    expect(await activeIn(workspaceId, noelUser!.mentraUserId)).toBe(1)
  })

  test("Members tells a Microsoft account from a Mentra account with the same email", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)
    const adaUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: ada.oid}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}
    // Bob joins by invitation with his Mentra account, then signs in with Microsoft: two accounts, one email.
    const mentraBob = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-bob"})
    const invited = await createInvitation(adaActor, workspaceId, {email: "bob@acme.test", role: "member"})
    await acceptInvitationById(
      {kind: "user", mentraUserId: mentraBob.mentraUserId, email: "bob@acme.test", emailVerified: true, isOrganizationAdmin: false},
      invited.invitationId,
    )
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
    const microsoftBob = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()

    const {items} = (await (await portalApi(admin, `/workspaces/${workspaceId}/members`)).json()) as {
      items: Array<{mentraUserId: string; email: string | null; signInProvider?: string | null}>
    }
    const bobs = items.filter(member => member.email === "bob@acme.test").map(member => [member.mentraUserId, member.signInProvider])
    expect(new Map(bobs as Array<[string, string | null]>)).toEqual(
      new Map([
        [mentraBob.mentraUserId, null],
        [microsoftBob!.mentraUserId, "microsoft"],
      ]),
    )
    expect(items.find(member => member.mentraUserId === adaUser!.mentraUserId)?.signInProvider).toBe("microsoft")
  })

  test("removing a member who joined by invitation with a Mentra account is as before", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)
    const adaUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: ada.oid}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser!.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false}
    const dana = await findOrCreateUser({tenantId: "mentra", tenantUserId: "supa-dana"})
    const danaActor = {kind: "user" as const, mentraUserId: dana.mentraUserId, email: "dana@example.com", emailVerified: true, isOrganizationAdmin: false}
    const first = await createInvitation(adaActor, workspaceId, {email: "dana@example.com", role: "member"})
    await acceptInvitationById(danaActor, first.invitationId)

    const members = (await (await portalApi(admin, `/workspaces/${workspaceId}/members`)).json()) as {items: Array<{mentraUserId: string; companySignIn?: boolean}>}
    expect(members.items.find(m => m.mentraUserId === dana.mentraUserId)?.companySignIn).toBe(false)

    await removeInPortal(admin, workspaceId, dana.mentraUserId)
    // Nothing is recorded and the audit event says nothing more: no sign-in would have added her back.
    expect(await CompanySignInRemovalModel.countDocuments({})).toBe(0)
    const removal = await WorkspaceAuditEventModel.findOne({workspaceId, action: "membership.removed"}).lean()
    expect(removal?.after).not.toHaveProperty("companySignInBlocked")
    // Invited again, she joins as before.
    const second = await createInvitation(adaActor, workspaceId, {email: "dana@example.com", role: "member"})
    await acceptInvitationById(danaActor, second.invitationId)
    expect(await activeIn(workspaceId, dana.mentraUserId)).toBe(1)

    // A company person removed alongside her is kept out without touching her membership.
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), email: "bob@acme.test"}
    await exchange(await ms.sessionToken(bob))
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    await removeInPortal(admin, workspaceId, bobUser!.mentraUserId)
    expect(await CompanySignInRemovalModel.countDocuments({})).toBe(1)
    expect(await activeIn(workspaceId, dana.mentraUserId)).toBe(1)
  })

  test("a removal racing a sign-in's placement never leaves the person in the workspace", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    const place = (session?: Parameters<typeof placeInWorkspace>[1]) =>
      placeInWorkspace(
        {
          workspaceId,
          mentraUserId: bobUser!.mentraUserId,
          email: "bob@acme.test",
          role: "member",
          unlessRemoved: {tenantId: `entra:${ACME}`, tenantUserId: bob.oid},
        },
        session,
      )

    // The removal commits while the sign-in's placement is open: the placement reads one snapshot, from before
    // the removal, and finds him still a member, so it adds nothing; once both commit he is out.
    const placed = await withTransaction(async session => {
      await WorkspaceModel.findOne({workspaceId}).session(session).lean()
      await removeInPortal(admin, workspaceId, bobUser!.mentraUserId)
      return place(session)
    })
    expect(placed).toBe("member")
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)

    // The removal commits after the sign-in started and before its placement (where the check used to run
    // apart from it): the placement reads the record and adds nothing.
    expect(await place()).toBe("removed")
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)

    // Allowed back, then removed while several sign-ins race it: whichever order they commit in, he ends out.
    const removedList = (await (await portalApi(admin, `/workspaces/${workspaceId}/removed-members`)).json()) as {items: Array<{removalId: string}>}
    const allowed = await portalApi(admin, `/workspaces/${workspaceId}/removed-members/${removedList.items[0]!.removalId}`, {method: "DELETE"})
    expect(allowed.status).toBe(204)
    expect(await place()).toBe("added")
    const token = await ms.sessionToken(bob)
    await Promise.all([removeInPortal(admin, workspaceId, bobUser!.mentraUserId), ...Array.from({length: 5}, () => exchange(token))])
    expect((await exchange(token)).status).toBe(200)
    expect(await activeIn(workspaceId, bobUser!.mentraUserId)).toBe(0)
    expect(await CompanySignInRemovalModel.countDocuments({workspaceId, mentraUserId: bobUser!.mentraUserId})).toBe(1)
  })
})

/** The admin signs in to the Portal with Microsoft (their directory is connected); the Portal's cookie header. */
async function signInAdminToPortal(admin: MsPerson): Promise<string> {
  const browser = new Browser(app)
  const login = await browser.request(`${PORTAL_ORIGIN}/api/portal/auth/login`)
  const step = await browser.follow(login.headers.get("location")!, location => location.pathname === "/login")
  if (!("stoppedAt" in step)) throw new Error("no sign-in page")
  const uid = step.stoppedAt.searchParams.get("interaction")!
  const toMicrosoft = await browser.request(`${OIDC_ISSUER}/interaction/${uid}/microsoft?email=${encodeURIComponent(admin.email ?? admin.username!)}`)
  const back = await browser.request(ms.signIn(new URL(toMicrosoft.headers.get("location")!), admin))
  const toPortal = await browser.follow(new URL(back.headers.get("location")!, OIDC_ISSUER).href, location => location.pathname === "/api/portal/auth/callback")
  if (!("stoppedAt" in toPortal)) throw new Error("no redirect to the portal")
  await browser.request(toPortal.stoppedAt)
  return `${PORTAL_COOKIE}=${browser.cookies(PORTAL_ORIGIN).get(PORTAL_COOKIE)!.value}`
}

// --- a company person deletes their Mentra data --------------------------------------------

describe("a company person leaves the workspace by themselves", () => {
  const authorized = (token: string) => ({authorization: `Bearer ${token}`})
  const leave = (token: string, workspaceId: string) =>
    app.request(`${PORTAL_ORIGIN}/api/client/workspaces/leave`, {
      method: "POST",
      headers: {...authorized(token), "content-type": "application/json"},
      body: JSON.stringify({workspaceId}),
    })
  const mine = async (token: string) =>
    (await (await app.request(`${PORTAL_ORIGIN}/api/client/workspaces/mine`, {headers: authorized(token)})).json()) as {
      workspace: {workspaceId: string; leavingKeepsOut?: boolean} | null
      removedFrom: {workspaceId: string; left?: boolean} | null
    }
  /** Ada's connected workspace, and Bob, a member of it, on his phone. */
  async function bobAtWork() {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const phone = await exchange(await ms.sessionToken(bob))
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    const active = () => WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: user!.mentraUserId, status: "active"})
    return {ada, bob, workspaceId, token: phone.body.access_token!, mentraUserId: user!.mentraUserId, active}
  }

  test("stays out through the phone's renewals and new sign-ins, is told they left, and an admin lets them back", async () => {
    const {ada, bob, workspaceId, token, mentraUserId, active} = await bobAtWork()
    // The phone can say before he leaves that signing in won't add him back.
    expect((await mine(token)).workspace).toMatchObject({workspaceId, leavingKeepsOut: true})
    expect((await leave(token, workspaceId)).status).toBe(204)

    // The hourly renewal, a new sign-in on the phone, and one on the web.
    expect((await exchange(await ms.sessionToken(bob, {auth_time: Math.floor(Date.now() / 1000) - 3600}))).status).toBe(200)
    const again = await exchange(await ms.sessionToken(bob))
    const web = await signInAdminToPortal(bob)
    expect(await active()).toBe(0)
    expect(await mine(again.body.access_token!)).toMatchObject({workspace: null, removedFrom: {workspaceId, left: true}})
    expect(((await (await portalApi(web, "/me")).json()) as {removedFrom: unknown[]}).removedFrom).toMatchObject([{workspaceId, left: true}])
    const event = await WorkspaceAuditEventModel.findOne({workspaceId, action: "membership.left"}).lean()
    expect(event?.after).toMatchObject({endedReason: "left", companySignInBlocked: true})

    const admin = await signInAdminToPortal(ada)
    const listed = ((await (await portalApi(admin, `/workspaces/${workspaceId}/removed-members`)).json()) as {items: Array<{removalId: string; mentraUserId: string; left?: boolean}>}).items
    expect(listed).toMatchObject([{mentraUserId, left: true}])
    expect((await portalApi(admin, `/workspaces/${workspaceId}/removed-members/${listed[0]!.removalId}`, {method: "DELETE"})).status).toBe(204)
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
    expect(await active()).toBe(1)
  })

  test("renewals landing in the same moment as leaving never put them back", async () => {
    const {ada, bob, workspaceId, token, active} = await bobAtWork()
    const admin = await signInAdminToPortal(ada)
    for (let round = 0; round < 20; round++) {
      const renewals = await Promise.all(Array.from({length: 8}, () => ms.sessionToken(bob, {auth_time: Math.floor(Date.now() / 1000) - 600})))
      const [left] = await Promise.all([
        leave(token, workspaceId),
        ...renewals.map(async (renewal, i) => {
          await Bun.sleep(i * i)
          return exchange(renewal)
        }),
      ])
      expect(left.status).toBe(204)
      expect(await active()).toBe(0)
      // Back in for the next round.
      const [removal] = ((await (await portalApi(admin, `/workspaces/${workspaceId}/removed-members`)).json()) as {items: Array<{removalId: string}>}).items
      expect((await portalApi(admin, `/workspaces/${workspaceId}/removed-members/${removal!.removalId}`, {method: "DELETE"})).status).toBe(204)
      expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
      expect(await active()).toBe(1)
    }
  }, 60_000)

  test("the only Owner of the connected workspace can't leave, and nothing keeps them out", async () => {
    const {ada, workspaceId} = await bobAtWork()
    const phone = await exchange(await ms.sessionToken(ada))
    const refused = await leave(phone.body.access_token!, workspaceId)
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as {error: string}).error).toBe("last_owner")
    expect(await CompanySignInRemovalModel.countDocuments({workspaceId})).toBe(0)
    expect((await mine(phone.body.access_token!)).workspace).toMatchObject({workspaceId})
  })

  test("someone who isn't from the workspace's directory leaves as before: nothing would add them back", async () => {
    const {workspaceId} = await bobAtWork()
    const {createSession} = await import("../packages/core/src/services/session.service")
    supabase.registerUser({sub: "supa-erin", email: "erin@example.test", emailConfirmed: true})
    const {access_token} = await createSession({subjectToken: await supabase.mint({sub: "supa-erin", aud: "authenticated", role: "authenticated"})})
    const erin = await UserModel.findOne({tenantId: "mentra", tenantUserId: "supa-erin"}).lean()
    await placeInWorkspace({workspaceId, mentraUserId: erin!.mentraUserId, email: "erin@example.test", role: "member"})
    expect((await mine(access_token)).workspace).toMatchObject({workspaceId, leavingKeepsOut: false})
    expect((await leave(access_token, workspaceId)).status).toBe(204)
    expect(await CompanySignInRemovalModel.countDocuments({workspaceId})).toBe(0)
    expect((await mine(access_token)).removedFrom).toBeNull()
  })
})

describe("a company person deletes their Mentra data", () => {
  /** The app's delete: the Core session, and a Microsoft token for the same person, asked for just now. */
  async function deleteData(accessToken: string, microsoftToken: string | undefined) {
    return app.request(`${PORTAL_ORIGIN}/api/account/delete/company`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "x-forwarded-for": `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
      },
      body: JSON.stringify(microsoftToken === undefined ? {} : {microsoftToken}),
    })
  }
  const phoneWorkspace = (accessToken: string) =>
    app.request(`${PORTAL_ORIGIN}/api/client/workspaces/mine`, {headers: {authorization: `Bearer ${accessToken}`}})

  /** A token from a sign-in the person made after deleting. Its `auth_time` is whole seconds, the deletion's time isn't. */
  const signedInAgain = (person: MsPerson) => ms.sessionToken(person, {auth_time: Math.floor(Date.now() / 1000) + 2})
  /** A token renewed silently just now, from the sign-in that confirmed the deletion: a phone's background renewal. */
  const renewed = (person: MsPerson) => ms.sessionToken(person, {auth_time: Math.floor(Date.now() / 1000) - 1})
  /** The person's accounts that aren't deleted, and those deleted that still hold a workspace. */
  const liveAccounts = (person: MsPerson) => UserModel.countDocuments({tenantId: `entra:${ACME}`, tenantUserId: person.oid, supportTelemetryDeletedAt: null})
  const newBob = (): MsPerson => ({tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"})

  test("a phone's silent renewal after the deletion makes no new account; signing in to Microsoft again does", async () => {
    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    const bob = newBob()
    const phone = await exchange(await ms.sessionToken(bob))
    const members = () => WorkspaceMembershipModel.countDocuments({workspaceId, status: "active"})
    const before = await members()
    expect((await deleteData(phone.body.access_token!, await ms.sessionToken(bob))).status).toBe(204)

    // This phone's renewal, another phone's from a sign-in days ago, and a token that doesn't say when.
    const now = Math.floor(Date.now() / 1000)
    for (const token of [await renewed(bob), await ms.sessionToken(bob, {auth_time: now - 5 * 86400}), await ms.sessionToken(bob, {auth_time: undefined})]) {
      const refused = await exchange(token)
      expect(refused.status).toBe(400)
      expect(refused.body.error).toBe("invalid_grant")
    }
    expect(await liveAccounts(bob)).toBe(0)
    expect(await members()).toBe(before - 1)
    // What Core keeps of it names nobody.
    const kept = await CompanyAccountDeletionModel.find({}).lean()
    expect(JSON.stringify(kept)).not.toContain(bob.oid)

    expect((await exchange(await signedInAgain(bob))).status).toBe(200)
    expect(await liveAccounts(bob)).toBe(1)
    // The account exists again, so an older sign-in's renewal is that account's session, as before.
    expect((await exchange(await renewed(bob))).status).toBe(200)
    expect(await liveAccounts(bob)).toBe(1)
  })

  test("signing in at a website after the deletion makes the new account: the person made that sign-in", async () => {
    await connect(acmeAdmin())
    const bob = newBob()
    const phone = await exchange(await ms.sessionToken(bob))
    expect((await deleteData(phone.body.access_token!, await ms.sessionToken(bob))).status).toBe(204)
    const person = {
      tid: ACME, oid: bob.oid!, issuer: `https://login.microsoftonline.com/${ACME}/v2.0`, email: bob.email!, emailVerified: true, name: "Bob", username: bob.email!,
      directoryRoles: [], issuedAt: null, authTime: null, expiresAt: null, jti: null,
    }
    await expect(signInFromDirectory(person)).rejects.toThrow("sign in again")
    expect((await signInFromDirectory(person, {atWebsite: true})).mentraUserId).toStartWith("mu_")
  })

  test("renewals landing in the same moment as the deletion: no new account, and no seat for the deleted one", async () => {
    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    for (let round = 0; round < 25; round++) {
      const bob = newBob()
      const phone = await exchange(await ms.sessionToken(bob))
      const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
      // Every other round Bob has no membership, so a renewal in flight would add one.
      if (round % 2) await WorkspaceMembershipModel.deleteMany({mentraUserId: user!.mentraUserId})
      const confirm = await ms.sessionToken(bob)
      const renewals = await Promise.all(Array.from({length: 10}, () => renewed(bob)))
      const [deleted] = await Promise.all([
        deleteData(phone.body.access_token!, confirm),
        ...renewals.map(async (token, i) => {
          await Bun.sleep(i * i * 2)
          return exchange(token)
        }),
      ])
      expect(deleted.status).toBe(204)
      expect(await liveAccounts(bob)).toBe(0)
      expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: user!.mentraUserId, status: "active"})).toBe(0)
      expect(await SigninIdentityModel.countDocuments({mentraUserId: user!.mentraUserId})).toBe(0)
    }
  }, 60_000)

  test("a sign-in in flight can't give a deleted account a membership", async () => {
    const {done} = await connect(acmeAdmin())
    const workspaceId = done!.searchParams.get("connected")!
    const bob = newBob()
    await exchange(await ms.sessionToken(bob))
    const user = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.deleteMany({mentraUserId: user!.mentraUserId})
    await UserModel.updateOne({mentraUserId: user!.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})
    await expect(placeInWorkspace({workspaceId, mentraUserId: user!.mentraUserId, email: null, role: "member"})).rejects.toThrow("account is deleted")
    expect(await WorkspaceMembershipModel.countDocuments({mentraUserId: user!.mentraUserId})).toBe(0)
  })

  test("their data goes, their Microsoft account stays theirs, and signing in again makes a new account", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const phone = await exchange(await ms.sessionToken(bob))
    expect(phone.status).toBe(200)
    const before = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()

    const deleted = await deleteData(phone.body.access_token!, await ms.sessionToken(bob))
    expect(deleted.status).toBe(204)
    // The account is deleted as a Mentra account is, and no longer keyed by Bob's object ID in his directory.
    const gone = await UserModel.findOne({mentraUserId: before!.mentraUserId}).lean()
    expect(gone?.supportTelemetryDeletedAt).toBeInstanceOf(Date)
    expect(gone?.accountDeletionCompletedAt).toBeInstanceOf(Date)
    expect(gone?.tenantUserId).toMatch(/^deleted_/)
    expect(await SigninIdentityModel.countDocuments({mentraUserId: before!.mentraUserId})).toBe(0)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: before!.mentraUserId, status: "active"})).toBe(0)
    expect(await WorkspaceAuditEventModel.countDocuments({action: "user.deleted", "target.mentraUserId": before!.mentraUserId})).toBe(1)
    // The session it was asked from is over.
    expect((await phoneWorkspace(phone.body.access_token!)).status).toBe(401)

    // Bob signs in with Microsoft again: a new, empty account, which his company's workspace adds as anyone.
    const again = await exchange(await signedInAgain(bob))
    expect(again.status).toBe(200)
    const after = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    expect(after!.mentraUserId).not.toBe(before!.mentraUserId)
    expect(after!.supportTelemetryDeletedAt ?? null).toBeNull()
    expect(await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: after!.mentraUserId, status: "active"}).lean()).toMatchObject({role: "member"})
  })

  test("someone an admin removed from the workspace stays out after deleting their data and signing in again", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const admin = await signInAdminToPortal(ada)
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const phone = await exchange(await ms.sessionToken(bob))
    const before = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    const membership = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: before!.mentraUserId, status: "active"}).lean()
    const revision = ((await (await portalApi(admin, `/workspaces/${workspaceId}`)).json()) as {authorizationRevision: number}).authorizationRevision
    const removed = await portalApi(admin, `/workspaces/${workspaceId}/members/${membership!.membershipId}`, {method: "DELETE", body: {expectedRevision: revision}})
    expect(removed.status).toBe(204)

    expect((await deleteData(phone.body.access_token!, await ms.sessionToken(bob))).status).toBe(204)
    // The removal is the workspace's: it stays, keyed by Bob in his directory.
    expect(await CompanySignInRemovalModel.countDocuments({workspaceId, tenantUserId: bob.oid})).toBe(1)

    const again = await exchange(await signedInAgain(bob))
    expect(again.status).toBe(200)
    const after = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    expect(after!.mentraUserId).not.toBe(before!.mentraUserId)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: after!.mentraUserId})).toBe(0)
    // The new account is told, as before, and an admin can still let him back.
    const mine = (await (await phoneWorkspace(again.body.access_token!)).json()) as {workspace: unknown; removedFrom: {workspaceId: string} | null}
    expect(mine).toMatchObject({workspace: null, removedFrom: {workspaceId}})
    const listed = ((await (await portalApi(admin, `/workspaces/${workspaceId}/removed-members`)).json()) as {items: Array<{removalId: string; mentraUserId: string}>}).items
    expect(listed.map(item => item.mentraUserId)).toEqual([after!.mentraUserId])
    expect((await portalApi(admin, `/workspaces/${workspaceId}/removed-members/${listed[0]!.removalId}`, {method: "DELETE"})).status).toBe(204)
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: after!.mentraUserId, status: "active"})).toBe(1)
  })

  test("the only Owner of a workspace with a connected directory hands it over first", async () => {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const phone = await exchange(await ms.sessionToken(ada))
    expect(phone.status).toBe(200)
    const adaUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: ada.oid}).lean()

    // Ada connected the directory and is its workspace's only Owner: deleting her would leave nobody to manage it.
    const refused = await deleteData(phone.body.access_token!, await ms.sessionToken(ada))
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as {error: string}).error).toBe("last_owner")
    expect((await UserModel.findOne({mentraUserId: adaUser!.mentraUserId}).lean())?.supportTelemetryDeletedAt ?? null).toBeNull()
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, mentraUserId: adaUser!.mentraUserId, status: "active", role: "owner"})).toBe(1)

    // Once someone else is an Owner too, she can.
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    expect((await exchange(await ms.sessionToken(bob))).status).toBe(200)
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"}, {$set: {role: "owner"}})
    expect((await deleteData(phone.body.access_token!, await ms.sessionToken(ada))).status).toBe(204)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId, status: "active", role: "owner"})).toBe(1)
  })

  /** A connected workspace whose Owners are Ada, who connected it, and Bob; each with a phone session. */
  async function twoOwners() {
    const ada = acmeAdmin()
    const {done} = await connect(ada)
    const workspaceId = done!.searchParams.get("connected")!
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const adaPhone = await exchange(await ms.sessionToken(ada))
    const bobPhone = await exchange(await ms.sessionToken(bob))
    const adaUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: ada.oid}).lean()
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    await WorkspaceMembershipModel.updateOne({workspaceId, mentraUserId: bobUser!.mentraUserId, status: "active"}, {$set: {role: "owner"}})
    return {ada, bob, workspaceId, adaPhone, bobPhone, adaUser: adaUser!, bobUser: bobUser!}
  }

  test("two last Owners deleting at once: one goes, the other stays the workspace's Owner", async () => {
    const {ada, bob, workspaceId, adaPhone, bobPhone} = await twoOwners()
    const statuses = (
      await Promise.all([
        deleteData(adaPhone.body.access_token!, await ms.sessionToken(ada)),
        deleteData(bobPhone.body.access_token!, await ms.sessionToken(bob)),
      ])
    ).map(r => r.status)
    expect(statuses.sort()).toEqual([204, 409])
    expect(await countActiveOwners(workspaceId)).toBe(1)
  })

  test("an Owner demoted while the other deletes: the workspace keeps an Owner", async () => {
    const {ada, workspaceId, adaPhone, adaUser, bobUser} = await twoOwners()
    const workspace = await WorkspaceModel.findOne({workspaceId}).lean()
    const bobMembership = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: bobUser.mentraUserId, status: "active"}).lean()
    const adaActor = {kind: "user" as const, mentraUserId: adaUser.mentraUserId, email: "ada@acme.test", emailVerified: true, isOrganizationAdmin: false, directoryId: ACME}
    await Promise.allSettled([
      deleteData(adaPhone.body.access_token!, await ms.sessionToken(ada)),
      changeRole(adaActor, workspaceId, bobMembership!.membershipId, "member", workspace!.authorizationRevision),
    ])
    expect(await countActiveOwners(workspaceId)).toBeGreaterThanOrEqual(1)
  })

  test("refused without a recent Microsoft sign-in of the same person, and for a Mentra account", async () => {
    await connect(acmeAdmin())
    const bob: MsPerson = {tid: ACME, oid: randomUUID(), name: "Bob", email: "bob@acme.test"}
    const carol: MsPerson = {tid: ACME, oid: randomUUID(), name: "Carol", email: "carol@acme.test"}
    const phone = await exchange(await ms.sessionToken(bob))
    const token = phone.body.access_token!
    const now = Math.floor(Date.now() / 1000)
    const refused = async (microsoftToken: string | undefined, status: number) => {
      const response = await deleteData(token, microsoftToken)
      expect(response.status).toBe(status)
      return ((await response.json()) as {error: string}).error
    }
    expect(await refused(undefined, 400)).toBe("invalid_request")
    expect(await refused("not-a-token", 400)).toBe("invalid_grant")
    // A token Microsoft issued 20 minutes ago (MSAL's cache) isn't a sign-in just now.
    expect(await refused(await ms.sessionToken(bob, {iat: now - 20 * 60, exp: now + 40 * 60}), 400)).toBe("invalid_grant")
    // A token renewed just now, but for a sign-in 20 minutes ago (`auth_time`).
    expect(await refused(await ms.sessionToken(bob, {auth_time: now - 20 * 60}), 400)).toBe("invalid_grant")
    // A fresh token that doesn't say when the person signed in proves no new sign-in.
    expect(await refused(await ms.sessionToken(bob, {auth_time: undefined}), 400)).toBe("invalid_grant")
    // Someone else's sign-in can't delete Bob.
    expect(await refused(await ms.sessionToken(carol), 403)).toBe("invalid_grant")
    const bobUser = await UserModel.findOne({tenantId: `entra:${ACME}`, tenantUserId: bob.oid}).lean()
    expect(bobUser?.supportTelemetryDeletedAt ?? null).toBeNull()
    expect((await phoneWorkspace(token)).status).toBe(200)

    // A Mentra account deletes with its emailed code, not here.
    const {createSession} = await import("../packages/core/src/services/session.service")
    supabase.registerUser({sub: "supa-dora", email: "dora@example.test", emailConfirmed: true})
    const mentra = await createSession({subjectToken: await supabase.mint({sub: "supa-dora", aud: "authenticated", role: "authenticated"})})
    const response = await deleteData(mentra.access_token, await ms.sessionToken(bob))
    expect(response.status).toBe(403)
    expect(((await response.json()) as {error: string}).error).toBe("unauthorized_client")
  })
})
