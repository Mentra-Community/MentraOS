/**
 * @fileoverview Whether a verified token's session is still open, at Core's phone routes and at the routes that take
 * a website's or the CLI's token: what is refused, what `log` changes, what an unavailable database does, and what is logged.
 *
 * Safety: `localTestMongoUrl` (loopback only, random database, ignores `MONGO_URL`); dropped afterwards.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/session-check.integration.test.ts`
 */

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test} from "bun:test"
import crypto from "node:crypto"
import * as jose from "jose"
import * as client from "openid-client"

import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo, mongoReadinessCheck} from "../packages/core/src/connections/mongo.connection"
import {RefreshTokenModel} from "../packages/core/src/models/refresh-token.model"
import {RevokedJtiModel} from "../packages/core/src/models/revoked-jti.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {SESSION_CHECK_TIMEOUT_MS} from "../packages/core/src/services/account/session-check"
import {stopOidcBridge} from "../packages/core/src/services/oidc/bridge"
import * as oidcStore from "../packages/core/src/services/oidc/mongo-adapter"
import {createSession, refreshSession, revokeAllSessionsForUser} from "../packages/core/src/services/session.service"
import {createPortalSession} from "../packages/core/src/services/signin/browser-session.service"
import {resetIdpTokenCaches} from "../packages/core/src/services/signin/idp-tokens"
import {installFakeIdp, type FakeIdp} from "./support/fake-idp"
import {resetCoreKeyCaches} from "./support/key-caches"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {captureLogs} from "./support/log-capture"
import {Browser, CLI_CALLBACK, finishInteraction, routeOriginsToApp} from "./support/oidc-harness"
import {
  ADMIN_COOKIE,
  ADMIN_EMAIL,
  ADMIN_ORIGIN,
  applyEnv,
  coreAccessToken,
  HOSTED_ENV,
  OIDC_ISSUER,
  SUPABASE_ISSUER,
  SUPABASE_JWKS,
  SUPABASE_PROJECT,
  SUPABASE_SECRET,
} from "./support/signin-harness"

setDefaultTimeout(30_000)

const databaseUrl = localTestMongoUrl("session-check")
const miniappKeys = crypto.generateKeyPairSync("ed25519")
const der = (key: crypto.KeyObject, type: "pkcs8" | "spki") => key.export({type, format: "der"} as never).toString("base64")
const ENV = {
  ...HOSTED_ENV,
  REFRESH_TOKEN_PEPPER: "session-check-pepper",
  MENTRA_MINIAPP_JWT_PRIVATE_KEY: der(miniappKeys.privateKey, "pkcs8"),
  MENTRA_MINIAPP_JWT_PUBLIC_KEY: der(miniappKeys.publicKey, "spki"),
}
const ADDRESS = "203.0.113.9"
let verified = false
let app: ReturnType<typeof createApp>
let idp: FakeIdp
let restoreEnv: () => void = () => {}
let logs: ReturnType<typeof captureLogs>
const spies: {mockRestore(): void}[] = []

beforeAll(async () => {
  await connectMongo(databaseUrl)
  assertConnectedTo(databaseUrl, UserModel.db.name)
  verified = true
  await oidcStore.ensureOidcCollections()
  app = createApp({readinessChecks: [mongoReadinessCheck]})
})

afterAll(async () => {
  await stopOidcBridge()
  if (verified) {
    assertConnectedTo(databaseUrl, UserModel.db.name)
    await UserModel.db.dropDatabase()
  }
  await disconnectMongo()
  resetCoreKeyCaches()
})

beforeEach(async () => {
  restoreEnv = applyEnv(ENV)
  resetCoreKeyCaches()
  resetIdpTokenCaches()
  assertConnectedTo(databaseUrl, UserModel.db.name)
  await Promise.all([UserModel.deleteMany({}), RefreshTokenModel.deleteMany({}), RevokedJtiModel.deleteMany({})])
  idp = await installFakeIdp({issuer: SUPABASE_ISSUER, jwksUrl: SUPABASE_JWKS, hs256Secret: SUPABASE_SECRET, projectUrl: SUPABASE_PROJECT})
  for (const [sub, email] of [["supa-phone", "phone@example.com"], ["supa-admin", ADMIN_EMAIL], ["supa-dev", "dev@example.com"]] as const) {
    idp.registerUser({sub, email, emailConfirmed: true})
  }
  logs = captureLogs()
})

afterEach(() => {
  logs.restore()
  for (const spy of spies.splice(0)) spy.mockRestore()
  idp.restore()
  restoreEnv()
})

const enforce = () => {
  delete process.env.CLOUD_CORE_SESSION_CHECK
  delete process.env.CLOUD_CORE_STAFF_SESSION_CHECK
}

// === Phones ===

async function signIn(sub = "supa-phone") {
  const subjectToken = await idp.mint({sub, aud: "authenticated", email: "phone@example.com"})
  return createSession({subjectToken})
}

const phone = (path: string, token: string, body: unknown = {}) =>
  app.request(`https://core.test/api/client/auth/${path}`, {
    method: "POST",
    headers: {authorization: `Bearer ${token}`, "content-type": "application/json", "x-forwarded-for": ADDRESS},
    body: JSON.stringify(body),
  })
const runtimeToken = (token: string) => phone("runtime-token", token)
const miniappToken = (token: string) => phone("miniapp-token", token, {packageName: "com.example.notes"})

/** A phone token signed with Core's key and correct in every claim, for a session of the test's choosing. */
async function signedPhoneToken(claims: {sub: string; session_id: string; tenant_id?: string}): Promise<string> {
  const key = await jose.importPKCS8(`-----BEGIN PRIVATE KEY-----\n${process.env.MENTRA_JWT_PRIVATE_KEY}\n-----END PRIVATE KEY-----`, "EdDSA")
  const kid = jose.decodeProtectedHeader((await signIn()).access_token).kid
  const {sub, ...rest} = claims
  return new jose.SignJWT({tenant_id: "mentra", ...rest})
    .setProtectedHeader({alg: "EdDSA", kid})
    .setIssuer("cloud-core")
    .setAudience("cloud-core")
    .setSubject(sub)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key)
}

describe("a phone's session", () => {
  test("a signed-in phone gets its tokens, before and after a refresh, and nothing is reported", async () => {
    enforce()
    const first = await signIn()
    const second = await refreshSession({refreshToken: first.refresh_token})
    // The refresh keeps the session, so the token from before it works until it expires.
    for (const {access_token} of [first, second]) {
      expect((await runtimeToken(access_token)).status).toBe(200)
      expect((await miniappToken(access_token)).status).toBe(200)
    }
    expect(logs.named("session check")).toEqual([])
  })

  test("a correctly signed token without a session: recorded with `log`, refused otherwise", async () => {
    const {access_token} = await signIn()
    const {sub} = jose.decodeJwt(access_token)
    const token = await signedPhoneToken({sub: sub!, session_id: "sess_none"})
    expect((await runtimeToken(token)).status).toBe(200)
    expect(logs.named("session check")).toMatchObject([
      {kind: "phone", answer: "ended", outcome: "accept", mode: "log", mentraUserId: sub, session: "sess_none", address: ADDRESS},
    ])
    // Any other value refuses, a misspelled one included.
    process.env.CLOUD_CORE_SESSION_CHECK = "loge"
    expect((await runtimeToken(token)).status).toBe(400)
    enforce()
    for (const answer of [await runtimeToken(token), await miniappToken(token)]) {
      expect(answer.status).toBe(400)
      expect(await answer.json()).toMatchObject({error: "invalid_grant"})
    }
    expect(JSON.stringify(logs.lines)).not.toContain(token)
  })

  test("a session of another account or tenant is refused", async () => {
    enforce()
    const mine = jose.decodeJwt((await signIn()).access_token)
    const theirs = jose.decodeJwt((await signIn("supa-dev")).access_token)
    const session_id = theirs.session_id as string
    for (const token of [
      await signedPhoneToken({sub: mine.sub!, session_id}),
      await signedPhoneToken({sub: theirs.sub!, session_id, tenant_id: "other"}),
    ]) {
      expect((await runtimeToken(token)).status).toBe(400)
    }
    expect(logs.named("session check").map(line => line.answer)).toEqual(["other_account", "other_account"])
  })

  test("signing out ends it; signing out again still succeeds", async () => {
    enforce()
    const tokens = await signIn()
    const other = await refreshSession({refreshToken: tokens.refresh_token})
    expect((await phone("revoke", tokens.access_token)).status).toBe(200)
    // The other token of the same session was never blacklisted; its session is gone.
    expect((await runtimeToken(other.access_token)).status).toBe(400)
    expect((await phone("revoke", other.access_token)).status).toBe(200)
  })

  test("signing out everywhere ends the other phones' sessions at once and keeps this one", async () => {
    enforce()
    const [here, there] = [await signIn(), await signIn()]
    const {sub, session_id} = jose.decodeJwt(here.access_token)
    await revokeAllSessionsForUser({mentraUserId: sub!, exceptSessionId: session_id as string})
    expect((await runtimeToken(there.access_token)).status).toBe(400)
    expect((await runtimeToken(here.access_token)).status).toBe(200)
  })

  test("a session past its end is refused before Mongo removes it", async () => {
    enforce()
    const {access_token} = await signIn()
    await RefreshTokenModel.updateMany({}, {$set: {expiresAt: new Date(Date.now() - 1000)}})
    expect((await runtimeToken(access_token)).status).toBe(400)
  })

  test("a blocked account cannot refresh, and once its sessions are ended its token stops too", async () => {
    enforce()
    const tokens = await signIn()
    idp.registerUser({sub: "supa-phone", email: "phone@example.com", emailConfirmed: true})
    const inner = globalThis.fetch
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes("/admin/users/")) {
        return Response.json({id: "supa-phone", email: "phone@example.com", banned_until: new Date(Date.now() + 3_600_000).toISOString()})
      }
      return inner(input as RequestInfo, init)
    }) as never)
    spies.push(fetchSpy)
    await expect(refreshSession({refreshToken: tokens.refresh_token})).rejects.toThrow("account is blocked")
    await RefreshTokenModel.deleteMany({mentraUserId: jose.decodeJwt(tokens.access_token).sub})
    expect((await runtimeToken(tokens.access_token)).status).toBe(400)
  })

  test("a database that fails or never answers lets the phone through, after about a second at most", async () => {
    enforce()
    const {access_token} = await signIn()
    const answers = [() => Promise.reject(new Error("no primary")), () => new Promise(() => {})]
    for (const lean of answers) {
      const query = {read: () => query, maxTimeMS: () => query, lean}
      const spy = spyOn(RefreshTokenModel, "findOne").mockImplementation((() => query) as never)
      const started = Date.now()
      expect((await runtimeToken(access_token)).status).toBe(200)
      expect(Date.now() - started).toBeLessThan(SESSION_CHECK_TIMEOUT_MS + 1_000)
      spy.mockRestore()
    }
    expect(logs.named("session check").map(line => [line.answer, line.outcome])).toEqual([
      ["unavailable", "accept"],
      ["unavailable", "accept"],
    ])
  })
})

// === Websites and the CLI ===

/** Sign the CLI in through Core's sign-in server. */
async function cliSignIn(mentraUserId: string) {
  const restore = routeOriginsToApp(app, [OIDC_ISSUER])
  try {
    const config = await client.discovery(new URL(OIDC_ISSUER), "mentra-cli", {id_token_signed_response_alg: "EdDSA"}, client.None())
    const verifier = client.randomPKCECodeVerifier()
    const state = client.randomState()
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: CLI_CALLBACK,
      scope: "openid email profile",
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
    })
    const browser = new Browser(app)
    const back = (location: URL) => location.href.startsWith(CLI_CALLBACK)
    let step = await browser.follow(url.href, location => back(location) || location.pathname.startsWith("/interaction/"))
    if ("stoppedAt" in step && !back(step.stoppedAt)) {
      step = await browser.follow((await finishInteraction(step.stoppedAt, mentraUserId)).href, back)
    }
    if (!("stoppedAt" in step)) throw new Error("the CLI's sign-in did not complete")
    const tokens = await client.authorizationCodeGrant(config, step.stoppedAt, {pkceCodeVerifier: verifier, expectedState: state})
    const again = (path: () => Promise<unknown>) => async () => {
      const undo = routeOriginsToApp(app, [OIDC_ISSUER])
      try {
        return await path()
      } finally {
        undo()
      }
    }
    return {
      token: tokens.access_token,
      refresh: again(() => client.refreshTokenGrant(config, tokens.refresh_token!)) as () => Promise<{access_token: string}>,
      signOut: again(() => client.tokenRevocation(config, tokens.refresh_token!)),
    }
  } finally {
    restore()
  }
}

/** The account behind `sub`, recorded as a sign-in records it. */
async function account(sub: string, email: string): Promise<string> {
  return jose.decodeJwt(await coreAccessToken({sub, email, emailVerified: true})).sub!
}

const adminMe = (headers: Record<string, string>) =>
  app.request(`${ADMIN_ORIGIN}/api/admin/me?q=secret-search`, {headers: {"x-forwarded-for": `198.51.100.1, ${ADDRESS}`, ...headers}})
const bearer = (token: string) => ({authorization: `Bearer ${token}`})

describe("a staff member's or developer's token", () => {
  test("a real sign-in works, also after a refresh, and stops when signed out", async () => {
    enforce()
    const cli = await cliSignIn(await account("supa-admin", ADMIN_EMAIL))
    expect(jose.decodeJwt(cli.token).mentra_grant).toBeString()
    expect((await adminMe(bearer(cli.token))).status).toBe(200)
    const renewed = await cli.refresh()
    expect((await adminMe(bearer(renewed.access_token))).status).toBe(200)
    expect(logs.named("session check")).toEqual([])
    await oidcStore.revokeProviderSessionsAndGrants(jose.decodeJwt(cli.token).sub!)
    expect((await adminMe(bearer(renewed.access_token))).status).toBe(401)
  })

  test("signing out in the CLI ends its token at once", async () => {
    enforce()
    const cli = await cliSignIn(await account("supa-admin", ADMIN_EMAIL))
    await cli.signOut()
    expect((await adminMe(bearer(cli.token))).status).toBe(401)
  })

  test("a correctly signed token naming no sign-in, or one that doesn't exist: recorded with `log`, refused otherwise", async () => {
    const plain = await coreAccessToken({sub: "supa-admin", email: ADMIN_EMAIL, emailVerified: true})
    const unknown = await coreAccessToken({sub: "supa-admin", email: ADMIN_EMAIL, emailVerified: true, claims: {mentra_grant: "none"}})
    for (const token of [plain, unknown]) expect((await adminMe(bearer(token))).status).toBe(200)
    expect(logs.named("session check").map(line => [line.kind, line.answer, line.outcome])).toEqual([
      ["staff", "unnamed", "accept"],
      ["staff", "ended", "accept"],
    ])
    delete process.env.CLOUD_CORE_STAFF_SESSION_CHECK
    for (const token of [plain, unknown]) expect((await adminMe(bearer(token))).status).toBe(401)
    // The two settings are separate: a developer's token is still only recorded.
    const developer = await coreAccessToken({sub: "supa-dev", email: "dev@example.com", emailVerified: true})
    expect((await adminMe(bearer(developer))).status).toBe(200)
    expect(logs.named("session check").at(-1)).toMatchObject({kind: "web", answer: "unnamed", outcome: "accept"})
  })

  test("another person's sign-in, or another client's, does not vouch for a token", async () => {
    enforce()
    const mine = await cliSignIn(await account("supa-dev", "dev@example.com"))
    const mentra_grant = jose.decodeJwt(mine.token).mentra_grant
    const admin = await coreAccessToken({sub: "supa-admin", email: ADMIN_EMAIL, emailVerified: true, clientId: "mentra-cli", claims: {mentra_grant}})
    const console = await coreAccessToken({sub: "supa-dev", email: "dev@example.com", emailVerified: true, clientId: "console", claims: {mentra_grant}})
    for (const token of [admin, console]) expect((await adminMe(bearer(token))).status).toBe(401)
  })

  test("without an answer from the database staff get a 503, everyone else goes on", async () => {
    enforce()
    const admin = await cliSignIn(await account("supa-admin", ADMIN_EMAIL))
    const developer = await cliSignIn(await account("supa-dev", "dev@example.com"))
    spies.push(spyOn(oidcStore, "findGrant").mockImplementation(() => Promise.reject(new Error("no primary"))))
    expect((await adminMe(bearer(admin.token))).status).toBe(503)
    expect((await adminMe(bearer(developer.token))).status).toBe(200)
  })
})

// === What is logged ===

describe("log lines", () => {
  test("every token issued to a phone: account, session, address and the token's ID, never the token", async () => {
    const {access_token} = await signIn()
    const {sub, session_id} = jose.decodeJwt(access_token)
    const runtime = ((await (await runtimeToken(access_token)).json()) as {access_token: string}).access_token
    const miniapp = ((await (await miniappToken(access_token)).json()) as {token: string}).token
    const who = {mentraUserId: sub, sessionId: session_id, address: ADDRESS}
    expect(logs.named("runtime token issued")).toMatchObject([{...who, tokenId: jose.decodeJwt(runtime).jti}])
    expect(logs.named("miniapp token issued")).toMatchObject([
      {...who, packageName: "com.example.notes", tokenId: jose.decodeJwt(miniapp).jti},
    ])
    const written = JSON.stringify(logs.lines)
    for (const token of [access_token, runtime, miniapp]) expect(written).not.toContain(token)
  })

  test("every request answered for staff, reads included, and no one else's", async () => {
    const mentraUserId = await account("supa-admin", ADMIN_EMAIL)
    const identity = {mentraUserId, tenantId: "mentra", sourceId: "mentra", subject: "supa-admin", email: ADMIN_EMAIL, emailVerified: true, authTime: new Date()}
    const {cookieValue} = await createPortalSession("admin", identity)
    logs.clear()
    expect((await adminMe({cookie: `${ADMIN_COOKIE}=${cookieValue}`})).status).toBe(200)
    expect(logs.named("staff request")).toMatchObject([
      {mentraUserId, via: "session", sessionId: expect.any(String), address: ADDRESS, status: 200},
    ])
    const written = JSON.stringify(logs.lines)
    for (const hidden of ["secret-search", cookieValue]) expect(written).not.toContain(hidden)

    logs.clear()
    await adminMe(bearer(await coreAccessToken({sub: "supa-dev", email: "dev@example.com", emailVerified: true})))
    expect(logs.named("staff request")).toEqual([])
  })
})
