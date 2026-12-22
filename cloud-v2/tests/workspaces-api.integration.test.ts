/**
 * @fileoverview Public workspace and organization API integration tests.
 *
 * These drive the real Core app (`createApp`) over its routes, with the real
 * middleware, services, models and transactions against a local replica set.
 * One boundary is faked: the identity provider. A fake Supabase project
 * (`support/fake-idp.ts`) signs the access tokens people present as bearers
 * and answers Core's account lookups, so whether a person's email is verified
 * comes from their fake account's confirmation, as it does from GoTrue.
 * Memberships, invitations and credentials are real rows made through the API.
 *
 * The same handlers serve `/api/workspaces` (bearers) and
 * `/api/portal/workspaces` (the workspace portal's session cookie). Most cases
 * drive the first; one representative flow drives the second with portal
 * session cookies.
 *
 * Safety: the test connects through `localTestMongoUrl` (loopback only, random
 * database name, ignores `MONGO_URL`) and asserts the live connection is on
 * that database before any destructive call. The database is dropped in
 * `afterAll`, only if the check passed.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/workspaces-api.integration.test.ts`
 */

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test} from "bun:test"
import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo} from "../packages/core/src/connections/mongo.connection"
import {AccessCredentialModel} from "../packages/core/src/models/access-credential.model"
import {BrowserSessionModel} from "../packages/core/src/models/browser-session.model"
import {LicenseModel} from "../packages/core/src/models/license.model"
import {SigninIdentityModel} from "../packages/core/src/models/signin-identity.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {WorkspaceAuditCounterModel} from "../packages/core/src/models/workspace-audit-counter.model"
import {WorkspaceAuditEventModel} from "../packages/core/src/models/workspace-audit-event.model"
import {WorkspaceInvitationModel} from "../packages/core/src/models/workspace-invitation.model"
import {WorkspaceMembershipModel} from "../packages/core/src/models/workspace-membership.model"
import {WorkspaceModel} from "../packages/core/src/models/workspace.model"
import {createPortalSession} from "../packages/core/src/services/signin/browser-session.service"
import {resetIdpTokenCaches} from "../packages/core/src/services/signin/idp-tokens"
import {findOrCreateUser} from "../packages/core/src/services/user.service"
import {clearDeletionHold, setDeletionHold} from "../packages/core/src/services/workspaces/deletion-hold.service"
import {
  capabilitiesForRole,
  OPERATOR_KEY_SCOPES,
  ORGANIZATION_CAPABILITIES,
} from "../packages/workspace-contract/src/index"
import {installFakeIdp, type FakeIdp} from "./support/fake-idp"
import {membershipRow} from "./support/membership-row"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {nextHoldAsOf} from "./support/hold-as-of"
import {
  coreAccessToken,
  ADMIN_COOKIE,
  ADMIN_EMAIL,
  ADMIN_ORIGIN,
  applyEnv,
  HOSTED_ENV,
  PORTAL_COOKIE,
  PORTAL_ORIGIN,
  SUPABASE_ISSUER,
  SUPABASE_JWKS,
  SUPABASE_PROJECT,
  SUPABASE_SECRET,
} from "./support/signin-harness"

setDefaultTimeout(30_000)

const MODELS = [
  AccessCredentialModel,
  BrowserSessionModel,
  LicenseModel,
  SigninIdentityModel,
  UserModel,
  WorkspaceAuditCounterModel,
  WorkspaceAuditEventModel,
  WorkspaceInvitationModel,
  WorkspaceMembershipModel,
  WorkspaceModel,
] as const

const INVITE_PREFIX = "https://core.example.test/invite/"
/** Hosted Core with a fake Supabase project; `ADMIN_EMAIL` is the only Organization Admin. */
const TEST_ENV: Record<string, string | undefined> = {
  ...HOSTED_ENV,
  CLOUD_CORE_ADMIN_EMAILS: ADMIN_EMAIL,
  CLOUD_CORE_ADMIN_EMAIL_DOMAINS: undefined,
  CLOUD_CORE_CREDENTIAL_ENVIRONMENTS: undefined,
  CLOUD_CORE_ENVIRONMENT: undefined,
  CONSOLE2_URL: undefined,
  CLOUD_CORE_WORKSPACE_CREATION: undefined,
  CLOUD_CORE_WORKSPACE_INVITE_URL_TEMPLATE: `${INVITE_PREFIX}{token}`,
  RESEND_API_KEY: undefined,
}

let databaseUrl: string
// Set only once the live connection is confirmed to be our random database;
// every destructive call is gated on it.
let verified = false
let app: ReturnType<typeof createApp>
let idp: FakeIdp
let restoreEnv: () => void = () => {}

// --- Fixtures --------------------------------------------------------------

interface Person {
  sub: string
  email: string
  emailVerified: boolean
  /** An access token from the fake Supabase project, for `Authorization: Bearer`. */
  bearer: string
  mentraUserId: string
}

/** A portal session cookie, sent with the portal's own `Origin` on unsafe requests. */
interface Session {
  cookie: string
  origin: string
}

/**
 * A person with a Mentra account at the fake identity provider and a Core user, reachable with
 * `Bearer <person.bearer>`. Their email is verified unless `emailVerified` is false.
 */
async function person(key: string, options: {email?: string; emailVerified?: boolean} = {}): Promise<Person> {
  const sub = `supa-${key}`
  const email = options.email ?? `${key}@example.test`
  const emailVerified = options.emailVerified ?? true
  idp.registerUser({sub, email, emailConfirmed: emailVerified})
  const bearer = await coreAccessToken({sub, email, emailVerified})
  const {mentraUserId} = await findOrCreateUser({tenantId: "mentra", tenantUserId: sub})
  return {sub, email, emailVerified, bearer, mentraUserId}
}

/**
 * Set the name Core holds from `who`'s sign-ins through its provider (`signin_identities`), the row the member
 * list reads names from, and, when given, the email that sign-in carried. `person()` already records a
 * sign-in, with no name, as `coreAccessToken` does.
 */
async function signedInAs(who: Person, name: string | null, options: {email?: string} = {}) {
  const updated = await SigninIdentityModel.updateOne(
    {mentraUserId: who.mentraUserId},
    {$set: {name, ...(options.email ? {email: options.email} : {})}},
  )
  expect(updated.matchedCount).toBe(1)
}

/** Take `who`'s sign-in identity away, as it is for a person who has never signed in through Core's provider. */
async function neverSignedIn(who: Person) {
  await SigninIdentityModel.deleteOne({mentraUserId: who.mentraUserId})
}

/** A signed-in session of `who` on the workspace portal (`portal`) or the admin portal (`admin`). */
async function session(portal: "portal" | "admin", who: Person): Promise<Session> {
  const {cookieValue} = await createPortalSession(portal, {
    mentraUserId: who.mentraUserId,
    tenantId: "mentra",
    sourceId: "mentra",
    subject: who.sub,
    email: who.email,
    emailVerified: who.emailVerified,
    authTime: new Date(),
  })
  return portal === "portal"
    ? {cookie: `${PORTAL_COOKIE}=${cookieValue}`, origin: PORTAL_ORIGIN}
    : {cookie: `${ADMIN_COOKIE}=${cookieValue}`, origin: ADMIN_ORIGIN}
}

interface Reply {
  status: number
  headers: Headers
  json: any
  text: string
}

/**
 * One request through the real app. `as` is a person (their bearer), a raw bearer token, or a portal
 * session (its cookie); `raw` sends a body verbatim.
 */
async function call(
  method: string,
  path: string,
  opts: {as?: Person | Session | string; body?: unknown; raw?: string} = {},
): Promise<Reply> {
  const headers: Record<string, string> = {}
  const as = opts.as
  if (typeof as === "string") headers.authorization = `Bearer ${as}`
  else if (as && "bearer" in as) headers.authorization = `Bearer ${as.bearer}`
  else if (as) {
    headers.cookie = as.cookie
    if (method !== "GET" && method !== "HEAD") headers.origin = as.origin
  }
  let body: string | undefined
  if (opts.raw !== undefined) body = opts.raw
  else if (opts.body !== undefined) body = JSON.stringify(opts.body)
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await app.request(`http://localhost${path}`, {method, headers, body})
  const text = await response.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    // A non-JSON body (a router 404, say) shows up as a failed status assertion rather than a parse error.
  }
  return {status: response.status, headers: response.headers, text, json}
}

async function createWorkspace(owner: Person, name = "Acme") {
  const reply = await call("POST", "/api/workspaces", {as: owner, body: {name}})
  expect(reply.status).toBe(201)
  return reply.json as {workspaceId: string; authorizationRevision: number; membership: {membershipId: string}}
}

/**
 * A workspace made by a second person, in which `holder` also holds the owner role. One workspace per person goes
 * through the API, so `holder`'s second membership is legacy data and is written directly.
 */
let legacySeq = 0
async function otherWorkspaceOf(holder: Person, name: string) {
  const maker = await person(`maker-${legacySeq++}`)
  const created = await createWorkspace(maker, name)
  await WorkspaceMembershipModel.create(
    membershipRow({
      membershipId: `wm_legacy_${legacySeq++}`,
      workspaceId: created.workspaceId,
      mentraUserId: holder.mentraUserId,
      email: holder.email,
      role: "owner",
      status: "active",
      startedAt: new Date(),
    }),
  )
  return created
}

/** Invite `invitee` through the API and accept as them. Returns the new membership id. */
async function join(workspaceId: string, inviter: Person, invitee: Person, role: string) {
  const invited = await call("POST", `/api/workspaces/${workspaceId}/invitations`, {
    as: inviter,
    body: {email: invitee.email, role},
  })
  expect(invited.status).toBe(201)
  const token = (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)
  const accepted = await call("POST", "/api/workspaces/invitations/accept", {as: invitee, body: {token}})
  expect(accepted.status).toBe(200)
  return accepted.json.membershipId as string
}

async function revisionOf(workspaceId: string, as: Person | Session, base = "/api/workspaces"): Promise<number> {
  const reply = await call("GET", `${base}/${workspaceId}`, {as})
  expect(reply.status).toBe(200)
  return reply.json.authorizationRevision
}

/** A workspace with an owner, an admin, a developer and a plain member, all joined through invitations. */
async function newWorkspace() {
  const owner = await person("owner")
  const admin = await person("admin")
  const developer = await person("developer")
  const member = await person("member")
  const stranger = await person("stranger")
  const workspace = await createWorkspace(owner)
  const workspaceId = workspace.workspaceId
  const adminMembershipId = await join(workspaceId, owner, admin, "admin")
  const developerMembershipId = await join(workspaceId, owner, developer, "developer")
  const memberMembershipId = await join(workspaceId, owner, member, "member")
  return {
    workspaceId,
    owner,
    admin,
    developer,
    member,
    stranger,
    ownerMembershipId: workspace.membership.membershipId,
    adminMembershipId,
    developerMembershipId,
    memberMembershipId,
  }
}

/** An operator key (`mak_`) an Organization Admin created through the API. */
async function createOperatorKey(admin: Person, scopes: readonly string[] = ["organization.incidents.read"]) {
  const created = await call("POST", "/api/organization/credentials", {as: admin, body: {name: "ops", scopes}})
  expect(created.status).toBe(201)
  return created.json as {token: string; credential: {credentialId: string}}
}

// --- Lifecycle -------------------------------------------------------------

beforeAll(async () => {
  databaseUrl = localTestMongoUrl("workspaces-api")
  await connectMongo(databaseUrl)
  // `connectMongo` ignores a second connect, so a connection leaked by another
  // test file would silently win. Fail before touching any data in that case.
  assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
  verified = true
  // Startup migrations do not run here; the transactions need their collections and indexes.
  for (const model of MODELS) {
    await model.createCollection()
    await model.syncIndexes()
  }
  app = createApp({readinessChecks: []})
})

afterAll(async () => {
  if (verified && WorkspaceModel.db.readyState === 1) {
    assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
    await WorkspaceModel.db.dropDatabase()
  }
  await disconnectMongo()
})

beforeEach(async () => {
  restoreEnv = applyEnv(TEST_ENV)
  assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
  await Promise.all(MODELS.map(model => model.deleteMany({})))
  resetIdpTokenCaches()
  idp = await installFakeIdp({
    issuer: SUPABASE_ISSUER,
    jwksUrl: SUPABASE_JWKS,
    hs256Secret: SUPABASE_SECRET,
    projectUrl: SUPABASE_PROJECT,
  })
})

afterEach(() => {
  idp.restore()
  restoreEnv()
})

// --- The owner journey -----------------------------------------------------

describe("owner journey", () => {
  test("create, invite a developer, accept, the developer creates a credential, the admin revokes it", async () => {
    const owner = await person("owner")
    const admin = await person("admin")
    const developer = await person("developer")

    // Create. The creator owns it and gets the full owner capability set back.
    const created = await call("POST", "/api/workspaces", {as: owner, body: {name: "  Acme  "}})
    expect(created.status).toBe(201)
    expect(created.json).toMatchObject({
      name: "Acme",
      status: "active",
      authorizationRevision: 0,
      membership: {role: "owner"},
    })
    expect(created.json.capabilities).toContain("workspace.delete")
    const workspaceId: string = created.json.workspaceId

    // Invite the admin, then the developer.
    await join(workspaceId, owner, admin, "admin")
    const invited = await call("POST", `/api/workspaces/${workspaceId}/invitations`, {
      as: owner,
      body: {email: developer.email, role: "developer"},
    })
    expect(invited.status).toBe(201)
    expect(invited.headers.get("cache-control")).toBe("no-store")
    expect(Object.keys(invited.json).sort()).toEqual(["expiresAt", "inviteUrl", "invitationId"].sort())
    expect(invited.json.inviteUrl.startsWith(INVITE_PREFIX)).toBe(true)
    expect(Number.isNaN(Date.parse(invited.json.expiresAt))).toBe(false)
    const token = (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)

    // The invitee can see what the link is for before accepting it.
    // The token goes in the body, not the path, so request logs never record it.
    const peeked = await call("POST", "/api/workspaces/invitations/peek", {as: developer, body: {token}})
    expect(peeked.status).toBe(200)
    expect(peeked.headers.get("cache-control")).toBe("no-store")
    expect(peeked.json).toEqual({
      invitationId: invited.json.invitationId,
      workspaceId,
      workspaceName: "Acme",
      email: developer.email,
      role: "developer",
      invitedByEmail: owner.email,
      expiresAt: invited.json.expiresAt,
    })
    const inPath = await call("GET", `/api/workspaces/invitations/${token}`, {as: developer})
    expect(inPath.status).toBe(404)
    expect(inPath.text).not.toContain("Acme")

    // The invitation shows in the pending list until it is accepted, without any token material.
    const pending = await call("GET", `/api/workspaces/${workspaceId}/invitations`, {as: owner})
    expect(pending.status).toBe(200)
    expect(pending.json.items).toHaveLength(1)
    expect(Object.keys(pending.json.items[0]).sort()).toEqual(
      ["email", "expiresAt", "invitationId", "invitedByMembershipId", "role"].sort(),
    )
    expect(pending.text).not.toContain(token)

    const accepted = await call("POST", "/api/workspaces/invitations/accept", {as: developer, body: {token}})
    expect(accepted.status).toBe(200)
    expect(accepted.json.workspaceId).toBe(workspaceId)
    expect(accepted.json.membershipId).toMatch(/^wm_/)
    expect((await call("GET", `/api/workspaces/${workspaceId}/invitations`, {as: owner})).json.items).toEqual([])

    // The invitee now lists the workspace with their role.
    const listed = await call("GET", "/api/workspaces", {as: developer})
    expect(listed.status).toBe(200)
    expect(listed.json.items).toHaveLength(1)
    expect(listed.json.items[0]).toMatchObject({workspaceId, name: "Acme", membership: {role: "developer"}})
    expect(listed.json.items[0].capabilities).toContain("miniapps.credentials.create")
    expect(listed.json.items[0].capabilities).not.toContain("workspace.members.read")

    // The developer creates a credential; the secret is returned once, uncached.
    const credential = await call("POST", `/api/workspaces/${workspaceId}/credentials`, {
      as: developer,
      body: {name: "ci", access: ["read", "write"]},
    })
    expect(credential.status).toBe(201)
    expect(credential.headers.get("cache-control")).toBe("no-store")
    const secret: string = credential.json.token
    expect(secret).toMatch(/^msk_local_[0-9A-HJKMNP-TV-Z]{26}\.[A-Za-z0-9_-]{43}$/)
    expect(credential.json.credential).toMatchObject({
      prefix: "msk",
      name: "ci",
      workspaceId,
      scopes: ["read", "write"],
      createdByEmail: developer.email,
    })
    const credentialId: string = credential.json.credential.credentialId

    // Listing never carries the token or its hash.
    const credentials = await call("GET", `/api/workspaces/${workspaceId}/credentials`, {as: developer})
    expect(credentials.status).toBe(200)
    expect(credentials.json.items.map((item: any) => item.credentialId)).toEqual([credentialId])
    expect(credentials.text).not.toContain(secret)
    expect(credentials.text).not.toContain(secret.split(".")[1]!)
    expect(credentials.json.items[0]).not.toHaveProperty("token")
    expect(credentials.json.items[0]).not.toHaveProperty("hash")

    // The workspace admin revokes it.
    const revoked = await call("DELETE", `/api/workspaces/${workspaceId}/credentials/${credentialId}`, {as: admin})
    expect(revoked.status).toBe(204)
    expect(revoked.text).toBe("")
    expect((await call("GET", `/api/workspaces/${workspaceId}/credentials`, {as: developer})).json.items).toEqual([])
    // The revoked key no longer authenticates at all.
    expect((await call("GET", "/api/organization", {as: secret})).status).toBe(401)

    // The trail reads newest first and carries the whole journey.
    const audit = await call("GET", `/api/workspaces/${workspaceId}/audit`, {as: owner})
    expect(audit.status).toBe(200)
    const actions = audit.json.items.map((item: any) => item.action)
    expect(actions[0]).toBe("credential.revoked")
    expect(actions).toEqual(
      expect.arrayContaining(["workspace.created", "invitation.created", "invitation.accepted", "credential.created"]),
    )
    expect(audit.json.next).toBeNull()
  })
})

// --- Authentication and credential principals ------------------------------

describe("authentication", () => {
  test("every route refuses an unauthenticated request with 401", async () => {
    const {workspaceId} = await newWorkspace()
    const routes: Array<[string, string]> = [
      ["GET", "/api/workspaces"],
      ["POST", "/api/workspaces"],
      ["GET", `/api/workspaces/${workspaceId}`],
      ["GET", `/api/workspaces/${workspaceId}/members`],
      ["GET", `/api/workspaces/${workspaceId}/audit`],
      ["POST", "/api/workspaces/invitations/peek"],
      ["POST", "/api/workspaces/invitations/accept"],
      ["POST", "/api/workspaces/invitations/decline"],
      ["GET", "/api/portal/workspaces"],
      ["GET", "/api/organization"],
      ["GET", "/api/organization/workspaces"],
      ["POST", `/api/organization/workspaces/${workspaceId}/owners`],
      ["GET", "/api/organization/credentials"],
    ]
    for (const [method, path] of routes) {
      const reply = await call(method, path)
      expect({route: `${method} ${path}`, status: reply.status}).toEqual({route: `${method} ${path}`, status: 401})
      expect(reply.json.error).toBe("unauthorized")
    }

    // A write under a portal's route group without a bearer is a cookie request, so it must come from
    // the portal: from anywhere else it is refused before Core looks for a session.
    const fromPortal = await call("POST", "/api/portal/workspaces", {as: {cookie: "", origin: PORTAL_ORIGIN}})
    expect(fromPortal.status).toBe(401)
    const fromNowhere = await call("POST", "/api/portal/workspaces")
    expect(fromNowhere.status).toBe(403)
    expect(fromNowhere.json.error).toBe("forbidden")
    expect(await WorkspaceModel.countDocuments({})).toBe(1)
  })

  test("a malformed or unknown Core key, or a token Core's sign-in server did not sign, is 401", async () => {
    expect((await call("POST", "/api/workspaces", {as: "msk_local_notakey", body: {name: "X"}})).status).toBe(401)
    expect((await call("GET", "/api/workspaces", {as: "mak_local_notakey"})).status).toBe(401)
    const forged = await idp.mint({sub: "supa-forger", aud: "authenticated"}, {alg: "RS256", key: "attacker"})
    expect((await call("GET", "/api/workspaces", {as: forged})).status).toBe(401)
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
  })

  test("a Core access token from another environment's sign-in server is 401", async () => {
    const restore = applyEnv({CLOUD_CORE_OIDC_ISSUER: "https://account.staging.test"})
    const other = await coreAccessToken({sub: "supa-elsewhere", email: "elsewhere@example.test"})
    restore()
    expect((await call("GET", "/api/workspaces", {as: other})).status).toBe(401)
  })

  test("GET /api/organization is open to Core keys and reports what they may do", async () => {
    const {workspaceId, developer} = await newWorkspace()
    const workspaceKey: string = (
      await call("POST", `/api/workspaces/${workspaceId}/credentials`, {as: developer, body: {name: "ci"}})
    ).json.token
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const operatorKey = (await createOperatorKey(admin)).token

    const asWorkspaceKey = await call("GET", "/api/organization", {as: workspaceKey})
    expect(asWorkspaceKey.status).toBe(200)
    expect(asWorkspaceKey.json).toEqual({capabilities: [], workspaceCreation: {allowed: false, reason: "not_a_person"}})

    const asOperatorKey = await call("GET", "/api/organization", {as: operatorKey})
    expect(asOperatorKey.status).toBe(200)
    expect(asOperatorKey.json).toEqual({
      capabilities: ["organization.incidents.read"],
      workspaceCreation: {allowed: false, reason: "not_a_person"},
    })
  })

  test("a signed-in person sees their organization capabilities", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const other = await person("other")

    const asAdmin = await call("GET", "/api/organization", {as: admin})
    expect(asAdmin.status).toBe(200)
    expect(asAdmin.json).toEqual({
      capabilities: [...ORGANIZATION_CAPABILITIES],
      workspaceCreation: {allowed: true, reason: null},
    })
    expect(await call("GET", "/api/organization", {as: other})).toMatchObject({
      status: 200,
      json: {capabilities: []},
    })
  })

  test("an allowlisted address the identity provider has not verified is not an organization admin", async () => {
    const unverified = await person("org-admin", {email: ADMIN_EMAIL, emailVerified: false})

    expect((await call("GET", "/api/organization/workspaces", {as: unverified})).status).toBe(403)
    expect((await call("GET", "/api/organization", {as: unverified})).json.capabilities).toEqual([])
  })
})

// --- Core keys -------------------------------------------------------------

describe("Core keys", () => {
  /** A workspace with a pending invitation and a workspace key, and every workspace route with a body for it. */
  async function workspaceRoutes() {
    const ws = await newWorkspace()
    const id = ws.workspaceId
    const workspaceKey = (
      await call("POST", `/api/workspaces/${id}/credentials`, {as: ws.developer, body: {name: "ci"}})
    ).json as {token: string; credential: {credentialId: string}}
    const invitation = await call("POST", `/api/workspaces/${id}/invitations`, {
      as: ws.owner,
      body: {email: "hire@example.test", role: "member"},
    })
    expect(invitation.status).toBe(201)
    const token = (invitation.json.inviteUrl as string).slice(INVITE_PREFIX.length)
    const revision = await revisionOf(id, ws.owner)
    // The caller's own standing: a person's only, whatever a key holds.
    const personOnly: Array<[method: string, path: string, body?: unknown]> = [
      ["GET", "/api/workspaces"],
      ["POST", "/api/workspaces", {name: "Sneaky"}],
      ["POST", "/api/workspaces/ensure"],
      ["GET", "/api/workspaces/invitations/mine"],
      ["POST", "/api/workspaces/invitations/peek", {token}],
      ["POST", "/api/workspaces/invitations/accept", {token}],
      ["POST", "/api/workspaces/invitations/decline", {invitationId: invitation.json.invitationId}],
      ["POST", `/api/workspaces/${id}/leave`],
      // A key never creates a credential.
      ["POST", `/api/workspaces/${id}/credentials`, {name: "sneaky"}],
      // The workspace portal is for people.
      ["GET", "/api/portal/workspaces"],
      ["GET", `/api/portal/workspaces/${id}`],
    ]
    const administration: Array<[method: string, path: string, body?: unknown]> = [
      ["GET", `/api/workspaces/${id}`],
      ["PATCH", `/api/workspaces/${id}`, {name: "Sneaky", expectedRevision: revision}],
      ["PATCH", `/api/workspaces/${id}/member-policy`, {membersMayLeave: false, expectedRevision: revision}],
      ["DELETE", `/api/workspaces/${id}`, {confirmName: "Acme"}],
      ["GET", `/api/workspaces/${id}/members`],
      ["PATCH", `/api/workspaces/${id}/members/${ws.memberMembershipId}`, {role: "admin", expectedRevision: revision}],
      ["DELETE", `/api/workspaces/${id}/members/${ws.memberMembershipId}`, {expectedRevision: revision}],
      ["GET", `/api/workspaces/${id}/invitations`],
      ["POST", `/api/workspaces/${id}/invitations`, {email: "sneaky@example.test", role: "owner"}],
      ["DELETE", `/api/workspaces/${id}/invitations/${invitation.json.invitationId}`],
      ["GET", `/api/workspaces/${id}/credentials`],
      ["DELETE", `/api/workspaces/${id}/credentials/${workspaceKey.credential.credentialId}`],
      ["GET", `/api/workspaces/${id}/licenses`],
      ["PUT", `/api/workspaces/${id}/licenses/lic_missing/seats/${ws.memberMembershipId}`],
      ["DELETE", `/api/workspaces/${id}/licenses/lic_missing/seats/${ws.memberMembershipId}`],
      ["POST", `/api/workspaces/${id}/seat-assignments`, {assignments: []}],
      ["GET", `/api/workspaces/${id}/audit`],
      ["GET", `/api/admin/workspaces/${id}`],
    ]
    const snapshot = async () => ({
      workspaces: await WorkspaceModel.countDocuments({}),
      revision: await revisionOf(id, ws.owner),
      members: await WorkspaceMembershipModel.countDocuments({workspaceId: id, status: "active"}),
      invitations: await WorkspaceInvitationModel.countDocuments({workspaceId: id, status: "pending"}),
      liveKeys: await AccessCredentialModel.countDocuments({revokedAt: null}),
      events: await WorkspaceAuditEventModel.countDocuments({}),
    })
    return {ws, id, workspaceKey, personOnly, administration, snapshot}
  }

  async function expectRefused(label: string, key: string, routes: Array<[string, string, unknown?]>) {
    for (const [method, path, body] of routes) {
      const reply = await call(method, path, {as: key, body})
      const route = `${label}: ${method} ${path}`
      expect({route, status: reply.status}).toEqual({route, status: 403})
      expect(reply.json.error).toBe("forbidden")
    }
  }

  test("a workspace key gets 403 on every workspace route, and changes nothing", async () => {
    const {workspaceKey, personOnly, administration, snapshot} = await workspaceRoutes()
    const before = await snapshot()
    await expectRefused("workspace key", workspaceKey.token, [...personOnly, ...administration])
    expect(await snapshot()).toEqual(before)
  })

  test("an operator key without organization.workspaces.administer gets 403 on every workspace route, and changes nothing", async () => {
    const {personOnly, administration, snapshot} = await workspaceRoutes()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    // Every scope an operator key can carry but workspace administration.
    const operatorKey = await createOperatorKey(
      admin,
      OPERATOR_KEY_SCOPES.filter(scope => scope !== "organization.workspaces.administer"),
    )
    const before = await snapshot()
    await expectRefused("operator key", operatorKey.token, [...personOnly, ...administration])
    // Refused as a non-member, not as an unauthenticated or unknown caller.
    const detail = await call("GET", administration[0]![1], {as: operatorKey.token})
    expect(detail.json.reason).toBe("not_a_member")
    expect(await snapshot()).toEqual(before)
  })

  test("an operator key that administers workspaces is still refused what only a person does, and creates no key", async () => {
    const {personOnly, snapshot} = await workspaceRoutes()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const operatorKey = await createOperatorKey(admin, OPERATOR_KEY_SCOPES)
    const before = await snapshot()
    await expectRefused("operator key with every scope", operatorKey.token, personOnly)
    expect(await snapshot()).toEqual(before)
  })
})

describe("an operator key that administers workspaces", () => {
  async function administeringKey(name = "Sales tooling") {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const created = await call("POST", "/api/organization/credentials", {
      as: admin,
      body: {name, scopes: ["organization.workspaces.administer"]},
    })
    expect(created.status).toBe(201)
    return {admin, token: created.json.token as string, credentialId: created.json.credential.credentialId as string}
  }

  test("acts as an Owner in a workspace it is not a member of, and the audit log names the key and its creator", async () => {
    const ws = await newWorkspace()
    const id = ws.workspaceId
    const key = await administeringKey()

    const detail = await call("GET", `/api/workspaces/${id}`, {as: key.token})
    expect(detail.status).toBe(200)
    expect(detail.json.membership).toBeNull()
    expect(detail.json.organizationAdmin).toBe(true)
    expect([...detail.json.capabilities].sort()).toEqual([...capabilitiesForRole("owner")].sort())

    // The admin route group takes the key's bearer too.
    expect((await call("GET", `/api/admin/workspaces/${id}`, {as: key.token})).status).toBe(200)

    let revision = detail.json.authorizationRevision as number
    const renamed = await call("PATCH", `/api/workspaces/${id}`, {as: key.token, body: {name: "Acme Two", expectedRevision: revision}})
    expect(renamed.status).toBe(200)
    expect(renamed.json.name).toBe("Acme Two")
    revision = renamed.json.authorizationRevision

    // Owner-only transitions: promote a plain member straight to Owner.
    const members = await call("GET", `/api/workspaces/${id}/members`, {as: key.token})
    expect(members.status).toBe(200)
    expect(members.json.items).toHaveLength(4)
    const promoted = await call("PATCH", `/api/workspaces/${id}/members/${ws.memberMembershipId}`, {
      as: key.token,
      body: {role: "owner", expectedRevision: revision},
    })
    expect(promoted.status).toBe(200)
    revision = promoted.json.authorizationRevision
    const removed = await call("DELETE", `/api/workspaces/${id}/members/${ws.adminMembershipId}`, {
      as: key.token,
      body: {expectedRevision: revision},
    })
    expect(removed.status).toBe(204)

    // Invitations, any role.
    const invited = await call("POST", `/api/workspaces/${id}/invitations`, {
      as: key.token,
      body: {email: "new-owner@example.test", role: "owner"},
    })
    expect(invited.status).toBe(201)
    const pending = await call("GET", `/api/workspaces/${id}/invitations`, {as: key.token})
    expect(pending.json.items.map((item: any) => item.email)).toEqual(["new-owner@example.test"])
    expect(pending.json.items[0].invitedByMembershipId).toBeNull()
    expect((await call("DELETE", `/api/workspaces/${id}/invitations/${invited.json.invitationId}`, {as: key.token})).status).toBe(204)

    // Workspace keys: listed in full and revocable, never created.
    const workspaceKey = await call("POST", `/api/workspaces/${id}/credentials`, {as: ws.developer, body: {name: "ci"}})
    const keys = await call("GET", `/api/workspaces/${id}/credentials`, {as: key.token})
    expect(keys.json.items.map((item: any) => item.credentialId)).toEqual([workspaceKey.json.credential.credentialId])
    expect(
      (await call("DELETE", `/api/workspaces/${id}/credentials/${workspaceKey.json.credential.credentialId}`, {as: key.token})).status,
    ).toBe(204)
    expect((await call("POST", `/api/workspaces/${id}/credentials`, {as: key.token, body: {name: "mine"}})).status).toBe(403)

    expect((await call("GET", `/api/workspaces/${id}/licenses`, {as: key.token})).status).toBe(200)

    // The audit log names the key, by id and name, and the person who created it, on every event it caused.
    const audit = await call("GET", `/api/workspaces/${id}/audit?limit=50`, {as: key.token})
    expect(audit.status).toBe(200)
    const byKey = audit.json.items.filter((item: any) => item.actor.kind === "credential")
    expect(byKey.map((item: any) => item.action).sort()).toEqual(
      [
        "credential.revoked",
        "invitation.created",
        "invitation.revoked",
        "membership.removed",
        "membership.role_changed",
        "workspace.renamed",
      ].sort(),
    )
    for (const item of byKey) {
      expect(item.actor).toEqual({
        kind: "credential",
        email: ADMIN_EMAIL,
        credentialId: key.credentialId,
        credentialName: "Sales tooling",
        service: null,
      })
    }
    // The key never became a member.
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: id, status: "active", mentraUserId: null})).toBe(0)

    // And it deletes the workspace, as an Owner may.
    const deleted = await call("DELETE", `/api/workspaces/${id}`, {as: key.token, body: {confirmName: "Acme Two"}})
    expect(deleted.status).toBe(204)
  })

  test("an invitation it sends is accepted as usual, names no inviter, and is void once the key is revoked", async () => {
    const ws = await newWorkspace()
    const id = ws.workspaceId
    const key = await administeringKey()
    const invitee = await person("invitee")
    const late = await person("late")

    const send = async (email: string) => {
      const reply = await call("POST", `/api/workspaces/${id}/invitations`, {as: key.token, body: {email, role: "admin"}})
      expect(reply.status).toBe(201)
      return (reply.json.inviteUrl as string).slice(INVITE_PREFIX.length)
    }
    const first = await send(invitee.email)
    const second = await send(late.email)

    const peek = await call("POST", "/api/workspaces/invitations/peek", {as: invitee, body: {token: first}})
    expect(peek.status).toBe(200)
    expect(peek.json.invitedByEmail).toBeNull()
    expect(await WorkspaceInvitationModel.findOne({email: invitee.email}).lean()).toMatchObject({
      invitedByAuthority: "operator_key",
      invitedByCredentialId: key.credentialId,
      invitedByMentraUserId: null,
      invitedByEmail: null,
    })
    const accepted = await call("POST", "/api/workspaces/invitations/accept", {as: invitee, body: {token: first}})
    expect(accepted.status).toBe(200)

    // Revoking the key voids what it sent and has not been used.
    expect((await call("DELETE", `/api/organization/credentials/${key.credentialId}`, {as: key.admin})).status).toBe(204)
    expect((await call("POST", "/api/workspaces/invitations/peek", {as: late, body: {token: second}})).status).toBe(404)
    expect((await call("POST", "/api/workspaces/invitations/accept", {as: late, body: {token: second}})).status).not.toBe(200)
    expect((await call("GET", "/api/workspaces/invitations/mine", {as: late})).json.items).toEqual([])
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: id, mentraUserId: late.mentraUserId})).toBe(0)
  })
})

// --- Workspace creation policy ---------------------------------------------

describe("GET /api/organization: workspace creation", () => {
  test("a person with a verified email may create a workspace; an unverified one may not", async () => {
    const verifiedPerson = await person("verified")
    const unverifiedPerson = await person("unverified", {emailVerified: false})

    const allowed = await call("GET", "/api/organization", {as: verifiedPerson})
    expect(allowed.status).toBe(200)
    expect(allowed.json).toEqual({capabilities: [], workspaceCreation: {allowed: true, reason: null}})
    const unverified = await call("GET", "/api/organization", {as: unverifiedPerson})
    expect(unverified.json).toEqual({capabilities: [], workspaceCreation: {allowed: false, reason: "email_unverified"}})

    // The answer is what creating actually does.
    expect((await call("POST", "/api/workspaces", {as: verifiedPerson, body: {name: "Mine"}})).status).toBe(201)
    const refused = await call("POST", "/api/workspaces", {as: unverifiedPerson, body: {name: "Spam Inc"}})
    expect(refused.status).toBe(403)
    expect(refused.json.error).toBe("email_unverified")
  })

  test("under CLOUD_CORE_WORKSPACE_CREATION=organization-admins only Organization Admins may", async () => {
    process.env.CLOUD_CORE_WORKSPACE_CREATION = "organization-admins"
    const someone = await person("someone")
    const admin = await person("org-admin", {email: ADMIN_EMAIL})

    expect((await call("GET", "/api/organization", {as: someone})).json.workspaceCreation).toEqual({
      allowed: false,
      reason: "organization_admins_only",
    })
    expect((await call("GET", "/api/organization", {as: admin})).json.workspaceCreation).toEqual({
      allowed: true,
      reason: null,
    })
    expect((await call("POST", "/api/workspaces", {as: someone, body: {name: "Acme"}})).status).toBe(403)
    expect((await call("POST", "/api/workspaces", {as: admin, body: {name: "Acme"}})).status).toBe(201)
  })

  test("a Core key is not a person and may never create one", async () => {
    const owner = await person("owner")
    const {workspaceId} = await createWorkspace(owner)
    const workspaceKey: string = (
      await call("POST", `/api/workspaces/${workspaceId}/credentials`, {as: owner, body: {name: "ci"}})
    ).json.token
    const operatorKey = (await createOperatorKey(await person("org-admin", {email: ADMIN_EMAIL}))).token

    for (const key of [workspaceKey, operatorKey]) {
      expect((await call("GET", "/api/organization", {as: key})).json.workspaceCreation).toEqual({
        allowed: false,
        reason: "not_a_person",
      })
      expect((await call("POST", "/api/workspaces", {as: key, body: {name: "Keyed"}})).status).toBe(403)
    }
    expect(await WorkspaceModel.countDocuments({name: "Keyed"})).toBe(0)
  })
})

// --- Workspaces ------------------------------------------------------------

describe("workspaces", () => {
  test("a person whose email is not verified cannot create a workspace", async () => {
    const unverified = await person("unverified-creator", {emailVerified: false})

    const reply = await call("POST", "/api/workspaces", {as: unverified, body: {name: "Spam Inc"}})

    expect(reply.status).toBe(403)
    expect(reply.json.error).toBe("email_unverified")
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
  })

  test("creation validates the name", async () => {
    const owner = await person("owner")

    for (const body of [{}, {name: ""}, {name: "   "}, {name: 7}, {name: "x".repeat(81)}, {name: null}, []]) {
      const reply = await call("POST", "/api/workspaces", {as: owner, body})
      expect({body, status: reply.status}).toEqual({body, status: 400})
      expect(reply.json.error).toBe("invalid_request")
      expect(typeof reply.json.error_description).toBe("string")
    }
    expect((await call("POST", "/api/workspaces", {as: owner, raw: "{nope"})).status).toBe(400)
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
    expect((await call("POST", "/api/workspaces", {as: owner, body: {name: "x".repeat(80)}})).status).toBe(201)
  })

  test("creation can be limited to organization admins", async () => {
    process.env.CLOUD_CORE_WORKSPACE_CREATION = "organization-admins"
    const owner = await person("owner")
    const admin = await person("org-admin", {email: ADMIN_EMAIL})

    const refused = await call("POST", "/api/workspaces", {as: owner, body: {name: "Acme"}})
    expect(refused.status).toBe(403)
    expect(refused.json.error).toBe("forbidden")
    expect((await call("POST", "/api/workspaces", {as: admin, body: {name: "Acme"}})).status).toBe(201)
  })

  test("GET /:workspaceId returns the summary, the caller's membership and capabilities", async () => {
    const ws = await newWorkspace()

    const asDeveloper = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.developer})
    expect(asDeveloper.status).toBe(200)
    expect(asDeveloper.json).toMatchObject({
      workspaceId: ws.workspaceId,
      name: "Acme",
      status: "active",
      membership: {membershipId: ws.developerMembershipId, role: "developer"},
    })
    expect(asDeveloper.json.authorizationRevision).toBeGreaterThan(0)
    expect(asDeveloper.json.capabilities).toContain("miniapps.publish")
    expect(asDeveloper.json.capabilities).not.toContain("workspace.settings.manage")

    // An organization admin who is not a member acts as owner and has no membership of their own.
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const asOrgAdmin = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: admin})
    expect(asOrgAdmin.status).toBe(200)
    expect(asOrgAdmin.json.membership).toBeNull()
    expect(asOrgAdmin.json.capabilities).toContain("workspace.delete")
    // It says why, so a screen can name their role and where their powers come from.
    expect(asOrgAdmin.json.organizationAdmin).toBe(true)
    expect(asDeveloper.json.organizationAdmin).toBe(false)

    // An organization admin who joined as a Member: their membership says Member, their capabilities Owner.
    await join(ws.workspaceId, ws.owner, admin, "member")
    const asMemberAdmin = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: admin})
    expect(asMemberAdmin.json.membership).toMatchObject({role: "member"})
    expect(asMemberAdmin.json.capabilities).toContain("workspace.delete")
    expect(asMemberAdmin.json.organizationAdmin).toBe(true)
  })

  test("a non-member is 403 and an unknown workspace is 404", async () => {
    const ws = await newWorkspace()

    const nonMember = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.stranger})
    expect(nonMember.status).toBe(403)
    expect(nonMember.json.error).toBe("forbidden")
    const unknown = await call("GET", "/api/workspaces/ws_missing", {as: ws.owner})
    expect(unknown.status).toBe(404)
    expect(unknown.json.error).toBe("workspace_not_found")
  })

  test("GET /api/workspaces lists only the caller's workspaces", async () => {
    const ws = await newWorkspace()
    await createWorkspace(ws.stranger, "Elsewhere")

    const mine = await call("GET", "/api/workspaces", {as: ws.member})
    expect(mine.json.items.map((item: any) => item.workspaceId)).toEqual([ws.workspaceId])
    expect(await call("GET", "/api/workspaces", {as: await person("nobody")})).toMatchObject({
      status: 200,
      json: {items: []},
    })
  })

  describe("renaming", () => {
    test("an admin renames with the current revision and gets the new revision back", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.admin)

      const renamed = await call("PATCH", `/api/workspaces/${ws.workspaceId}`, {
        as: ws.admin,
        body: {name: " Beta ", expectedRevision: revision},
      })

      expect(renamed.status).toBe(200)
      expect(renamed.json).toMatchObject({
        workspaceId: ws.workspaceId,
        name: "Beta",
        authorizationRevision: revision + 1,
        membership: {role: "admin"},
      })
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner})).json.name).toBe("Beta")
    })

    test("a stale revision is 409 membership_changed", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.admin)

      const stale = await call("PATCH", `/api/workspaces/${ws.workspaceId}`, {
        as: ws.admin,
        body: {name: "Beta", expectedRevision: revision - 1},
      })

      expect(stale.status).toBe(409)
      expect(stale.json.error).toBe("membership_changed")
    })

    test("a developer cannot rename", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.developer)

      const reply = await call("PATCH", `/api/workspaces/${ws.workspaceId}`, {
        as: ws.developer,
        body: {name: "Beta", expectedRevision: revision},
      })

      expect(reply.status).toBe(403)
      expect(reply.json.error).toBe("forbidden")
    })

    test("the body is validated: expectedRevision must be a non-negative integer", async () => {
      const ws = await newWorkspace()
      const url = `/api/workspaces/${ws.workspaceId}`

      for (const expectedRevision of [undefined, -1, 1.5, "1", null, Number.MAX_VALUE * 2]) {
        const reply = await call("PATCH", url, {as: ws.admin, body: {name: "Beta", expectedRevision}})
        expect({expectedRevision, status: reply.status}).toEqual({expectedRevision, status: 400})
        expect(reply.json.error).toBe("invalid_request")
      }
      expect((await call("PATCH", url, {as: ws.admin, body: {expectedRevision: 0}})).status).toBe(400)
      expect((await call("PATCH", url, {as: ws.admin, body: {name: 5, expectedRevision: 0}})).status).toBe(400)
      expect((await call("PATCH", url, {as: ws.admin, raw: "[]"})).status).toBe(400)
      expect((await call("PATCH", url, {as: ws.admin, raw: ""})).status).toBe(400)
    })
  })

  describe("the member policy", () => {
    const ALLOWED = {membersMayLeave: true, membersMayJoinOthers: true, managedMembersMayOptOut: true}
    const policyUrl = (workspaceId: string) => `/api/workspaces/${workspaceId}/member-policy`

    test("everything is allowed until an Owner changes it; a change names only what it sets", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.owner)
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.member})).json.memberPolicy).toEqual(ALLOWED)

      const changed = await call("PATCH", policyUrl(ws.workspaceId), {
        as: ws.owner,
        body: {membersMayLeave: false, managedMembersMayOptOut: false, expectedRevision: revision},
      })
      expect(changed.status).toBe(200)
      expect(changed.json).toMatchObject({
        workspaceId: ws.workspaceId,
        authorizationRevision: revision + 1,
        memberPolicy: {membersMayLeave: false, membersMayJoinOthers: true, managedMembersMayOptOut: false},
      })

      const again = await call("PATCH", policyUrl(ws.workspaceId), {
        as: ws.owner,
        body: {membersMayLeave: true, expectedRevision: revision + 1},
      })
      expect(again.json.memberPolicy).toEqual({...ALLOWED, managedMembersMayOptOut: false})
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.member})).json.memberPolicy).toEqual({
        ...ALLOWED,
        managedMembersMayOptOut: false,
      })

      const audit = await call("GET", `/api/workspaces/${ws.workspaceId}/audit`, {as: ws.owner})
      const events = audit.json.items.filter((item: any) => item.action === "workspace.member_policy_changed")
      const pairs = events.map((item: any) => [item.before, item.after])
      expect(pairs).toHaveLength(2)
      expect(pairs).toContainEqual([
        {membersMayLeave: true, managedMembersMayOptOut: true},
        {membersMayLeave: false, managedMembersMayOptOut: false},
      ])
      expect(pairs).toContainEqual([{membersMayLeave: false}, {membersMayLeave: true}])
    })

    test("setting what is already so changes nothing: no new revision, no event", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.owner)
      const same = await call("PATCH", policyUrl(ws.workspaceId), {
        as: ws.owner,
        body: {membersMayJoinOthers: true, expectedRevision: revision},
      })
      expect(same.status).toBe(200)
      expect(same.json).toMatchObject({authorizationRevision: revision, memberPolicy: ALLOWED})
      expect(await WorkspaceAuditEventModel.countDocuments({action: "workspace.member_policy_changed"})).toBe(0)
    })

    test("only an Owner changes it: an Admin is 403", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.admin)
      const reply = await call("PATCH", policyUrl(ws.workspaceId), {
        as: ws.admin,
        body: {membersMayLeave: false, expectedRevision: revision},
      })
      expect(reply.status).toBe(403)
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.admin})).json.memberPolicy).toEqual(ALLOWED)
    })

    test("the body is validated, and a stale revision is 409 membership_changed", async () => {
      const ws = await newWorkspace()
      const revision = await revisionOf(ws.workspaceId, ws.owner)
      const url = policyUrl(ws.workspaceId)
      for (const body of [{expectedRevision: revision}, {membersMayLeave: "no", expectedRevision: revision}, {membersMayLeave: false}]) {
        const reply = await call("PATCH", url, {as: ws.owner, body})
        expect({body, status: reply.status}).toEqual({body, status: 400})
        expect(reply.json.error).toBe("invalid_request")
      }
      const stale = await call("PATCH", url, {as: ws.owner, body: {membersMayLeave: false, expectedRevision: revision - 1}})
      expect(stale.status).toBe(409)
      expect(stale.json.error).toBe("membership_changed")
    })

    test("while members may not leave, a member and an Admin are refused (403 leave_not_allowed) and an Owner is not", async () => {
      const ws = await newWorkspace()
      const coOwner = await person("co-owner")
      await join(ws.workspaceId, ws.owner, coOwner, "owner")
      const revision = await revisionOf(ws.workspaceId, ws.owner)
      await call("PATCH", policyUrl(ws.workspaceId), {as: ws.owner, body: {membersMayLeave: false, expectedRevision: revision}})

      for (const as of [ws.member, ws.admin]) {
        const refused = await call("POST", `/api/workspaces/${ws.workspaceId}/leave`, {as})
        expect(refused.status).toBe(403)
        expect(refused.json.error).toBe("leave_not_allowed")
      }
      expect((await call("POST", `/api/workspaces/${ws.workspaceId}/leave`, {as: coOwner})).status).toBe(204)
      // An Admin still removes a member: the policy is about what members do themselves.
      const removed = await call("DELETE", `/api/workspaces/${ws.workspaceId}/members/${ws.memberMembershipId}`, {
        as: ws.admin,
        body: {expectedRevision: await revisionOf(ws.workspaceId, ws.admin)},
      })
      expect(removed.status).toBe(204)
    })

    test("while members may not join others, a member cannot accept another workspace's invitation (403 join_not_allowed)", async () => {
      const ws = await newWorkspace()
      const elsewhere = await createWorkspace(ws.stranger, "Elsewhere")
      const revision = await revisionOf(ws.workspaceId, ws.owner)
      await call("PATCH", policyUrl(ws.workspaceId), {as: ws.owner, body: {membersMayJoinOthers: false, expectedRevision: revision}})
      const invitation = await call("POST", `/api/workspaces/${elsewhere.workspaceId}/invitations`, {
        as: ws.stranger,
        body: {email: ws.member.email, role: "member"},
      })
      expect(invitation.status).toBe(201)

      expect((await call("GET", "/api/workspaces/invitations/mine", {as: ws.member})).json.items).toEqual([])
      const refused = await call("POST", "/api/workspaces/invitations/accept", {
        as: ws.member,
        body: {invitationId: invitation.json.invitationId},
      })
      expect(refused.status).toBe(403)
      expect(refused.json.error).toBe("join_not_allowed")
      expect((await call("GET", "/api/workspaces", {as: ws.member})).json.items.map((item: any) => item.workspaceId)).toEqual([
        ws.workspaceId,
      ])
    })
  })

  describe("deleting", () => {
    test("the owner deletes the workspace without Core calling any other service", async () => {
      const ws = await newWorkspace()
      const outbound = spyOn(globalThis, "fetch")
      try {
        const reply = await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {
          as: ws.owner,
          body: {confirmName: "Acme"},
        })

        expect(reply.status).toBe(204)
        expect(reply.text).toBe("")
        // The owner's account was looked up (and cached) when they created the workspace.
        expect(outbound).not.toHaveBeenCalled()
      } finally {
        outbound.mockRestore()
      }
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner})).status).toBe(404)
      expect((await call("GET", "/api/workspaces", {as: ws.owner})).json.items).toEqual([])
      expect(await WorkspaceModel.findOne({workspaceId: ws.workspaceId}).lean()).toMatchObject({status: "deleted"})
      expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws.workspaceId, status: "active"})).toBe(0)
      expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws.workspaceId, action: "workspace.deleted"})).toBe(
        1,
      )
    })

    test("the confirmation name must match", async () => {
      const ws = await newWorkspace()

      const wrong = await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {
        as: ws.owner,
        body: {confirmName: "Not Acme"},
      })
      expect(wrong.status).toBe(400)
      expect(wrong.json.error).toBe("invalid_request")
      expect((await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner, body: {}})).status).toBe(400)
      expect((await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner})).status).toBe(400)
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner})).status).toBe(200)
    })

    test("only an owner (or an organization admin) can delete", async () => {
      const ws = await newWorkspace()

      const asAdmin = await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {
        as: ws.admin,
        body: {confirmName: "Acme"},
      })
      expect(asAdmin.status).toBe(403)

      const orgAdmin = await person("org-admin", {email: ADMIN_EMAIL})
      expect(
        (await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {as: orgAdmin, body: {confirmName: "Acme"}})).status,
      ).toBe(204)
    })

    test("a workspace a service holds is refused with 409 workspace_has_holds and the holds, on every route group, to an owner and an Organization Admin alike", async () => {
      const ws = await newWorkspace()
      await setDeletionHold("store", ws.workspaceId, {reason: "owns_miniapps", count: 3, asOf: nextHoldAsOf()})
      const orgAdmin = await person("org-admin", {email: ADMIN_EMAIL})
      const callers: Array<[string, Person | Session]> = [
        ["/api/workspaces", ws.owner],
        ["/api/workspaces", orgAdmin],
        ["/api/portal/workspaces", await session("portal", ws.owner)],
        ["/api/portal/workspaces", await session("portal", orgAdmin)],
        ["/api/admin/workspaces", await session("admin", orgAdmin)],
      ]

      for (const [base, as] of callers) {
        const reply = await call("DELETE", `${base}/${ws.workspaceId}`, {as, body: {confirmName: "Acme"}})
        expect({base, status: reply.status, body: reply.json}).toEqual({
          base,
          status: 409,
          body: {
            error: "workspace_has_holds",
            error_description: "This workspace still owns 3 miniapps. Delete them in the Developer Console first.",
            holds: [{service: "store", reason: "owns_miniapps", count: 3}],
          },
        })
      }
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner})).status).toBe(200)
      expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws.workspaceId, action: "workspace.deleted"})).toBe(0)

      // The Store clears its hold once the workspace owns no miniapp; then the delete goes through.
      await clearDeletionHold("store", ws.workspaceId, {asOf: nextHoldAsOf()})
      expect(
        (await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner, body: {confirmName: "Acme"}})).status,
      ).toBe(204)
    })

    test("someone who may not delete is refused as before, and learns nothing about the holds", async () => {
      const ws = await newWorkspace()
      await setDeletionHold("store", ws.workspaceId, {reason: "owns_miniapps", count: 3, asOf: nextHoldAsOf()})

      const reply = await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {as: ws.admin, body: {confirmName: "Acme"}})
      expect(reply.status).toBe(403)
      expect(reply.json.holds).toBeUndefined()
    })
  })

  test("GET /:workspaceId says what holds the workspace from deletion", async () => {
    const ws = await newWorkspace()
    const holdsSeenBy = async (as: Person) => (await call("GET", `/api/workspaces/${ws.workspaceId}`, {as})).json.deletionHolds

    expect(await holdsSeenBy(ws.owner)).toEqual([])
    await setDeletionHold("store", ws.workspaceId, {reason: "owns_miniapps", count: 2, asOf: nextHoldAsOf()})
    await setDeletionHold("fleet", ws.workspaceId, {reason: "manages_devices", asOf: nextHoldAsOf()})
    const expected = [
      {service: "fleet", reason: "manages_devices"},
      {service: "store", reason: "owns_miniapps", count: 2},
    ]
    expect(await holdsSeenBy(ws.owner)).toEqual(expected)
    expect(await holdsSeenBy(ws.developer)).toEqual(expected)
    // A rename answers the same detail, holds included.
    const renamed = await call("PATCH", `/api/workspaces/${ws.workspaceId}`, {
      as: ws.owner,
      body: {name: "Beta", expectedRevision: await revisionOf(ws.workspaceId, ws.owner)},
    })
    expect(renamed.json.deletionHolds).toEqual(expected)
    // A new workspace has none.
    expect((await createWorkspace(ws.stranger, "Fresh") as {deletionHolds?: unknown}).deletionHolds).toEqual([])
  })
})

// --- Members ---------------------------------------------------------------

describe("members", () => {
  test("an admin lists members with their membership ids, emails, roles and start times", async () => {
    const ws = await newWorkspace()

    const reply = await call("GET", `/api/workspaces/${ws.workspaceId}/members`, {as: ws.admin})

    expect(reply.status).toBe(200)
    const byId = new Map<string, any>(reply.json.items.map((item: any) => [item.membershipId, item]))
    expect(byId.size).toBe(4)
    expect(byId.get(ws.ownerMembershipId)).toMatchObject({
      mentraUserId: ws.owner.mentraUserId,
      email: ws.owner.email,
      role: "owner",
    })
    expect(byId.get(ws.adminMembershipId)).toMatchObject({mentraUserId: ws.admin.mentraUserId, role: "admin"})
    expect(byId.get(ws.developerMembershipId)).toMatchObject({email: ws.developer.email, role: "developer"})
    expect(byId.get(ws.memberMembershipId)).toMatchObject({email: ws.member.email, role: "member"})
    // Oldest first: the creator, then the invitees in the order they joined.
    expect(reply.json.items.map((item: any) => item.membershipId)).toEqual([
      ws.ownerMembershipId,
      ws.adminMembershipId,
      ws.developerMembershipId,
      ws.memberMembershipId,
    ])
    for (const item of reply.json.items) {
      expect(Object.keys(item).sort()).toEqual(["companySignIn", "email", "membershipId", "mentraUserId", "name", "pending", "role", "signInProvider", "startedAt"].sort())
      // Core has recorded no name for these test people, so Fleet would show their full email.
      expect(item.name).toBeNull()
      expect(item.pending).toBe(false)
      expect(item.signInProvider).toBeNull()
      expect(Number.isNaN(Date.parse(item.startedAt))).toBe(false)
    }
  })

  test("a member imported from the Store who has not signed in yet is listed as pending, with no user id", async () => {
    const ws = await newWorkspace()
    const startedAt = new Date("2026-01-05T10:00:00.000Z")
    await WorkspaceMembershipModel.create({
      membershipId: "wm_imported_pending",
      workspaceId: ws.workspaceId,
      mentraUserId: null,
      pendingWorkosUserId: "user_01PENDING",
      email: "dev@acme.example",
      role: "developer",
      roleHistory: [{role: "developer", from: startedAt, authorizationRevision: 0}],
      status: "active",
      startedAt,
    })

    for (const [base, as] of [
      ["/api/workspaces", ws.owner],
      ["/api/admin/workspaces", await session("admin", await person("orgadmin", {email: ADMIN_EMAIL}))],
    ] as const) {
      const reply = await call("GET", `${base}/${ws.workspaceId}/members`, {as})
      expect(reply.status).toBe(200)
      const pending = reply.json.items.find((item: any) => item.membershipId === "wm_imported_pending")
      // The WorkOS id is the Store's identifier, never shown. Nobody has signed in, so there is no name.
      expect(pending).toEqual({
        membershipId: "wm_imported_pending",
        mentraUserId: null,
        email: "dev@acme.example",
        // A person who has not signed in has no recorded name.
        name: null,
        role: "developer",
        startedAt: startedAt.toISOString(),
        pending: true,
        companySignIn: false,
        signInProvider: null,
      })
      expect(reply.json.items.filter((item: any) => item.pending)).toHaveLength(1)
    }
  })

  test("a member who signed in through Core's provider with a name has it; every other member has name null", async () => {
    const ws = await newWorkspace()
    // The owner and the member signed in with a name, the admin with none, the developer has not signed in at all.
    // The owner's sign-in carried another email than the one the membership was made for.
    await signedInAs(ws.owner, "Olivia Owner", {email: "olivia@personal.example"})
    await signedInAs(ws.admin, null)
    await signedInAs(ws.member, "Mel Member")
    await neverSignedIn(ws.developer)
    await WorkspaceMembershipModel.create({
      membershipId: "wm_name_pending",
      workspaceId: ws.workspaceId,
      mentraUserId: null,
      pendingWorkosUserId: "user_01NAMELESS",
      email: "waiting@acme.example",
      role: "developer",
      roleHistory: [{role: "developer", from: new Date("2026-01-05T10:00:00.000Z"), authorizationRevision: 0}],
      status: "active",
      startedAt: new Date("2026-01-05T10:00:00.000Z"),
    })

    const reply = await call("GET", `/api/workspaces/${ws.workspaceId}/members`, {as: ws.admin})

    expect(reply.status).toBe(200)
    const nameOf = new Map<string, unknown>(reply.json.items.map((item: any) => [item.membershipId, item.name]))
    expect(nameOf.get(ws.ownerMembershipId)).toBe("Olivia Owner")
    expect(nameOf.get(ws.memberMembershipId)).toBe("Mel Member")
    // Signed in without a name: null, not absent, not the email.
    expect(nameOf.get(ws.adminMembershipId)).toBeNull()
    // Never signed in through the provider.
    expect(nameOf.get(ws.developerMembershipId)).toBeNull()
    // Imported and unclaimed: no Core user to look up.
    expect(nameOf.get("wm_name_pending")).toBeNull()
    expect(nameOf.size).toBe(5)
    // The email stays what the membership holds, whatever the sign-in says.
    expect(ws.owner.email).not.toBe("olivia@personal.example")
    expect(reply.json.items.find((item: any) => item.membershipId === ws.ownerMembershipId).email).toBe(ws.owner.email)
  })

  test("a list of 50 members reads signin_identities once", async () => {
    const ws = await newWorkspace()
    await signedInAs(ws.owner, "Olivia Owner")
    // The owner, an admin, a developer and a member are 4; forty-six more, written directly, make 50.
    const startedAt = new Date("2026-02-01T10:00:00.000Z")
    const roster = Array.from({length: 46}, (_, index) => `mu_roster_${String(index).padStart(2, "0")}`)
    await WorkspaceMembershipModel.insertMany(
      roster.map((mentraUserId, index) => ({
        membershipId: `wm_roster_${String(index).padStart(2, "0")}`,
        workspaceId: ws.workspaceId,
        mentraUserId,
        email: `${mentraUserId}@acme.example`,
        role: "member",
        roleHistory: [{role: "member", from: startedAt, authorizationRevision: 0}],
        status: "active",
        startedAt: new Date(startedAt.getTime() + index),
      })),
    )
    await SigninIdentityModel.insertMany(
      roster.slice(0, 40).map(mentraUserId => ({
        mentraUserId,
        tenantId: "mentra",
        sourceId: "mentra",
        subject: `supa-${mentraUserId}`,
        email: `${mentraUserId}@acme.example`,
        emailVerified: true,
        name: `Person ${mentraUserId}`,
        signedInAt: startedAt,
      })),
    )
    const many = spyOn(SigninIdentityModel, "find")
    const one = spyOn(SigninIdentityModel, "findOne")
    try {
      const reply = await call("GET", `/api/workspaces/${ws.workspaceId}/members`, {as: ws.owner})

      expect(reply.status).toBe(200)
      expect(reply.json.items).toHaveLength(50)
      // One read for the whole list, not one per row; it asks for exactly the 50 people on the page. The only
      // single-row lookup is the sign-in check on the caller's own bearer token, never a member of the list.
      for (const lookup of one.mock.calls) {
        expect((lookup[0] as {mentraUserId: string}).mentraUserId).toBe(ws.owner.mentraUserId)
      }
      expect(many).toHaveBeenCalledTimes(1)
      const filter = many.mock.calls[0]![0] as {mentraUserId: {$in: string[]}}
      expect(new Set(filter.mentraUserId.$in).size).toBe(50)
      expect(filter.mentraUserId.$in).toContain(ws.owner.mentraUserId)
      expect(filter.mentraUserId.$in).toContain("mu_roster_45")
      const nameOf = new Map<string, unknown>(reply.json.items.map((item: any) => [item.mentraUserId, item.name]))
      expect(nameOf.get("mu_roster_07")).toBe("Person mu_roster_07")
      expect(nameOf.get("mu_roster_39")).toBe("Person mu_roster_39")
      expect(nameOf.get("mu_roster_40")).toBeNull()
      expect(nameOf.get(ws.owner.mentraUserId)).toBe("Olivia Owner")
    } finally {
      many.mockRestore()
      one.mockRestore()
    }
  })

  test("the admin API's member list carries the same names", async () => {
    const ws = await newWorkspace()
    await signedInAs(ws.owner, "Olivia Owner")
    await signedInAs(ws.developer, "Dev Eloper")
    const orgAdmin = await person("orgadmin", {email: ADMIN_EMAIL})

    const fromWorkspace = await call("GET", `/api/workspaces/${ws.workspaceId}/members`, {as: ws.owner})
    const fromAdmin = await call("GET", `/api/admin/workspaces/${ws.workspaceId}/members`, {
      as: await session("admin", orgAdmin),
    })

    expect(fromAdmin.status).toBe(200)
    expect(fromAdmin.json).toEqual(fromWorkspace.json)
    const nameOf = new Map<string, unknown>(fromAdmin.json.items.map((item: any) => [item.membershipId, item.name]))
    expect(nameOf.get(ws.ownerMembershipId)).toBe("Olivia Owner")
    expect(nameOf.get(ws.developerMembershipId)).toBe("Dev Eloper")
    expect(nameOf.get(ws.adminMembershipId)).toBeNull()
  })

  test("a developer or a plain member gets 403", async () => {
    const ws = await newWorkspace()

    for (const caller of [ws.developer, ws.member, ws.stranger]) {
      const reply = await call("GET", `/api/workspaces/${ws.workspaceId}/members`, {as: caller})
      expect(reply.status).toBe(403)
      expect(reply.json.error).toBe("forbidden")
    }
  })

  test("an owner changes a role with the current revision; a stale revision is 409", async () => {
    const ws = await newWorkspace()
    const revision = await revisionOf(ws.workspaceId, ws.owner)
    const url = `/api/workspaces/${ws.workspaceId}/members/${ws.memberMembershipId}`

    const stale = await call("PATCH", url, {as: ws.owner, body: {role: "developer", expectedRevision: revision - 1}})
    expect(stale.status).toBe(409)
    expect(stale.json.error).toBe("membership_changed")

    const changed = await call("PATCH", url, {as: ws.owner, body: {role: "developer", expectedRevision: revision}})
    expect(changed.status).toBe(200)
    expect(changed.json).toMatchObject({workspaceId: ws.workspaceId, authorizationRevision: revision + 1})
    const members = await call("GET", `/api/workspaces/${ws.workspaceId}/members`, {as: ws.owner})
    expect(members.json.items.find((item: any) => item.membershipId === ws.memberMembershipId).role).toBe("developer")
  })

  test("the service enforces the role rules: an admin cannot promote to admin, a member cannot manage", async () => {
    const ws = await newWorkspace()
    const revision = await revisionOf(ws.workspaceId, ws.admin)
    const url = `/api/workspaces/${ws.workspaceId}/members/${ws.memberMembershipId}`

    const adminPromotes = await call("PATCH", url, {as: ws.admin, body: {role: "admin", expectedRevision: revision}})
    expect(adminPromotes.status).toBe(403)
    expect(adminPromotes.json.error).toBe("forbidden")
    const memberTries = await call("PATCH", url, {as: ws.member, body: {role: "admin", expectedRevision: revision}})
    expect(memberTries.status).toBe(403)
    // A stranger fails at the route's membership gate.
    expect(
      (await call("PATCH", url, {as: ws.stranger, body: {role: "admin", expectedRevision: revision}})).status,
    ).toBe(403)
    const adminDemotes = await call("PATCH", url, {as: ws.admin, body: {role: "developer", expectedRevision: revision}})
    expect(adminDemotes.status).toBe(200)
  })

  test("the role and the revision are validated", async () => {
    const ws = await newWorkspace()
    const revision = await revisionOf(ws.workspaceId, ws.owner)
    const url = `/api/workspaces/${ws.workspaceId}/members/${ws.memberMembershipId}`

    const badRole = await call("PATCH", url, {as: ws.owner, body: {role: "superuser", expectedRevision: revision}})
    expect(badRole.status).toBe(400)
    expect(badRole.json.error).toBe("invalid_role")
    expect((await call("PATCH", url, {as: ws.owner, body: {expectedRevision: revision}})).status).toBe(400)
    expect((await call("PATCH", url, {as: ws.owner, body: {role: ["owner"], expectedRevision: revision}})).status).toBe(
      400,
    )
    expect((await call("PATCH", url, {as: ws.owner, body: {role: "member"}})).status).toBe(400)
    expect((await call("PATCH", url, {as: ws.owner, body: {role: "member", expectedRevision: -3}})).status).toBe(400)
  })

  test("removing a member ends their membership; the last owner cannot be removed", async () => {
    const ws = await newWorkspace()
    const revision = await revisionOf(ws.workspaceId, ws.admin)
    const base = `/api/workspaces/${ws.workspaceId}/members`

    expect((await call("DELETE", `${base}/${ws.memberMembershipId}`, {as: ws.admin})).status).toBe(400)
    const removed = await call("DELETE", `${base}/${ws.memberMembershipId}`, {
      as: ws.admin,
      body: {expectedRevision: revision},
    })
    expect(removed.status).toBe(204)
    expect(removed.text).toBe("")
    expect((await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.member})).status).toBe(403)

    const lastOwner = await call("DELETE", `${base}/${ws.ownerMembershipId}`, {
      as: ws.owner,
      body: {expectedRevision: await revisionOf(ws.workspaceId, ws.owner)},
    })
    expect(lastOwner.status).toBe(409)
    expect(lastOwner.json.error).toBe("last_owner")
    const unknown = await call("DELETE", `${base}/wm_missing`, {
      as: ws.admin,
      body: {expectedRevision: await revisionOf(ws.workspaceId, ws.admin)},
    })
    expect(unknown.status).toBe(404)
    expect(unknown.json.error).toBe("not_found")
  })

  test("a membership of another workspace is 404 through this workspace's URL, even for someone who owns both", async () => {
    const ws = await newWorkspace()
    const other = await otherWorkspaceOf(ws.owner, "Other")
    const stranded = await person("other-member")
    const strandedMembershipId = await join(other.workspaceId, ws.owner, stranded, "member")
    const revisionHere = await revisionOf(ws.workspaceId, ws.owner)
    const revisionThere = await revisionOf(other.workspaceId, ws.owner)
    const here = `/api/workspaces/${ws.workspaceId}/members/${strandedMembershipId}`

    const promoted = await call("PATCH", here, {
      as: ws.owner,
      body: {role: "developer", expectedRevision: revisionHere},
    })
    expect(promoted.status).toBe(404)
    expect(promoted.json.error).toBe("not_found")
    const removed = await call("DELETE", here, {as: ws.owner, body: {expectedRevision: revisionHere}})
    expect(removed.status).toBe(404)
    expect(removed.json.error).toBe("not_found")

    // Nothing moved: not the member's role or status, nor either workspace's revision.
    const members = await call("GET", `/api/workspaces/${other.workspaceId}/members`, {as: ws.owner})
    expect(members.json.items.find((item: any) => item.membershipId === strandedMembershipId)).toMatchObject({
      role: "member",
      mentraUserId: stranded.mentraUserId,
    })
    expect(await revisionOf(ws.workspaceId, ws.owner)).toBe(revisionHere)
    expect(await revisionOf(other.workspaceId, ws.owner)).toBe(revisionThere)
    // Through its own workspace the same call works, so the 404 above was the scoping.
    const own = await call("PATCH", `/api/workspaces/${other.workspaceId}/members/${strandedMembershipId}`, {
      as: ws.owner,
      body: {role: "developer", expectedRevision: revisionThere},
    })
    expect(own.status).toBe(200)
  })

  test("a member leaves; the last owner cannot; a non-member is 403", async () => {
    const ws = await newWorkspace()

    const left = await call("POST", `/api/workspaces/${ws.workspaceId}/leave`, {as: ws.member})
    expect(left.status).toBe(204)
    expect((await call("GET", "/api/workspaces", {as: ws.member})).json.items).toEqual([])

    const lastOwner = await call("POST", `/api/workspaces/${ws.workspaceId}/leave`, {as: ws.owner})
    expect(lastOwner.status).toBe(409)
    expect(lastOwner.json.error).toBe("last_owner")
    expect((await call("POST", `/api/workspaces/${ws.workspaceId}/leave`, {as: ws.stranger})).status).toBe(403)
  })
})

// --- Invitations -----------------------------------------------------------

describe("invitations", () => {
  test("an admin whose email is not verified cannot invite", async () => {
    const ws = await newWorkspace()
    // The account's address lost its confirmation; Core records it at the admin's next sign-in.
    const unverified = await coreAccessToken({sub: ws.admin.sub, email: ws.admin.email, emailVerified: false})

    const reply = await call("POST", `/api/workspaces/${ws.workspaceId}/invitations`, {
      as: unverified,
      body: {email: "someone@example.test", role: "developer"},
    })

    expect(reply.status).toBe(403)
    expect(reply.json.error).toBe("email_unverified")
    expect(await WorkspaceInvitationModel.countDocuments({email: "someone@example.test"})).toBe(0)
  })

  test("an admin lists, invites and revokes; a developer cannot", async () => {
    const ws = await newWorkspace()
    const base = `/api/workspaces/${ws.workspaceId}/invitations`

    const created = await call("POST", base, {as: ws.admin, body: {email: "New.Hire@Example.test", role: "member"}})
    expect(created.status).toBe(201)
    const listed = await call("GET", base, {as: ws.admin})
    expect(listed.json.items).toHaveLength(1)
    expect(listed.json.items[0]).toMatchObject({
      invitationId: created.json.invitationId,
      email: "new.hire@example.test",
      role: "member",
    })

    expect((await call("GET", base, {as: ws.developer})).status).toBe(403)
    expect((await call("POST", base, {as: ws.developer, body: {email: "x@example.test", role: "member"}})).status).toBe(
      403,
    )
    expect((await call("DELETE", `${base}/${created.json.invitationId}`, {as: ws.developer})).status).toBe(403)

    const revoked = await call("DELETE", `${base}/${created.json.invitationId}`, {as: ws.admin})
    expect(revoked.status).toBe(204)
    expect((await call("GET", base, {as: ws.admin})).json.items).toEqual([])
    const again = await call("DELETE", `${base}/${created.json.invitationId}`, {as: ws.admin})
    expect(again.status).toBe(404)
    expect(again.json.error).toBe("invitation_not_found")
  })

  test("an invitation of another workspace is 404 through this workspace's URL, and stays pending", async () => {
    const ws = await newWorkspace()
    const other = await otherWorkspaceOf(ws.owner, "Other")
    const invited = await call("POST", `/api/workspaces/${other.workspaceId}/invitations`, {
      as: ws.owner,
      body: {email: "hire@example.test", role: "member"},
    })
    expect(invited.status).toBe(201)

    const wrongWorkspace = await call(
      "DELETE",
      `/api/workspaces/${ws.workspaceId}/invitations/${invited.json.invitationId}`,
      {as: ws.owner},
    )

    expect(wrongWorkspace.status).toBe(404)
    expect(wrongWorkspace.json.error).toBe("invitation_not_found")
    const pending = await call("GET", `/api/workspaces/${other.workspaceId}/invitations`, {as: ws.owner})
    expect(pending.json.items.map((item: any) => item.invitationId)).toEqual([invited.json.invitationId])
    const own = await call("DELETE", `/api/workspaces/${other.workspaceId}/invitations/${invited.json.invitationId}`, {
      as: ws.owner,
    })
    expect(own.status).toBe(204)
  })

  test("the body is validated, and the service enforces who may invite which role", async () => {
    const ws = await newWorkspace()
    const base = `/api/workspaces/${ws.workspaceId}/invitations`

    for (const body of [
      {},
      {email: "a@example.test"},
      {role: "member"},
      {email: 4, role: "member"},
      {email: "a@b.test", role: 4},
    ]) {
      const reply = await call("POST", base, {as: ws.admin, body})
      expect({body, status: reply.status}).toEqual({body, status: 400})
    }
    expect((await call("POST", base, {as: ws.admin, body: {email: "not-an-email", role: "member"}})).status).toBe(400)
    const badRole = await call("POST", base, {as: ws.admin, body: {email: "a@example.test", role: "emperor"}})
    expect(badRole.status).toBe(400)
    expect(badRole.json.error).toBe("invalid_role")
    expect((await call("POST", base, {as: ws.admin, body: {email: "a@example.test", role: "admin"}})).status).toBe(403)
    expect((await call("POST", base, {as: ws.owner, body: {email: "a@example.test", role: "admin"}})).status).toBe(201)
  })

  test("peeking an unknown token is 404, and accepting the wrong address is 403", async () => {
    const ws = await newWorkspace()
    const outsider = await person("outsider")

    const unknown = await call("POST", "/api/workspaces/invitations/peek", {
      as: outsider,
      body: {token: "not-a-real-token"},
    })
    expect(unknown.status).toBe(404)
    expect(unknown.json.error).toBe("invitation_not_found")
    expect((await call("POST", "/api/workspaces/invitations/peek", {as: outsider, body: {}})).status).toBe(400)
    expect((await call("POST", "/api/workspaces/invitations/peek", {as: outsider, body: {token: 5}})).status).toBe(400)
    expect((await call("POST", "/api/workspaces/invitations/peek", {as: outsider, raw: "{nope"})).status).toBe(400)

    const invited = await call("POST", `/api/workspaces/${ws.workspaceId}/invitations`, {
      as: ws.owner,
      body: {email: "someone-else@example.test", role: "member"},
    })
    const token = (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)
    const wrong = await call("POST", "/api/workspaces/invitations/accept", {as: outsider, body: {token}})
    expect(wrong.status).toBe(403)
    expect(wrong.json.error).toBe("email_mismatch")

    expect((await call("POST", "/api/workspaces/invitations/accept", {as: outsider, body: {}})).status).toBe(400)
    expect((await call("POST", "/api/workspaces/invitations/accept", {as: outsider, body: {token: 5}})).status).toBe(
      400,
    )
    const missing = await call("POST", "/api/workspaces/invitations/accept", {as: outsider, body: {token: "nope"}})
    expect(missing.status).toBe(404)
    expect(missing.json.error).toBe("invitation_not_found")
  })

  test("declining turns an invitation down for the person it is addressed to, once, and changes no membership", async () => {
    const ws = await newWorkspace()
    const invitee = await person("decliner")
    const outsider = await person("decline-outsider")
    const invited = await call("POST", `/api/workspaces/${ws.workspaceId}/invitations`, {
      as: ws.owner,
      body: {email: invitee.email, role: "member"},
    })
    expect(invited.status).toBe(201)
    const mine = await call("GET", "/api/workspaces/invitations/mine", {as: invitee})
    const invitationId = mine.json.items[0].invitationId as string

    expect((await call("POST", "/api/workspaces/invitations/decline", {as: invitee, body: {}})).status).toBe(400)
    const wrong = await call("POST", "/api/workspaces/invitations/decline", {as: outsider, body: {invitationId}})
    expect(wrong.status).toBe(403)
    expect(wrong.json.error).toBe("email_mismatch")

    const declined = await call("POST", "/api/workspaces/invitations/decline", {as: invitee, body: {invitationId}})
    expect(declined.status).toBe(200)
    expect(declined.json).toEqual({invitationId, declined: true})
    // Declining twice is the same answer, and the invitation no longer lists or accepts.
    expect((await call("POST", "/api/workspaces/invitations/decline", {as: invitee, body: {invitationId}})).status).toBe(200)
    expect((await call("GET", "/api/workspaces/invitations/mine", {as: invitee})).json.items).toEqual([])
    const accept = await call("POST", "/api/workspaces/invitations/accept", {as: invitee, body: {invitationId}})
    expect(accept.status).toBe(404)
    expect((await call("GET", "/api/workspaces", {as: invitee})).json.items).toEqual([])
  })

  test("accepting needs the invited address verified by the identity provider", async () => {
    const ws = await newWorkspace()
    const invitee = await person("invitee", {emailVerified: false})
    const invited = await call("POST", `/api/workspaces/${ws.workspaceId}/invitations`, {
      as: ws.owner,
      body: {email: invitee.email, role: "member"},
    })
    const token = (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)

    const unverified = await call("POST", "/api/workspaces/invitations/accept", {as: invitee, body: {token}})
    expect(unverified.status).toBe(403)
    expect(unverified.json.error).toBe("email_mismatch")

    // Once the account confirms the address and the invitee signs in again, the same link works.
    const confirmed = await coreAccessToken({sub: invitee.sub, email: invitee.email, emailVerified: true})
    expect((await call("POST", "/api/workspaces/invitations/accept", {as: confirmed, body: {token}})).status).toBe(200)
  })

  test("the link defaults to the workspace portal's accept page; with neither setting, inviting fails and writes nothing", async () => {
    const ws = await newWorkspace()
    const base = `/api/workspaces/${ws.workspaceId}/invitations`
    delete process.env.CLOUD_CORE_WORKSPACE_INVITE_URL_TEMPLATE

    const defaulted = await call("POST", base, {as: ws.owner, body: {email: "first@example.test", role: "member"}})
    expect(defaulted.status).toBe(201)
    const link = new URL(defaulted.json.inviteUrl)
    expect(link.origin).toBe(PORTAL_ORIGIN)
    const token = link.searchParams.get("workspaceInvite")!
    expect((await call("POST", "/api/workspaces/invitations/peek", {as: ws.owner, body: {token}})).json).toMatchObject({
      workspaceName: "Acme",
      email: "first@example.test",
      role: "member",
    })

    delete process.env.CLOUD_CORE_ENTERPRISE_PORTAL_URL
    const invitations = await WorkspaceInvitationModel.countDocuments({})
    const auditEvents = await WorkspaceAuditEventModel.countDocuments({})
    const failed = await call("POST", base, {as: ws.owner, body: {email: "second@example.test", role: "member"}})
    expect(failed.status).toBe(503)
    expect(failed.json.error).toBe("invitations_unavailable")
    expect(failed.text).not.toContain("CLOUD_CORE")
    expect(await WorkspaceInvitationModel.countDocuments({})).toBe(invitations)
    expect(await WorkspaceAuditEventModel.countDocuments({})).toBe(auditEvents)
    // A caller who may not invite this role still hears their own refusal, not the deployment's configuration.
    const refused = await call("POST", base, {as: ws.admin, body: {email: "third@example.test", role: "owner"}})
    expect(refused.status).toBe(403)
    expect(refused.json.error).toBe("forbidden")
  })
})

// --- Credentials -----------------------------------------------------------

describe("workspace credentials", () => {
  async function createKey(ws: {workspaceId: string}, as: Person, body: unknown = {name: "ci"}) {
    return call("POST", `/api/workspaces/${ws.workspaceId}/credentials`, {as, body})
  }

  test("a developer lists only the keys they created; admins and owners list every key", async () => {
    const ws = await newWorkspace()
    const other = await person("other-lister")
    await join(ws.workspaceId, ws.owner, other, "developer")
    const mine = (await createKey(ws, ws.developer, {name: "mine"})).json.credential.credentialId
    const theirs = (await createKey(ws, other, {name: "theirs"})).json.credential.credentialId
    const url = `/api/workspaces/${ws.workspaceId}/credentials`

    const asDeveloper = await call("GET", url, {as: ws.developer})
    expect(asDeveloper.status).toBe(200)
    expect(asDeveloper.json.items.map((item: any) => item.credentialId)).toEqual([mine])
    // Publishing access is not directory access: another creator's email is not shown.
    expect(asDeveloper.text).not.toContain(other.email)

    for (const caller of [ws.admin, ws.owner]) {
      const listed = await call("GET", url, {as: caller})
      expect(listed.json.items.map((item: any) => item.credentialId)).toEqual([theirs, mine])
    }
  })

  test("a plain member cannot list or create credentials", async () => {
    const ws = await newWorkspace()

    expect((await call("GET", `/api/workspaces/${ws.workspaceId}/credentials`, {as: ws.member})).status).toBe(403)
    expect((await createKey(ws, ws.member)).status).toBe(403)
  })

  test("the body is validated", async () => {
    const ws = await newWorkspace()
    const soon = new Date(Date.now() + 86_400_000).toISOString()

    for (const body of [
      {},
      {name: ""},
      {name: 4},
      {name: "ci", access: "read"},
      {name: "ci", access: [1]},
      {name: "ci", access: ["write"]},
      {name: "ci", access: ["read", "admin"]},
      // The old shapes are refused rather than ignored, so a stale client learns it.
      {name: "ci", scopes: ["tools.read"]},
      {name: "ci", packageNames: ["com.acme.app"]},
      {name: "ci", expiresAt: "yesterday"},
      {name: "ci", expiresAt: "12345"},
      {name: "ci", expiresAt: "March 1 2030"},
      {name: "ci", expiresAt: "2030-03-01"},
      {name: "ci", expiresAt: "2030-03-01T00:00:00Zjunk"},
      {name: "ci", expiresAt: 12345},
      {name: "ci", expiresAt: new Date(Date.now() - 1000).toISOString()},
    ]) {
      const reply = await createKey(ws, ws.developer, body)
      expect({body, status: reply.status}).toEqual({body, status: 400})
      expect(reply.json.error).toBe("invalid_request")
    }
    expect(await AccessCredentialModel.countDocuments({})).toBe(0)

    const ok = await createKey(ws, ws.developer, {
      name: "ci",
      access: ["write", "read", "read"],
      expiresAt: soon,
    })
    expect(ok.status).toBe(201)
    expect(ok.json.credential.scopes).toEqual(["read", "write"])
    expect(ok.json.credential.expiresAt).toBe(soon)

    // An offset and a missing seconds field are still ISO 8601 date-times.
    const offset = await createKey(ws, ws.developer, {name: "ci-2", expiresAt: "2099-01-01T00:00+02:00"})
    expect(offset.status).toBe(201)
    expect(offset.json.credential.expiresAt).toBe("2098-12-31T22:00:00.000Z")
  })

  test("a credential can be revoked by its creator, not by another developer", async () => {
    const ws = await newWorkspace()
    const other = await person("other-dev")
    await join(ws.workspaceId, ws.owner, other, "developer")
    const key = (await createKey(ws, ws.developer)).json.credential.credentialId
    const url = `/api/workspaces/${ws.workspaceId}/credentials/${key}`

    const byOther = await call("DELETE", url, {as: other})
    expect(byOther.status).toBe(403)
    expect(byOther.json.error).toBe("forbidden")
    expect((await call("DELETE", url, {as: ws.member})).status).toBe(403)
    expect((await call("DELETE", url, {as: ws.stranger})).status).toBe(403)
    expect((await call("DELETE", url, {as: ws.developer})).status).toBe(204)
    // Revoking a revoked key changes nothing.
    expect((await call("DELETE", url, {as: ws.developer})).status).toBe(204)
  })

  test("a credential is only reachable through its own workspace", async () => {
    const ws = await newWorkspace()
    const otherOwner = await person("other-owner")
    const other = await createWorkspace(otherOwner, "Other")
    const key = (await createKey(ws, ws.developer)).json.credential.credentialId

    // The other workspace's owner may not revoke it through their own workspace's URL either.
    const viaWrongWorkspace = await call("DELETE", `/api/workspaces/${other.workspaceId}/credentials/${key}`, {
      as: otherOwner,
    })
    expect(viaWrongWorkspace.status).toBe(404)
    expect(viaWrongWorkspace.json.error).toBe("not_found")
    expect(await AccessCredentialModel.countDocuments({credentialId: key, revokedAt: null})).toBe(1)

    const unknown = await call("DELETE", `/api/workspaces/${ws.workspaceId}/credentials/nope`, {as: ws.admin})
    expect(unknown.status).toBe(404)
    expect(unknown.json.error).toBe("not_found")
  })
})

// --- Audit -----------------------------------------------------------------

describe("audit", () => {
  test("each event records the id of the request that caused it", async () => {
    const owner = await person("request-id-owner")
    const secondOwner = await person("request-id-second-owner")

    const chosen = await app.request("http://localhost/api/workspaces", {
      method: "POST",
      headers: {authorization: `Bearer ${owner.bearer}`, "content-type": "application/json", "x-request-id": "caller-req-1"},
      body: JSON.stringify({name: "Traced"}),
    })
    const minted = await app.request("http://localhost/api/workspaces", {
      method: "POST",
      headers: {authorization: `Bearer ${secondOwner.bearer}`, "content-type": "application/json"},
      body: JSON.stringify({name: "Minted"}),
    })
    expect([chosen.status, minted.status]).toEqual([201, 201])

    const traced = await WorkspaceAuditEventModel.findOne({
      workspaceId: ((await chosen.json()) as {workspaceId: string}).workspaceId,
    }).lean()
    expect(traced!.requestId).toBe("caller-req-1")
    const mintedId = minted.headers.get("x-request-id")
    expect(mintedId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    const mintedEvent = await WorkspaceAuditEventModel.findOne({
      workspaceId: ((await minted.json()) as {workspaceId: string}).workspaceId,
    }).lean()
    expect(mintedEvent!.requestId).toBe(mintedId)
  })

  test("only an admin or owner reads the audit trail", async () => {
    const ws = await newWorkspace()

    expect((await call("GET", `/api/workspaces/${ws.workspaceId}/audit`, {as: ws.admin})).status).toBe(200)
    for (const caller of [ws.developer, ws.member, ws.stranger]) {
      expect((await call("GET", `/api/workspaces/${ws.workspaceId}/audit`, {as: caller})).status).toBe(403)
    }
  })

  test("events are shaped for display and paged newest-first by `before`", async () => {
    const ws = await newWorkspace()
    const all = await call("GET", `/api/workspaces/${ws.workspaceId}/audit`, {as: ws.owner})
    expect(all.status).toBe(200)
    const total: number = all.json.items.length
    expect(total).toBeGreaterThan(4)
    expect(all.json.next).toBeNull()
    const [first] = all.json.items
    expect(Object.keys(first).sort()).toEqual(
      ["action", "actor", "after", "before", "eventId", "occurredAt", "target"].sort(),
    )
    expect(Object.keys(first.actor).sort()).toEqual(["credentialId", "credentialName", "email", "kind", "service"])
    expect(Number.isNaN(Date.parse(first.occurredAt))).toBe(false)
    const created = all.json.items.find((item: any) => item.action === "workspace.created")
    expect(created.actor).toEqual({kind: "user", email: ws.owner.email, credentialId: null, credentialName: null, service: null})
    expect(created.target).toMatchObject({workspaceId: ws.workspaceId})
    expect(created.before).toBeNull()
    expect(created.after).toEqual({name: "Acme", role: "owner"})

    const seen: string[] = []
    let before: string | null = null
    for (let guard = 0; guard < 20; guard++) {
      const page: Reply = await call(
        "GET",
        `/api/workspaces/${ws.workspaceId}/audit?limit=3${before ? `&before=${before}` : ""}`,
        {as: ws.owner},
      )
      expect(page.status).toBe(200)
      expect(page.json.items.length).toBeLessThanOrEqual(3)
      seen.push(...page.json.items.map((item: any) => item.eventId))
      before = page.json.next
      if (!before) break
    }
    expect(seen).toEqual(all.json.items.map((item: any) => item.eventId))
    expect(new Set(seen).size).toBe(total)
  })

  test("credential-looking keys are stripped from target, before and after at any depth", async () => {
    const ws = await newWorkspace()
    await WorkspaceAuditEventModel.create({
      eventId: "01ZZZZZZZZZZZZZZZZZZZZZZZZ",
      workspaceId: ws.workspaceId,
      action: "credential.created",
      actor: {kind: "user", email: ws.owner.email},
      target: {credentialId: "cred_1", tokenHash: "deadbeef", nested: {secret: "s3cret", keep: 1}},
      before: {password: "hunter2", role: "member"},
      after: {token: "msk_local_leak", list: [{apiSecret: "x", ok: true}], expiresAt: new Date("2030-01-02T03:04:05Z")},
      occurredAt: new Date(),
    })

    const reply = await call("GET", `/api/workspaces/${ws.workspaceId}/audit?limit=200`, {as: ws.owner})

    expect(reply.status).toBe(200)
    const event = reply.json.items.find((item: any) => item.eventId === "01ZZZZZZZZZZZZZZZZZZZZZZZZ")
    expect(event.target).toEqual({credentialId: "cred_1", nested: {keep: 1}})
    expect(event.before).toEqual({role: "member"})
    expect(event.after).toEqual({list: [{ok: true}], expiresAt: "2030-01-02T03:04:05.000Z"})
    for (const leaked of ["deadbeef", "s3cret", "hunter2", "msk_local_leak", "apiSecret"]) {
      expect(reply.text).not.toContain(leaked)
    }
  })

  test("a bad limit is 400 and an oversized one is clamped", async () => {
    const ws = await newWorkspace()
    const url = `/api/workspaces/${ws.workspaceId}/audit`

    for (const limit of ["0", "-1", "abc", "1.5", ""]) {
      expect({limit, status: (await call("GET", `${url}?limit=${limit}`, {as: ws.owner})).status}).toEqual({
        limit,
        status: 400,
      })
    }
    expect((await call("GET", `${url}?limit=100000`, {as: ws.owner})).status).toBe(200)
  })

  test("another workspace's events are never returned", async () => {
    const ws = await newWorkspace()
    const otherOwner = await person("other-owner")
    const other = await createWorkspace(otherOwner, "Other")

    const mine = await call("GET", `/api/workspaces/${ws.workspaceId}/audit`, {as: ws.owner})

    expect(mine.json.items.every((item: any) => item.target?.workspaceId !== other.workspaceId)).toBe(true)
    expect((await call("GET", `/api/workspaces/${other.workspaceId}/audit`, {as: ws.owner})).status).toBe(403)
  })
})

// --- The workspace portal route group ----------------------------------------

describe("the workspace portal route group", () => {
  const PORTAL = "/api/portal/workspaces"

  test("the same handlers serve a full flow with the workspace portal's session cookie", async () => {
    const owner = await person("portal-owner")
    const invitee = await person("portal-invitee")
    const ownerSession = await session("portal", owner)
    const inviteeSession = await session("portal", invitee)

    // Create.
    const created = await call("POST", PORTAL, {as: ownerSession, body: {name: "Portal Co"}})
    expect(created.status).toBe(201)
    expect(created.json).toMatchObject({name: "Portal Co", authorizationRevision: 0, membership: {role: "owner"}})
    const workspaceId: string = created.json.workspaceId
    const ownerMembershipId: string = created.json.membership.membershipId

    // Invite, then accept as the invitee.
    const invited = await call("POST", `${PORTAL}/${workspaceId}/invitations`, {
      as: ownerSession,
      body: {email: invitee.email, role: "member"},
    })
    expect(invited.status).toBe(201)
    const token = (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)
    const peeked = await call("POST", `${PORTAL}/invitations/peek`, {as: inviteeSession, body: {token}})
    expect(peeked.json).toMatchObject({workspaceName: "Portal Co", email: invitee.email, role: "member"})
    const accepted = await call("POST", `${PORTAL}/invitations/accept`, {as: inviteeSession, body: {token}})
    expect(accepted.status).toBe(200)
    expect(accepted.json.workspaceId).toBe(workspaceId)
    const inviteeMembershipId: string = accepted.json.membershipId
    expect((await call("GET", PORTAL, {as: inviteeSession})).json.items.map((item: any) => item.workspaceId)).toEqual([
      workspaceId,
    ])

    // Change the invitee's role.
    const revision = await revisionOf(workspaceId, ownerSession, PORTAL)
    const changed = await call("PATCH", `${PORTAL}/${workspaceId}/members/${inviteeMembershipId}`, {
      as: ownerSession,
      body: {role: "developer", expectedRevision: revision},
    })
    expect(changed.status).toBe(200)
    expect(changed.json.authorizationRevision).toBe(revision + 1)

    // The last owner cannot be removed.
    const lastOwner = await call("DELETE", `${PORTAL}/${workspaceId}/members/${ownerMembershipId}`, {
      as: ownerSession,
      body: {expectedRevision: revision + 1},
    })
    expect(lastOwner.status).toBe(409)
    expect(lastOwner.json.error).toBe("last_owner")

    // Remove the invitee.
    const removed = await call("DELETE", `${PORTAL}/${workspaceId}/members/${inviteeMembershipId}`, {
      as: ownerSession,
      body: {expectedRevision: revision + 1},
    })
    expect(removed.status).toBe(204)
    expect((await call("GET", PORTAL, {as: inviteeSession})).json.items).toEqual([])
    expect((await call("GET", `${PORTAL}/${workspaceId}`, {as: inviteeSession})).status).toBe(403)

    // The bearer route group sees the same workspace and the same trail.
    const members = await call("GET", `/api/workspaces/${workspaceId}/members`, {as: owner})
    expect(members.json.items.map((item: any) => item.membershipId)).toEqual([ownerMembershipId])
    const audit = await call("GET", `/api/workspaces/${workspaceId}/audit`, {as: owner})
    expect(audit.json.items.map((item: any) => item.action).reverse()).toEqual([
      "workspace.created",
      "invitation.created",
      "invitation.accepted",
      "membership.added",
      "membership.role_changed",
      "membership.removed",
    ])
  })

  test("the portal cookie gets the same refusals as a bearer", async () => {
    const ws = await newWorkspace()
    const strangerSession = await session("portal", ws.stranger)
    const developerSession = await session("portal", ws.developer)

    expect((await call("GET", `${PORTAL}/${ws.workspaceId}`, {as: strangerSession})).status).toBe(403)
    expect((await call("GET", `${PORTAL}/${ws.workspaceId}/members`, {as: developerSession})).status).toBe(403)
    expect((await call("GET", `${PORTAL}/ws_missing`, {as: developerSession})).json.error).toBe("workspace_not_found")
    // A cookie request that does not come from the portal is refused before the handler runs.
    const crossSite = await app.request(`http://localhost${PORTAL}/${ws.workspaceId}/leave`, {
      method: "POST",
      headers: {cookie: developerSession.cookie, origin: "https://evil.test"},
    })
    expect(crossSite.status).toBe(403)
    expect(await WorkspaceMembershipModel.countDocuments({membershipId: ws.developerMembershipId, status: "active"})).toBe(
      1,
    )
  })
})

// --- Organization ----------------------------------------------------------

describe("the automatic workspace", () => {
  const ENSURE = "/api/portal/workspaces/ensure"

  async function countRows() {
    return {
      workspaces: await WorkspaceModel.countDocuments({}),
      memberships: await WorkspaceMembershipModel.countDocuments({status: "active"}),
    }
  }

  test("a person in no workspace gets 201 and their automatic workspace, then 200 and the same one", async () => {
    const dana = await person("dana")
    await signedInAs(dana, "Dana Reyes")
    const portal = await session("portal", dana)

    const created = await call("POST", ENSURE, {as: portal})

    expect(created.status).toBe(201)
    expect(created.json).toEqual({
      workspaceId: expect.stringMatching(/^ws_/),
      name: "Dana Reyes's Workspace",
      status: "active",
      authorizationRevision: 0,
      membership: {membershipId: expect.stringMatching(/^wm_/), role: "owner"},
      capabilities: expect.arrayContaining(["workspace.delete", "workspace.billing.manage"]),
      organizationAdmin: false,
      deletionHolds: [],
      memberPolicy: {membersMayLeave: true, membersMayJoinOthers: true, managedMembersMayOptOut: true},
    })
    const workspaceId: string = created.json.workspaceId
    expect(await WorkspaceModel.findOne({workspaceId}).lean()).toMatchObject({automatic: true})
    const audit = await call("GET", `/api/workspaces/${workspaceId}/audit`, {as: dana})
    expect(audit.json.items.map((item: any) => [item.action, item.after])).toEqual([
      ["workspace.created", {name: "Dana Reyes's Workspace", role: "owner", automatic: true}],
    ])

    // Asking again, from this tab or another, or as a retry whose first answer was lost.
    const again = await call("POST", ENSURE, {as: portal})
    expect(again.status).toBe(200)
    expect(again.json).toEqual(created.json)
    expect((await call("POST", "/api/workspaces/ensure", {as: dana})).json.workspaceId).toBe(workspaceId)
    expect(await countRows()).toEqual({workspaces: 1, memberships: 1})
  })

  test("without a sign-in name the workspace is named from the verified email", async () => {
    const john = await person("john", {email: "john.smith+test@example.com"})
    const reply = await call("POST", ENSURE, {as: await session("portal", john)})
    expect(reply.status).toBe(201)
    expect(reply.json.name).toBe("John Smith's Workspace")
  })

  test("a person already in a workspace gets 200 and it, with their role and its holds, making nothing", async () => {
    const ws = await newWorkspace()
    await setDeletionHold("store", ws.workspaceId, {reason: "owns_miniapps", count: 2, asOf: nextHoldAsOf()})
    const before = await countRows()

    const asDeveloper = await call("POST", ENSURE, {as: await session("portal", ws.developer)})

    expect(asDeveloper.status).toBe(200)
    expect(asDeveloper.json).toMatchObject({
      workspaceId: ws.workspaceId,
      name: "Acme",
      membership: {membershipId: ws.developerMembershipId, role: "developer"},
      organizationAdmin: false,
      deletionHolds: [{service: "store", reason: "owns_miniapps", count: 2}],
    })
    expect(asDeveloper.json.capabilities).toContain("miniapps.publish")
    expect(asDeveloper.json.capabilities).not.toContain("workspace.settings.manage")
    expect((await call("POST", ENSURE, {as: await session("portal", ws.owner)})).json.workspaceId).toBe(ws.workspaceId)
    expect(await countRows()).toEqual(before)
  })

  test("concurrent ensures over real connections make exactly one workspace, and every answer names it", async () => {
    const server = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: request => app.fetch(request)})
    try {
      for (let round = 0; round < 3; round++) {
        const racer = await person(`racer-${round}`)
        const portal = await session("portal", racer)
        const ensure = () =>
          fetch(`http://127.0.0.1:${server.port}${ENSURE}`, {
            method: "POST",
            headers: {cookie: portal.cookie, origin: portal.origin},
          }).then(async response => ({status: response.status, json: (await response.json()) as any}))

        // Several tabs at once.
        const answers = await Promise.all([ensure(), ensure(), ensure(), ensure()])

        expect(answers.map(answer => answer.status).sort()).toEqual([200, 200, 200, 201])
        expect(new Set(answers.map(answer => answer.json.workspaceId)).size).toBe(1)
        expect(new Set(answers.map(answer => answer.json.membership.membershipId)).size).toBe(1)
        expect(await WorkspaceModel.countDocuments({createdByMentraUserId: racer.mentraUserId})).toBe(1)
        const active = {mentraUserId: racer.mentraUserId, status: "active"}
        expect(await WorkspaceMembershipModel.countDocuments(active)).toBe(1)
      }
    } finally {
      server.stop(true)
    }
  })

  test("a retry after a lost answer gives the workspace the first ensure made", async () => {
    const server = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: request => app.fetch(request)})
    try {
      const dana = await person("dana")
      const portal = await session("portal", dana)
      const ensure = () =>
        fetch(`http://127.0.0.1:${server.port}${ENSURE}`, {
          method: "POST",
          headers: {cookie: portal.cookie, origin: portal.origin},
        })

      // The first ensure goes through, and its answer is never read.
      const lost = await ensure()
      await lost.body?.cancel()
      const made = await WorkspaceModel.find({createdByMentraUserId: dana.mentraUserId}).lean()
      expect(made).toHaveLength(1)

      const retried = await ensure()

      expect(retried.status).toBe(200)
      expect(((await retried.json()) as any).workspaceId).toBe(made[0]!.workspaceId)
      expect(await countRows()).toEqual({workspaces: 1, memberships: 1})
    } finally {
      server.stop(true)
    }
  })

  test("an unverified email gets 403 email_unverified, and nothing is made", async () => {
    const unverified = await person("unverified", {emailVerified: false})
    const reply = await call("POST", ENSURE, {as: await session("portal", unverified)})
    expect(reply.status).toBe(403)
    expect(reply.json.error).toBe("email_unverified")
    expect(await countRows()).toEqual({workspaces: 0, memberships: 0})
  })

  test("under organization-admins creation a non-admin gets 403 forbidden, an Organization Admin theirs", async () => {
    process.env.CLOUD_CORE_WORKSPACE_CREATION = "organization-admins"
    const someone = await person("someone")
    const admin = await person("org-admin", {email: ADMIN_EMAIL})

    const refused = await call("POST", ENSURE, {as: await session("portal", someone)})
    expect(refused.status).toBe(403)
    expect(refused.json.error).toBe("forbidden")
    expect(await countRows()).toEqual({workspaces: 0, memberships: 0})

    const allowed = await call("POST", ENSURE, {as: await session("portal", admin)})
    expect(allowed.status).toBe(201)
    expect(allowed.json).toMatchObject({membership: {role: "owner"}, organizationAdmin: true})
  })

  test("a deleted account and a Core key are refused, and nothing is made", async () => {
    const gone = await person("gone")
    const portal = await session("portal", gone)
    await UserModel.updateOne({mentraUserId: gone.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})
    expect((await call("POST", ENSURE, {as: portal})).status).toBe(401)
    expect((await call("POST", "/api/workspaces/ensure", {as: gone})).status).toBe(401)

    const owner = await person("owner")
    const {workspaceId} = await createWorkspace(owner)
    const credentials = `/api/workspaces/${workspaceId}/credentials`
    const key: string = (await call("POST", credentials, {as: owner, body: {name: "ci"}})).json.token
    const keyed = await call("POST", "/api/workspaces/ensure", {as: key})
    expect(keyed.status).toBe(403)
    expect(await countRows()).toEqual({workspaces: 1, memberships: 1})
  })

  test("GET /workspaces marks the automatic workspace replaceable only while it holds nothing", async () => {
    const holds: Array<[string, (workspaceId: string, owner: Person) => Promise<unknown>]> = [
      ["a second member", (workspaceId, owner) => join(workspaceId, owner, joiner, "member")],
      ["a pending invitation", (workspaceId, owner) =>
        call("POST", `/api/workspaces/${workspaceId}/invitations`, {
          as: owner,
          body: {email: "invitee@example.test", role: "member"},
        })],
      ["a key", (workspaceId, owner) =>
        call("POST", `/api/workspaces/${workspaceId}/credentials`, {as: owner, body: {name: "ci"}})],
      ["a license", workspaceId =>
        LicenseModel.create({
          _id: `01LICENSE${workspaceId.slice(-17)}`,
          owner: {type: "workspace", workspaceId},
          product: "mentra.call.unlimited",
          quantity: 1,
          validFrom: new Date(Date.now() - 60_000),
          paidThrough: new Date(Date.now() + 86_400_000),
          revision: 1,
        })],
      ["a deletion hold", workspaceId =>
        setDeletionHold("store", workspaceId, {reason: "owns_miniapps", count: 1, asOf: nextHoldAsOf()})],
    ]
    let joiner!: Person
    for (const [what, hold] of holds) {
      await Promise.all(MODELS.map(model => model.deleteMany({})))
      const owner = await person("owner")
      joiner = await person("joiner")
      const portal = await session("portal", owner)
      const {workspaceId} = (await call("POST", ENSURE, {as: portal})).json
      const listed = async () => (await call("GET", "/api/portal/workspaces", {as: portal})).json.items
      const marked = (replaceable: boolean) => ({what, items: [expect.objectContaining({workspaceId, replaceable})]})
      expect({what, items: await listed()}).toEqual(marked(true))

      await hold(workspaceId, owner)

      expect({what, items: await listed()}).toEqual(marked(false))
    }
  })

  test("a workspace made with POST / is never replaceable, and nor is one the caller only joined", async () => {
    const owner = await person("owner")
    const made = await createWorkspace(owner, "Made")
    expect((await call("GET", "/api/workspaces", {as: owner})).json.items).toEqual([
      expect.objectContaining({workspaceId: made.workspaceId, replaceable: false}),
    ])
    expect((await call("POST", ENSURE, {as: owner})).status).toBe(200)

    // One workspace per person, so the joiner is someone who holds none yet.
    const someone = await person("someone")
    const joiner = await person("joiner")
    const theirs = (await call("POST", "/api/workspaces/ensure", {as: someone})).json.workspaceId
    await join(theirs, someone, joiner, "admin")
    const items = (await call("GET", "/api/workspaces", {as: joiner})).json.items
    expect(items.map((item: any) => [item.workspaceId, item.replaceable])).toEqual([[theirs, false]])
  })
})

describe("organization workspaces", () => {
  test("an organization admin lists every workspace, paged; a non-admin gets 403", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const one = await createWorkspace(await person("owner-one"), "One")
    const two = await createWorkspace(await person("owner-two"), "Two")
    const three = await createWorkspace(await person("owner-three"), "Three")

    const all = await call("GET", "/api/organization/workspaces", {as: admin})
    expect(all.status).toBe(200)
    // Newest first, and the admin is a member of none of them.
    expect(all.json.items.map((item: any) => item.workspaceId)).toEqual([
      three.workspaceId,
      two.workspaceId,
      one.workspaceId,
    ])
    expect(all.json.next).toBeNull()
    expect(all.json.items[0]).toEqual({
      workspaceId: three.workspaceId,
      name: "Three",
      status: "active",
      authorizationRevision: 0,
      owners: 1,
    })

    const firstPage = await call("GET", "/api/organization/workspaces?limit=2", {as: admin})
    expect(firstPage.json.items.map((item: any) => item.workspaceId)).toEqual([three.workspaceId, two.workspaceId])
    expect(firstPage.json.next).toBe(two.workspaceId)
    const secondPage = await call("GET", `/api/organization/workspaces?limit=2&before=${firstPage.json.next}`, {
      as: admin,
    })
    expect(secondPage.json.items.map((item: any) => item.workspaceId)).toEqual([one.workspaceId])
    expect(secondPage.json.next).toBeNull()
    expect((await call("GET", "/api/organization/workspaces?before=ws_nope", {as: admin})).status).toBe(400)
    expect((await call("GET", "/api/organization/workspaces?limit=0", {as: admin})).status).toBe(400)

    const nonAdmin = await person("owner-one-again")
    const refused = await call("GET", "/api/organization/workspaces", {as: nonAdmin})
    expect(refused.status).toBe(403)
    expect(refused.json.error).toBe("forbidden")
    // Owning a workspace is not organization authority.
    expect((await call("GET", "/api/organization/workspaces", {as: await person("owner-one")})).status).toBe(403)
  })

  test("the organization's list searches names, and with emails=true member and invitation emails", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const owner = await person("search-owner")
    const northwind = await createWorkspace(owner, "Northwind Utilities")
    const tailspin = await createWorkspace(await person("other-owner"), "Tailspin Energy")
    const invited = await call("POST", "/api/organization/workspaces", {as: admin, body: {name: "Fabrikam"}})
    await call("POST", `/api/workspaces/${invited.json.workspaceId}/invitations`, {as: admin, body: {email: "Buyer@Fabrikam.Example", role: "owner"}})
    const names = async (search: string) => {
      const reply = await call("GET", `/api/organization/workspaces?${search}`, {as: admin})
      expect(reply.status).toBe(200)
      return reply.json.items.map((item: any) => item.name).sort()
    }

    // A name, case-insensitively and anywhere in it; an id exactly; regex characters are plain text.
    expect(await names("query=northWIND")).toEqual(["Northwind Utilities"])
    expect(await names(`query=${tailspin.workspaceId}`)).toEqual(["Tailspin Energy"])
    expect(await names("query=.*")).toEqual([])
    // Emails only when asked: the owner's, and a pending invitation's.
    expect(await names(`query=${encodeURIComponent(owner.email)}`)).toEqual([])
    expect(await names(`query=${encodeURIComponent(owner.email)}&emails=true`)).toEqual(["Northwind Utilities"])
    expect(await names("query=buyer%40fabrikam&emails=true")).toEqual(["Fabrikam"])
    expect(await names("query=nobody%40example.test&emails=true")).toEqual([])
    // No search is the whole list; a search over 100 characters is refused.
    expect((await names("")).length).toBe(3)
    expect((await call("GET", `/api/organization/workspaces?query=${"x".repeat(101)}`, {as: admin})).status).toBe(400)
    expect(northwind.workspaceId).toBeTruthy()
  })

  test("an operator key holding organization.workspaces.administer lists every workspace too", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const one = await createWorkspace(await person("owner-one"), "One")
    const key = await createOperatorKey(admin, ["organization.workspaces.administer"])
    for (const base of ["/api/organization", "/api/admin/organization"]) {
      const listed = await call("GET", `${base}/workspaces`, {as: key.token})
      expect({base, status: listed.status}).toEqual({base, status: 200})
      expect(listed.json.items.map((item: any) => item.workspaceId)).toEqual([one.workspaceId])
    }
  })

  test("POST /workspaces: a key creates a workspace whose first Owner is the person named, and is no member of it", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const key = await createOperatorKey(admin, ["organization.workspaces.administer"])
    const owner = await person("reseller-owner")

    const created = await call("POST", "/api/organization/workspaces", {
      as: key.token,
      body: {name: "  Northwind  ", owner: {mentraUserId: owner.mentraUserId}},
    })
    expect(created.status).toBe(201)
    const workspaceId: string = created.json.workspaceId
    expect(created.json).toEqual({
      workspaceId: expect.stringMatching(/^ws_/),
      name: "Northwind",
      status: "active",
      authorizationRevision: 0,
      owner: {membershipId: expect.stringMatching(/^wm_/), mentraUserId: owner.mentraUserId, email: null},
    })

    // The person named is its only member, an Owner; it is nobody's automatic workspace.
    const members = await WorkspaceMembershipModel.find({workspaceId, status: "active"}).lean()
    expect(members.map(row => [row.mentraUserId, row.role])).toEqual([[owner.mentraUserId, "owner"]])
    const row = await WorkspaceModel.findOne({workspaceId}).lean()
    expect(row!.automatic).toBeUndefined()
    expect(row!.createdByMentraUserId).toBeNull()
    const ownerView = await call("GET", `/api/workspaces/${workspaceId}`, {as: owner})
    expect(ownerView.json.membership).toEqual({membershipId: created.json.owner.membershipId, role: "owner"})

    // The audit log names the key, its creator and the Owner.
    const event = await WorkspaceAuditEventModel.findOne({workspaceId, action: "workspace.created"}).lean()
    expect(event).toMatchObject({
      actor: {kind: "credential", credentialId: key.credential.credentialId, credentialName: "ops", email: ADMIN_EMAIL},
      target: {workspaceId, membershipId: created.json.owner.membershipId, mentraUserId: owner.mentraUserId, email: null},
      after: {name: "Northwind", role: "owner"},
    })
  })

  test("POST /workspaces: an Organization Admin names the Owner by email, whose empty automatic workspace gives way", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const owner = await person("email-owner")
    const ensured = await call("POST", "/api/workspaces/ensure", {as: owner})
    expect(ensured.status).toBe(201)

    const created = await call("POST", "/api/admin/organization/workspaces", {
      as: admin,
      body: {name: "Northwind", owner: {email: owner.email.toUpperCase()}},
    })
    expect(created.status).toBe(201)
    expect(created.json.owner).toMatchObject({mentraUserId: owner.mentraUserId, email: owner.email.toLowerCase()})
    // The admin is not a member; the person's automatic workspace, holding nothing, was deleted for them.
    expect(await WorkspaceMembershipModel.countDocuments({mentraUserId: admin.mentraUserId, status: "active"})).toBe(0)
    expect((await WorkspaceModel.findOne({workspaceId: ensured.json.workspaceId}).lean())!.status).toBe("deleted")
    const mine = await call("GET", "/api/workspaces", {as: owner})
    expect(mine.json.items.map((item: any) => item.name)).toEqual(["Northwind"])
    // A person creating for someone else: the event names the Owner.
    const event = await WorkspaceAuditEventModel.findOne({workspaceId: created.json.workspaceId, action: "workspace.created"}).lean()
    expect(event).toMatchObject({actor: {kind: "user", email: ADMIN_EMAIL}, target: {email: owner.email.toLowerCase()}})
    expect((await WorkspaceModel.findOne({workspaceId: created.json.workspaceId}).lean())!.createdByMentraUserId).toBe(
      admin.mentraUserId,
    )
  })

  test("POST /workspaces validates the body and refuses an owner who is no live person, creating nothing", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const key = await createOperatorKey(admin, ["organization.workspaces.administer"])
    const gone = await person("gone")
    await UserModel.updateOne({mentraUserId: gone.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})
    const owner = await person("fine")

    for (const [body, status, error] of [
      [{name: "X", owner: null}, 400, "invalid_request"],
      [{name: "X", owner: "fine@example.test"}, 400, "invalid_request"],
      [{name: "X", owner: {}}, 400, "invalid_request"],
      [{name: "X", owner: {email: "not-an-email"}}, 400, "invalid_request"],
      [{owner: {mentraUserId: owner.mentraUserId}}, 400, "invalid_request"],
      [{name: "", owner: {mentraUserId: owner.mentraUserId}}, 400, "invalid_request"],
      [{name: "x".repeat(81), owner: {mentraUserId: owner.mentraUserId}}, 400, "invalid_request"],
      [{name: "X", owner: {mentraUserId: "mu_does_not_exist"}}, 404, "user_not_found"],
      [{name: "X", owner: {mentraUserId: gone.mentraUserId}}, 404, "user_not_found"],
      [{name: "X", owner: {email: "nobody@example.test"}}, 404, "user_not_found"],
    ] as const) {
      const reply = await call("POST", "/api/organization/workspaces", {as: key.token, body})
      expect({body, status: reply.status, error: reply.json.error}).toEqual({body, status, error})
    }
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
    expect(await WorkspaceMembershipModel.countDocuments({})).toBe(0)
  })

  test("POST /workspaces with no owner: an empty workspace, whose Owner an Organization Admin invites and who then holds it", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const invitee = await person("new-customer")

    const created = await call("POST", "/api/admin/organization/workspaces", {as: await session("admin", admin), body: {name: "Northwind"}})
    expect(created.status).toBe(201)
    const workspaceId: string = created.json.workspaceId
    expect(created.json).toEqual({workspaceId, name: "Northwind", status: "active", authorizationRevision: 0, owner: null})
    // Nobody is in it, the admin included, and the event names no membership and no role.
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId})).toBe(0)
    const event = await WorkspaceAuditEventModel.findOne({workspaceId, action: "workspace.created"}).lean()
    expect(event).toMatchObject({actor: {kind: "user", email: ADMIN_EMAIL}, target: {workspaceId}, after: {name: "Northwind"}})
    expect(event!.target).not.toHaveProperty("membershipId")
    expect(event!.after).not.toHaveProperty("role")
    // The organization's list shows it has no Owner.
    const listedEmpty = await call("GET", "/api/organization/workspaces", {as: admin})
    expect(listedEmpty.json.items.map((item: any) => [item.workspaceId, item.owners])).toEqual([[workspaceId, 0]])
    // The admin acts as an Owner there meanwhile: reads it, and its members are none.
    const detail = await call("GET", `/api/workspaces/${workspaceId}`, {as: admin})
    expect(detail.status).toBe(200)
    expect((await call("GET", `/api/workspaces/${workspaceId}/members`, {as: admin})).json.items).toEqual([])

    // The Owner is invited by email and accepts: they are its only member, and the last-owner guard holds from then on.
    const invited = await call("POST", `/api/workspaces/${workspaceId}/invitations`, {as: admin, body: {email: invitee.email, role: "owner"}})
    expect(invited.status).toBe(201)
    const accepted = await call("POST", "/api/workspaces/invitations/accept", {as: invitee, body: {token: (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)}})
    expect(accepted.status).toBe(200)
    const members = await WorkspaceMembershipModel.find({workspaceId, status: "active"}).lean()
    expect(members.map(row => [row.mentraUserId, row.role])).toEqual([[invitee.mentraUserId, "owner"]])
    expect((await call("GET", "/api/organization/workspaces", {as: admin})).json.items[0].owners).toBe(1)
    const left = await call("POST", `/api/workspaces/${workspaceId}/leave`, {as: invitee})
    expect({status: left.status, error: left.json.error}).toEqual({status: 409, error: "last_owner"})
  })

  test("POST /workspaces with no owner: an operator key makes one, and invites its Owner", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const key = await createOperatorKey(admin, ["organization.workspaces.administer"])
    const invitee = await person("key-customer")

    const created = await call("POST", "/api/organization/workspaces", {as: key.token, body: {name: "Tailspin"}})
    expect(created.status).toBe(201)
    expect(created.json.owner).toBeNull()
    const workspaceId: string = created.json.workspaceId
    expect((await WorkspaceModel.findOne({workspaceId}).lean())!.createdByMentraUserId).toBeNull()
    const invited = await call("POST", `/api/workspaces/${workspaceId}/invitations`, {as: key.token, body: {email: invitee.email, role: "owner"}})
    expect(invited.status).toBe(201)
    expect((await call("POST", "/api/workspaces/invitations/accept", {as: invitee, body: {token: (invited.json.inviteUrl as string).slice(INVITE_PREFIX.length)}})).status).toBe(200)
    expect((await call("GET", `/api/workspaces/${workspaceId}`, {as: invitee})).json.membership.role).toBe("owner")
  })

  test("POST /workspaces with no owner needs organization administration", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const key = await createOperatorKey(admin, ["organization.licenses.read"])
    const someone = await person("someone")
    for (const as of [key.token, someone]) {
      const reply = await call("POST", "/api/organization/workspaces", {as, body: {name: "Nope"}})
      expect(reply.status).toBe(403)
    }
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
  })

  test("a reseller set up with a key alone: create the workspace, make a second Owner, as Core's own audit shows", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const key = await createOperatorKey(admin, ["organization.workspaces.administer"])
    const first = await person("first-owner")
    const second = await person("second-owner")

    const created = await call("POST", "/api/organization/workspaces", {
      as: key.token,
      body: {name: "Reseller", owner: {email: first.email}},
    })
    expect(created.status).toBe(201)
    const workspaceId: string = created.json.workspaceId
    const owners = await call("POST", `/api/organization/workspaces/${workspaceId}/owners`, {
      as: key.token,
      body: {email: second.email},
    })
    expect(owners.status).toBe(200)

    const members = await call("GET", `/api/workspaces/${workspaceId}/members`, {as: key.token})
    expect(members.json.items.map((item: any) => [item.email, item.role]).sort()).toEqual(
      [
        [first.email, "owner"],
        [second.email, "owner"],
      ].sort(),
    )
    const recovered = await WorkspaceAuditEventModel.findOne({workspaceId, action: "membership.ownership_recovered"}).lean()
    expect(recovered?.actor).toMatchObject({kind: "credential", credentialId: key.credential.credentialId, email: ADMIN_EMAIL})
  })
})

describe("a deleted account is no principal", () => {
  test("its bearer token, portal sessions and keys are refused from the moment deletion starts", async () => {
    const owner = await person("deleting", {email: ADMIN_EMAIL})
    const ws = await createWorkspace(owner)
    const workspaceKey = await call("POST", `/api/workspaces/${ws.workspaceId}/credentials`, {as: owner, body: {name: "ci"}})
    expect(workspaceKey.status).toBe(201)
    const operatorKey = await call("POST", "/api/organization/credentials", {
      as: owner,
      body: {name: "ops", scopes: ["organization.incidents.read"]},
    })
    expect(operatorKey.status).toBe(201)
    const portal = await session("portal", owner)
    const admin = await session("admin", owner)
    const reachable = async () => ({
      bearer: (await call("GET", "/api/workspaces", {as: owner})).status,
      portal: (await call("GET", "/api/portal/workspaces", {as: portal})).status,
      admin: (await call("GET", "/api/admin/workspaces", {as: admin})).status,
      // `/api/organization` answers every principal, a key included, with what it may do.
      workspaceKey: (await call("GET", "/api/organization", {as: workspaceKey.json.token})).status,
      operatorKey: (await call("GET", "/api/organization", {as: operatorKey.json.token})).status,
    })
    expect(await reachable()).toEqual({bearer: 200, portal: 200, admin: 200, workspaceKey: 200, operatorKey: 200})

    // Account deletion sets the tombstone first; nothing else about the account has changed yet.
    await UserModel.updateOne({mentraUserId: owner.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})

    expect(await reachable()).toEqual({bearer: 401, portal: 401, admin: 401, workspaceKey: 401, operatorKey: 401})
    // So it can neither create nor join a workspace.
    expect((await call("POST", "/api/workspaces", {as: owner, body: {name: "Again"}})).status).toBe(401)
    expect((await call("POST", "/api/portal/workspaces", {as: portal, body: {name: "Again"}})).status).toBe(401)
    expect(await WorkspaceModel.countDocuments({name: "Again"})).toBe(0)
  })
})

describe("ownership recovery", () => {
  test("by mentraUserId: 404 for a user that does not exist, 200 for one that does", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const heir = await person("heir")
    const url = `/api/organization/workspaces/${ws.workspaceId}/owners`

    const unknown = await call("POST", url, {as: admin, body: {mentraUserId: "mu_does_not_exist"}})
    expect(unknown.status).toBe(404)
    expect(unknown.json.error).toBe("user_not_found")
    expect(
      await WorkspaceMembershipModel.countDocuments({workspaceId: ws.workspaceId, mentraUserId: "mu_does_not_exist"}),
    ).toBe(0)

    const recovered = await call("POST", url, {as: admin, body: {mentraUserId: heir.mentraUserId}})
    expect(recovered.status).toBe(200)
    expect(recovered.json).toMatchObject({workspaceId: ws.workspaceId, name: "Acme", status: "active"})
    const heirView = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: heir})
    expect(heirView.json.membership.role).toBe("owner")
    const audit = await WorkspaceAuditEventModel.findOne({
      workspaceId: ws.workspaceId,
      action: "membership.ownership_recovered",
    }).lean()
    expect(audit).toMatchObject({
      actor: {kind: "user", email: ADMIN_EMAIL},
      target: {mentraUserId: heir.mentraUserId},
      before: {role: null},
      after: {role: "owner"},
    })
  })

  test("a deleted account's tombstone is user_not_found, by id or by email, and becomes no owner", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const gone = await person("gone")
    const url = `/api/organization/workspaces/${ws.workspaceId}/owners`
    // Account deletion keeps the users row as a tombstone, set before the account directory deletes the account.
    await UserModel.updateOne({mentraUserId: gone.mentraUserId}, {$set: {supportTelemetryDeletedAt: new Date()}})
    const revision = await revisionOf(ws.workspaceId, ws.owner)

    for (const body of [{mentraUserId: gone.mentraUserId}, {email: gone.email}]) {
      const reply = await call("POST", url, {as: admin, body})
      expect({body, status: reply.status, error: reply.json.error}).toEqual({body, status: 404, error: "user_not_found"})
    }
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws.workspaceId, mentraUserId: gone.mentraUserId})).toBe(0)
    expect(await revisionOf(ws.workspaceId, ws.owner)).toBe(revision)
  })

  test("an existing member is promoted in place, and an existing owner is left as is", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const url = `/api/organization/workspaces/${ws.workspaceId}/owners`

    expect((await call("POST", url, {as: admin, body: {mentraUserId: ws.member.mentraUserId}})).status).toBe(200)
    const memberView = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: ws.member})
    expect(memberView.json.membership).toEqual({membershipId: ws.memberMembershipId, role: "owner"})

    const revision = await revisionOf(ws.workspaceId, ws.owner)
    expect((await call("POST", url, {as: admin, body: {mentraUserId: ws.owner.mentraUserId}})).status).toBe(200)
    expect(await revisionOf(ws.workspaceId, ws.owner)).toBe(revision)
  })

  test("by email: a confirmed account becomes an owner; an unknown or unconfirmed one is 404, a malformed one 400", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const url = `/api/organization/workspaces/${ws.workspaceId}/owners`
    const revision = await revisionOf(ws.workspaceId, ws.owner)

    const unknown = await call("POST", url, {as: admin, body: {email: "Nobody@Example.test"}})
    expect(unknown.status).toBe(404)
    expect(unknown.json.error).toBe("user_not_found")
    idp.registerUser({sub: "supa-unconfirmed-heir", email: "unconfirmed-heir@example.test", emailConfirmed: false})
    const unconfirmed = await call("POST", url, {as: admin, body: {email: "unconfirmed-heir@example.test"}})
    expect(unconfirmed.status).toBe(404)
    for (const email of ["not-an-email", "two words@example.test", "", 5, null]) {
      const reply = await call("POST", url, {as: admin, body: {email}})
      expect({email, status: reply.status}).toEqual({email, status: 400})
      expect(reply.json.error).toBe("invalid_request")
    }
    expect(await revisionOf(ws.workspaceId, ws.owner)).toBe(revision)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws.workspaceId, status: "active"})).toBe(4)

    // A confirmed account, named by its email in any case, is the Core user it signs in as.
    const heir = await person("email-heir")
    const byEmail = await call("POST", url, {as: admin, body: {email: heir.email.toUpperCase()}})
    expect(byEmail.status).toBe(200)
    const heirView = await call("GET", `/api/workspaces/${ws.workspaceId}`, {as: heir})
    expect(heirView.json.membership.role).toBe("owner")
    // The address they were found by names them: in the member list and in the audit log.
    const heirRow = await WorkspaceMembershipModel.findOne({
      workspaceId: ws.workspaceId,
      mentraUserId: heir.mentraUserId,
      status: "active",
    }).lean()
    expect(heirRow!.email).toBe(heir.email.toLowerCase())
    const audit = await WorkspaceAuditEventModel.findOne({
      workspaceId: ws.workspaceId,
      action: "membership.ownership_recovered",
    }).lean()
    expect(audit!.target).toMatchObject({mentraUserId: heir.mentraUserId, email: heir.email.toLowerCase()})
  })

  test("by email: an account directory that cannot answer is 503, never user_not_found", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const url = `/api/organization/workspaces/${ws.workspaceId}/owners`
    // The admin's own account was looked up (and cached) by an earlier request, so only the email lookup fails.
    expect((await call("GET", "/api/organization", {as: admin})).status).toBe(200)
    idp.outage = true
    try {
      const reply = await call("POST", url, {as: admin, body: {email: "someone@example.test"}})
      expect(reply.status).toBe(503)
      expect(reply.json.error).not.toBe("user_not_found")
    } finally {
      idp.outage = false
    }
  })

  test("a deployment without an account directory takes only the mentraUserId form", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const heir = await person("heir")
    const adminSession = await session("admin", admin)
    // Without the service-role key Core cannot ask GoTrue; the admin portal's session still names the admin.
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    const url = `/api/admin/organization/workspaces/${ws.workspaceId}/owners`

    const byEmail = await call("POST", url, {as: adminSession, body: {email: heir.email}})
    expect(byEmail.status).toBe(400)
    expect(byEmail.json.error).toBe("invalid_request")
    expect(byEmail.json.error_description).toContain("Mentra user id")
    expect((await call("POST", url, {as: adminSession, body: {mentraUserId: heir.mentraUserId}})).status).toBe(200)
  })

  test("recovering ownership needs organization authority, a live workspace and a valid body", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const url = `/api/organization/workspaces/${ws.workspaceId}/owners`

    // A workspace owner is not an organization admin.
    const byOwner = await call("POST", url, {as: ws.owner, body: {mentraUserId: ws.stranger.mentraUserId}})
    expect(byOwner.status).toBe(403)
    expect((await call("POST", url, {as: admin, body: {}})).status).toBe(400)
    expect((await call("POST", url, {as: admin, body: {mentraUserId: ""}})).status).toBe(400)
    // An object must not reach the user lookup as a query operator.
    expect((await call("POST", url, {as: admin, body: {mentraUserId: {$ne: ""}}})).status).toBe(400)
    const noWorkspace = await call("POST", "/api/organization/workspaces/ws_missing/owners", {
      as: admin,
      body: {mentraUserId: ws.stranger.mentraUserId},
    })
    expect(noWorkspace.status).toBe(404)
    expect(noWorkspace.json.error).toBe("not_found")

    await call("DELETE", `/api/workspaces/${ws.workspaceId}`, {as: ws.owner, body: {confirmName: "Acme"}})
    const deleted = await call("POST", url, {as: admin, body: {mentraUserId: ws.stranger.mentraUserId}})
    expect(deleted.status).toBe(410)
    expect(deleted.json.error).toBe("workspace_deleted")
  })
})

describe("operator keys", () => {
  test("creating returns the token once; listing never contains it", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})

    const created = await call("POST", "/api/organization/credentials", {
      as: admin,
      body: {name: "ops", scopes: ["organization.incidents.read", "organization.supportProfiles.read"]},
    })
    expect(created.status).toBe(201)
    expect(created.headers.get("cache-control")).toBe("no-store")
    const token: string = created.json.token
    expect(token).toMatch(/^mak_local_[0-9A-HJKMNP-TV-Z]{26}\.[A-Za-z0-9_-]{43}$/)
    expect(created.json.credential).toMatchObject({
      prefix: "mak",
      name: "ops",
      workspaceId: null,
      scopes: ["organization.incidents.read", "organization.supportProfiles.read"],
      createdByEmail: ADMIN_EMAIL,
    })

    const listed = await call("GET", "/api/organization/credentials", {as: admin})
    expect(listed.status).toBe(200)
    expect(listed.json.items.map((item: any) => item.credentialId)).toEqual([created.json.credential.credentialId])
    expect(listed.text).not.toContain(token)
    expect(listed.text).not.toContain(token.split(".")[1]!)
    expect(listed.json.items[0]).not.toHaveProperty("token")
    expect(listed.json.items[0]).not.toHaveProperty("hash")
  })

  test("a non-admin, a workspace owner, a workspace key and an operator key without the scopes are all refused", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    // Every scope but the two these routes need.
    const operatorKey = await createOperatorKey(
      admin,
      OPERATOR_KEY_SCOPES.filter(
        scope => scope !== "organization.workspaces.administer" && scope !== "organization.credentials.manage",
      ),
    )
    const workspaceKey: string = (
      await call("POST", `/api/workspaces/${ws.workspaceId}/credentials`, {as: ws.developer, body: {name: "ci"}})
    ).json.token

    for (const caller of [ws.owner, ws.stranger, workspaceKey, operatorKey.token]) {
      for (const [method, path] of [
        ["GET", "/api/organization/credentials"],
        ["POST", "/api/organization/credentials"],
        ["DELETE", `/api/organization/credentials/${operatorKey.credential.credentialId}`],
        ["GET", "/api/organization/workspaces"],
        ["POST", "/api/organization/workspaces"],
        ["POST", `/api/organization/workspaces/${ws.workspaceId}/owners`],
      ] as const) {
        const reply = await call(method, path, {
          as: caller,
          body:
            method === "POST"
              ? {
                  name: "x",
                  scopes: ["organization.incidents.read"],
                  mentraUserId: ws.stranger.mentraUserId,
                  owner: {mentraUserId: ws.stranger.mentraUserId},
                }
              : undefined,
        })
        expect({route: `${method} ${path}`, status: reply.status}).toEqual({route: `${method} ${path}`, status: 403})
        expect(reply.json.error).toBe("forbidden")
      }
    }
    expect(await AccessCredentialModel.countDocuments({credentialKind: "organization", revokedAt: null})).toBe(1)
    expect(await WorkspaceMembershipModel.countDocuments({mentraUserId: ws.stranger.mentraUserId})).toBe(0)
    expect(await WorkspaceModel.countDocuments({})).toBe(1)
  })

  test("a key never creates a key: an operator key holding every scope gets 403 and mints nothing", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const operatorKey = await createOperatorKey(admin, OPERATOR_KEY_SCOPES)
    for (const scopes of [["organization.incidents.read"], [...OPERATOR_KEY_SCOPES]]) {
      for (const base of ["/api/organization", "/api/admin/organization"]) {
        const reply = await call("POST", `${base}/credentials`, {as: operatorKey.token, body: {name: "child", scopes}})
        expect({base, status: reply.status}).toEqual({base, status: 403})
        expect(reply.json.error).toBe("forbidden")
      }
    }
    expect(await AccessCredentialModel.countDocuments({})).toBe(1)
    expect(await WorkspaceAuditEventModel.countDocuments({action: "credential.created"})).toBe(1)
  })

  test("a key holding organization.credentials.manage lists and revokes operator keys, itself included", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const manager = await createOperatorKey(admin, ["organization.credentials.manage"])
    const other = await createOperatorKey(admin, ["organization.incidents.read"])

    const listed = await call("GET", "/api/organization/credentials", {as: manager.token})
    expect(listed.status).toBe(200)
    expect(listed.json.items.map((item: any) => item.credentialId).sort()).toEqual(
      [manager.credential.credentialId, other.credential.credentialId].sort(),
    )
    expect(listed.text).not.toContain(other.token.split(".")[1]!)

    const revoked = await call("DELETE", `/api/organization/credentials/${other.credential.credentialId}`, {as: manager.token})
    expect(revoked.status).toBe(204)
    expect((await call("GET", "/api/organization", {as: other.token})).status).toBe(401)
    // The organization-level event names the key and the person who created it.
    const event = await WorkspaceAuditEventModel.findOne({
      action: "credential.revoked",
      "target.credentialId": other.credential.credentialId,
    }).lean()
    expect(event?.actor).toEqual({
      kind: "credential",
      credentialId: manager.credential.credentialId,
      credentialName: "ops",
      email: ADMIN_EMAIL,
    })

    expect((await call("DELETE", `/api/organization/credentials/${manager.credential.credentialId}`, {as: manager.token})).status).toBe(204)
    expect((await call("GET", "/api/organization/credentials", {as: manager.token})).status).toBe(401)
  })

  test("the body is validated, and any organization capability is a valid scope", async () => {
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const valid = await call("POST", "/api/organization/credentials", {
      as: admin,
      body: {name: "everything", scopes: ["organization.workspaces.administer", "organization.credentials.manage"]},
    })
    expect(valid.status).toBe(201)
    expect(valid.json.credential.scopes).toEqual(["organization.workspaces.administer", "organization.credentials.manage"])
    await AccessCredentialModel.deleteMany({})

    for (const body of [
      {},
      {name: "ops"},
      {name: "ops", scopes: []},
      {name: "ops", scopes: "organization.incidents.read"},
      {name: "ops", scopes: [1]},
      {name: "ops", scopes: ["workspace.delete"]},
      {name: "ops", scopes: ["nonsense"]},
      {name: "", scopes: ["organization.incidents.read"]},
      {name: "ops", scopes: ["organization.incidents.read"], expiresAt: "soon"},
      {name: "ops", scopes: ["organization.incidents.read"], expiresAt: "12345"},
      {name: "ops", scopes: ["organization.incidents.read"], expiresAt: "March 1 2030"},
    ]) {
      const reply = await call("POST", "/api/organization/credentials", {as: admin, body})
      expect({body, status: reply.status}).toEqual({body, status: 400})
      expect(reply.json.error).toBe("invalid_request")
    }
    expect(await AccessCredentialModel.countDocuments({})).toBe(0)
  })

  test("revoking ends the key; a workspace key cannot be revoked through the organization route", async () => {
    const ws = await newWorkspace()
    const admin = await person("org-admin", {email: ADMIN_EMAIL})
    const operator = await createOperatorKey(admin)
    const workspaceKey = (
      await call("POST", `/api/workspaces/${ws.workspaceId}/credentials`, {as: ws.developer, body: {name: "ci"}})
    ).json
    expect((await call("GET", "/api/organization", {as: operator.token})).status).toBe(200)

    const wrongRoute = await call("DELETE", `/api/organization/credentials/${workspaceKey.credential.credentialId}`, {
      as: admin,
    })
    expect(wrongRoute.status).toBe(404)
    expect(wrongRoute.json.error).toBe("not_found")
    expect(
      await AccessCredentialModel.countDocuments({credentialId: workspaceKey.credential.credentialId, revokedAt: null}),
    ).toBe(1)
    // And the other way round: an operator key is not a workspace credential.
    const viaWorkspace = await call(
      "DELETE",
      `/api/workspaces/${ws.workspaceId}/credentials/${operator.credential.credentialId}`,
      {as: ws.owner},
    )
    expect(viaWorkspace.status).toBe(404)

    const revoked = await call("DELETE", `/api/organization/credentials/${operator.credential.credentialId}`, {
      as: admin,
    })
    expect(revoked.status).toBe(204)
    expect(revoked.text).toBe("")
    expect((await call("GET", "/api/organization/credentials", {as: admin})).json.items).toEqual([])
    expect((await call("GET", "/api/organization", {as: operator.token})).status).toBe(401)
    expect((await call("DELETE", "/api/organization/credentials/missing", {as: admin})).status).toBe(404)
  })
})
