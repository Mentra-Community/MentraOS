/**
 * @fileoverview Which sign-ins a subject token can still open a phone session for (`subject-session.ts`): none that
 * has ended, every one that stands, and what happens when Supabase or the database gives no answer.
 *
 * Safety: `localTestMongoUrl` (loopback only, random database, ignores `MONGO_URL`); dropped afterwards.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/subject-session.integration.test.ts`
 */

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test} from "bun:test"
import crypto from "node:crypto"
import * as jose from "jose"

import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo, mongoReadinessCheck} from "../packages/core/src/connections/mongo.connection"
import {OemModel} from "../packages/core/src/models/oem.model"
import {RefreshTokenModel} from "../packages/core/src/models/refresh-token.model"
import {RevokedJtiModel} from "../packages/core/src/models/revoked-jti.model"
import {SeenJtiModel} from "../packages/core/src/models/seen-jti.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {changePassword, finishDueSessionEnds, login, resetPassword} from "../packages/core/src/services/account/account.service"
import {issueEmailCode} from "../packages/core/src/services/account/one-time-code.service"
import {AccountEmailModel} from "../packages/core/src/models/account-email.model"
import {lockTimes, withAccountLock} from "../packages/core/src/services/account/account-lock"
import {findUserByEmail, getUserById} from "../packages/core/src/services/account/gotrue.client"
import {resetAccountRateLimits} from "../packages/core/src/api/account/rate-limit"
import {ensureOidcCollections} from "../packages/core/src/services/oidc/mongo-adapter"
import {stopOidcBridge} from "../packages/core/src/services/oidc/bridge"
import {refreshSession, revokeAllSessionsForUser} from "../packages/core/src/services/session.service"
import {resetIdpTokenCaches, verifySupabaseHandoffToken} from "../packages/core/src/services/signin/idp-tokens"
import {installFakeIdp, type FakeIdp} from "./support/fake-idp"
import {resetCoreKeyCaches} from "./support/key-caches"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {captureLogs} from "./support/log-capture"
import {applyEnv, HOSTED_ENV, SUPABASE_ISSUER, SUPABASE_JWKS, SUPABASE_PROJECT, SUPABASE_SECRET} from "./support/signin-harness"

setDefaultTimeout(30_000)

const databaseUrl = localTestMongoUrl("subject-session")
const SUB = "supa-phone"
const EMAIL = "phone@example.com"
const LEGACY_SECRET = "subject-session-legacy-secret-of-sufficient-length"
const accountKeys = crypto.generateKeyPairSync("ed25519")
const der = (key: crypto.KeyObject, type: "pkcs8" | "spki") => key.export({type, format: "der"} as never).toString("base64")
const ENV = {
  ...HOSTED_ENV,
  REFRESH_TOKEN_PEPPER: "subject-session-pepper",
  MENTRA_CORE_JWT_SECRET: LEGACY_SECRET,
  MENTRA_ACCOUNT_JWT_PRIVATE_KEY: der(accountKeys.privateKey, "pkcs8"),
  MENTRA_ACCOUNT_JWT_PUBLIC_KEY: der(accountKeys.publicKey, "spki"),
  // The setting the servers run with today: the rule here must not depend on it.
  CLOUD_CORE_SESSION_CHECK: "log",
}
let verified = false
let app: ReturnType<typeof createApp>
let idp: FakeIdp
let logs: ReturnType<typeof captureLogs>
let restoreEnv: () => void = () => {}
const spies: {mockRestore(): void}[] = []
const nowSec = () => Math.floor(Date.now() / 1000)

beforeAll(async () => {
  await connectMongo(databaseUrl)
  assertConnectedTo(databaseUrl, UserModel.db.name)
  verified = true
  await Promise.all([ensureOidcCollections(), SeenJtiModel.syncIndexes()])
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
  resetAccountRateLimits()
  assertConnectedTo(databaseUrl, UserModel.db.name)
  await Promise.all([UserModel, RefreshTokenModel, RevokedJtiModel, SeenJtiModel, OemModel].map(model => (model as typeof UserModel).deleteMany({})))
  // As the startup migration registers Mentra's own account backend.
  await OemModel.create({tenantId: "mentra", displayName: "Mentra", publicKeyMode: "static", publicKey: `-----BEGIN PUBLIC KEY-----\n${ENV.MENTRA_ACCOUNT_JWT_PUBLIC_KEY}\n-----END PUBLIC KEY-----`})
  idp = await installFakeIdp({issuer: SUPABASE_ISSUER, jwksUrl: SUPABASE_JWKS, hs256Secret: SUPABASE_SECRET, projectUrl: SUPABASE_PROJECT})
  idp.registerUser({sub: SUB, email: EMAIL, emailConfirmed: true, password: "old-password"} as never)
  logs = captureLogs()
})

const usualLockTimes = {...lockTimes}
afterEach(() => {
  Object.assign(lockTimes, usualLockTimes)
  logs.restore()
  for (const spy of spies.splice(0)) spy.mockRestore()
  idp.restore()
  restoreEnv()
})

/** A Supabase sign-in: its access token, as the phone holds it. `startedAt` in seconds. */
async function supabaseSignIn(startedAt = nowSec()) {
  const session = idp.startSession(SUB, null, startedAt)
  const token = await idp.mint({
    sub: SUB,
    aud: "authenticated",
    email: EMAIL,
    session_id: session.sessionId,
    amr: [{method: "password", timestamp: startedAt}],
  })
  return {token, session}
}

const exchange = (subjectToken: string) =>
  app.request("https://core.test/api/client/auth/exchange", {
    method: "POST",
    headers: {"content-type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: subjectToken,
    }).toString(),
  })

async function open(subjectToken: string): Promise<{access_token: string; refresh_token: string; userId: string; sessionId: string}> {
  const response = await exchange(subjectToken)
  expect(response.status).toBe(200)
  const tokens = (await response.json()) as {access_token: string; refresh_token: string}
  const claims = jose.decodeJwt(tokens.access_token)
  return {...tokens, userId: claims.sub!, sessionId: claims.session_id as string}
}

/** Refused for good, as the phone understands it, and no session left behind. */
async function expectRefused(response: Response, sessions = 0) {
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({error: "invalid_grant"})
  expect(await RefreshTokenModel.countDocuments({})).toBe(sessions)
}

const subjectToken = (accessToken: string) =>
  app.request("https://core.test/api/account/subject-token", {method: "POST", headers: {authorization: `Bearer ${accessToken}`}})
const mintedSubjectToken = async (accessToken: string) => ((await (await subjectToken(accessToken)).json()) as {token: string}).token

/** Make Supabase's `GET /user` answer this. */
function userAnswers(answer: () => Promise<Response>) {
  const inner = globalThis.fetch
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    return url.endsWith("/auth/v1/user") ? answer() : inner(input as RequestInfo, init)
  }) as never)
  spies.push(spy)
}

/** A revocation at `at` that ended the Supabase sessions too. */
const setRevokedAt = (userId: string, at: number) =>
  UserModel.updateOne({mentraUserId: userId}, {$set: {webSignInsRevokedAt: new Date(at), idpSessionsEndedFor: new Date(at)}})

describe("a Supabase token", () => {
  test("opens sessions while its session stands, again and again", async () => {
    const {token} = await supabaseSignIn()
    await open(token)
    await open(token)
    expect(logs.named("subject token refused: its sign-in has ended")).toEqual([])
  })

  test("signing out everywhere: refused, and a new sign-in in the same second works", async () => {
    const old = await supabaseSignIn(nowSec() - 600)
    const {userId} = await open(old.token)
    await revokeAllSessionsForUser({mentraUserId: userId})
    await expectRefused(await exchange(old.token))
    // Supabase rounds the start down to its second, so it can read as before the sign-out.
    await open((await supabaseSignIn(nowSec())).token)
  })

  test("signing out everywhere while Supabase could not end its sessions: still refused", async () => {
    const {token} = await supabaseSignIn(nowSec() - 600)
    const {userId} = await open(token)
    idp.failLogout = true
    await revokeAllSessionsForUser({mentraUserId: userId})
    await expectRefused(await exchange(token))
  })

  test("signed out at Supabase alone: refused", async () => {
    const {token, session} = await supabaseSignIn()
    session.endedAt = Date.now()
    await expectRefused(await exchange(token))
  })

  test("a password reset: the old token is refused, the reset's own sign-in works", async () => {
    const {token} = await supabaseSignIn(nowSec() - 600)
    await open(token)
    const code = await issueEmailCode({purpose: "password_reset", subject: EMAIL, ttlSec: 900, payload: {userId: SUB}})
    const fresh = await resetPassword(EMAIL, code, "new-password")
    await expectRefused(await exchange(token), 1)
    expect((await subjectToken(fresh.access_token)).status).toBe(200)
    await login(EMAIL, "new-password")
  })

  test("clocks up to half a minute apart: a sign-in that exists is accepted", async () => {
    const {userId} = await open((await supabaseSignIn()).token)
    for (const apart of [-25, 25]) {
      await setRevokedAt(userId, (nowSec() - apart) * 1000)
      await open((await supabaseSignIn()).token)
    }
  })

  describe("Supabase gives no clear answer", () => {
    const silent = () => userAnswers(async () => Response.json({message: "upstream"}, {status: 503}))

    test("the phone is let in when it signed in after the sign-out, or never signed out", async () => {
      silent()
      const {token} = await supabaseSignIn()
      const {userId} = await open(token)
      await setRevokedAt(userId, Date.now() - 120_000)
      await open(token)
    })

    test("refused when it signed in before the sign-out", async () => {
      const {token} = await supabaseSignIn(nowSec() - 600)
      const {userId} = await open(token)
      await setRevokedAt(userId, Date.now())
      silent()
      await expectRefused(await exchange(token), 1)
    })

    test("a sign-in right after the sign-out is let in at once", async () => {
      const {userId} = await open((await supabaseSignIn(nowSec() - 60)).token)
      silent()
      for (const secondsAgo of [0, 1, 5, 29]) {
        const {token} = await supabaseSignIn(nowSec() - secondsAgo)
        await setRevokedAt(userId, (nowSec() - secondsAgo) * 1000)
        await open(token)
      }
    })

    test("just before the sign-out: asked to try again, not signed out", async () => {
      const {token} = await supabaseSignIn(nowSec() - 5)
      const {userId} = await open(token)
      await setRevokedAt(userId, Date.now())
      silent()
      expect((await exchange(token)).status).toBe(503)
      spies.pop()!.mockRestore()
      await open(token)
    })

    test("other refusals and errors are not taken for an ended session", async () => {
      const {token} = await supabaseSignIn()
      for (const answer of [
        async () => Response.json({error_code: "bad_jwt"}, {status: 403}),
        async () => Response.json({error_code: "over_request_rate_limit"}, {status: 429}),
        async () => new Response("<html>", {status: 403}),
        () => Promise.reject(new Error("offline")),
      ]) {
        userAnswers(answer as never)
        await open(token)
        spies.pop()!.mockRestore()
      }
    })
  })

  test("a sign-out while the exchange is running leaves no session behind", async () => {
    const {token} = await supabaseSignIn()
    const {userId} = await open(token)
    await RefreshTokenModel.deleteMany({})
    const create = RefreshTokenModel.create.bind(RefreshTokenModel)
    // The sign-out runs after the checks and before this session is written: its delete cannot see it.
    const spy = spyOn(RefreshTokenModel, "create").mockImplementation((async (doc: never) => {
      await setRevokedAt(userId, Date.now())
      return create(doc)
    }) as never)
    spies.push(spy)
    await expectRefused(await exchange(token))
  })
})

describe("Core's own subject token", () => {
  test("a signed-in phone gets one and exchanges it, once", async () => {
    const {access_token} = await open((await supabaseSignIn()).token)
    const token = await mintedSubjectToken(access_token)
    await open(token)
    await expectRefused(await exchange(token), 2)
  })

  test("an access token whose session has ended opens nothing, whatever the session check is set to", async () => {
    const {access_token, userId} = await open((await supabaseSignIn()).token)
    await revokeAllSessionsForUser({mentraUserId: userId})
    await expectRefused(await exchange(await mintedSubjectToken(access_token)))
  })

  test("one fetched just before the sign-out opens nothing after it", async () => {
    const {access_token, userId} = await open((await supabaseSignIn()).token)
    const token = await mintedSubjectToken(access_token)
    await revokeAllSessionsForUser({mentraUserId: userId})
    await expectRefused(await exchange(token))
  })

  test("the phone that keeps its session through a password change or a sign-out of the others still can", async () => {
    const {access_token, userId, sessionId} = await open((await supabaseSignIn(nowSec() - 600)).token)
    const before = await mintedSubjectToken(access_token)
    await revokeAllSessionsForUser({mentraUserId: userId, exceptSessionId: sessionId})
    await open(before)
    await open(await mintedSubjectToken(access_token))
  })

  test("a password change on this phone while its exchange is running: accepted; a sign-out of it: refused", async () => {
    const {access_token, userId, sessionId} = await open((await supabaseSignIn(nowSec() - 600)).token)
    const create = RefreshTokenModel.create.bind(RefreshTokenModel)
    let keep: string | undefined = sessionId
    const spy = spyOn(RefreshTokenModel, "create").mockImplementation((async (doc: never) => {
      await revokeAllSessionsForUser({mentraUserId: userId, exceptSessionId: keep})
      return create(doc)
    }) as never)
    spies.push(spy)
    await open(await mintedSubjectToken(access_token))
    const token = await mintedSubjectToken(access_token)
    keep = undefined
    await expectRefused(await exchange(token))
  })

  test("another account's session does not count", async () => {
    idp.registerUser({sub: "supa-other", email: "other@example.com", emailConfirmed: true})
    const mine = await open((await supabaseSignIn()).token)
    const token = await mintedSubjectToken(mine.access_token)
    await RefreshTokenModel.updateOne({sessionId: mine.sessionId}, {$set: {mentraUserId: "mu_someone_else"}})
    await expectRefused(await exchange(token), 1)
  })
})

describe("a legacy mentra-core token", () => {
  const legacy = (iat: number) =>
    new jose.SignJWT({}).setProtectedHeader({alg: "HS256"}).setSubject(SUB).setIssuedAt(iat).setExpirationTime(iat + 3600).sign(new TextEncoder().encode(LEGACY_SECRET))

  test("issued before the sign-out: refused; after it, in the same second too: accepted", async () => {
    const old = await legacy(nowSec() - 60)
    const {userId} = await open(old)
    await revokeAllSessionsForUser({mentraUserId: userId})
    await expectRefused(await exchange(old))
    await open(await legacy(nowSec()))
  })
})

/** Run `step` once, just before (or just after) the first request whose address contains `match`. */
function during(match: string, step: () => Promise<unknown>, when: "before" | "after" = "before") {
  const inner = globalThis.fetch
  let done = false
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (done || !url.includes(match)) return inner(input as RequestInfo, init)
    done = true
    if (when === "before") await step()
    const response = await inner(input as RequestInfo, init)
    if (when === "after") await step()
    return response
  }) as never)
  spies.push(spy)
  return () => done
}

describe("a sign-in from just before the sign-out", () => {
  test("Supabase could not end its sessions: asked to try again, and in once a later sign-out has worked through", async () => {
    const {token} = await supabaseSignIn(nowSec() - 10)
    const {userId} = await open(token)
    idp.failLogout = true
    await revokeAllSessionsForUser({mentraUserId: userId})
    expect((await exchange(token)).status).toBe(503)
    expect(await RefreshTokenModel.countDocuments({})).toBe(0)
    idp.failLogout = false
    await revokeAllSessionsForUser({mentraUserId: userId})
    await expectRefused(await exchange(token))
    await open((await supabaseSignIn()).token)
  })

  test("exchanged while Supabase is still ending the sessions: no session is left", async () => {
    const {token} = await supabaseSignIn(nowSec() - 10)
    const {userId} = await open(token)
    let status = 0
    during("/rpc/end_user_sessions", async () => { status = (await exchange(token)).status })
    await revokeAllSessionsForUser({mentraUserId: userId})
    expect(status).toBe(503)
    expect(await RefreshTokenModel.countDocuments({})).toBe(0)
  })
})

describe("Core's own sign-in", () => {
  test("credentials checked just before a sign-out open nothing after it; the next sign-in works", async () => {
    const {userId} = await open((await supabaseSignIn(nowSec() - 600)).token)
    during("grant_type=password", () => revokeAllSessionsForUser({mentraUserId: userId}), "after")
    await expect(login(EMAIL, "old-password")).rejects.toMatchObject({httpStatus: 503})
    expect(await RefreshTokenModel.countDocuments({})).toBe(0)
    await login(EMAIL, "old-password")
    expect(await RefreshTokenModel.countDocuments({})).toBe(1)
  })

  test("a sign-out while its session is being written leaves none behind", async () => {
    const {userId} = await open((await supabaseSignIn(nowSec() - 600)).token)
    await RefreshTokenModel.deleteMany({})
    const create = RefreshTokenModel.create.bind(RefreshTokenModel)
    spies.push(spyOn(RefreshTokenModel, "create").mockImplementation((async (doc: never) => {
      await setRevokedAt(userId, Date.now())
      return create(doc)
    }) as never))
    await expect(login(EMAIL, "old-password")).rejects.toMatchObject({httpStatus: 503})
    expect(await RefreshTokenModel.countDocuments({})).toBe(0)
  })
})

describe("an email change", () => {
  const NEW = "other@example.com"
  const post = (path: string, accessToken: string, body: unknown) =>
    app.request(`https://core.test/api/account/email/${path}`, {
      method: "POST",
      headers: {authorization: `Bearer ${accessToken}`, "content-type": "application/json"},
      body: JSON.stringify(body),
    })
  const confirm = (accessToken: string, code: string) => post("change/confirm", accessToken, {code})
  const changeCode = (requestedAt?: number) =>
    issueEmailCode({purpose: "email_change", subject: SUB, ttlSec: 900, payload: {newEmail: NEW, ...(requestedAt ? {requestedAt} : {})}})
  const address = async () => (await getUserById(SUB))?.email
  const signedIn = async () => { const t = await login(EMAIL, "old-password"); return {access: t.access_token, userId: jose.decodeJwt(t.access_token).sub!} }

  test("confirmed by the signed-in phone: applied", async () => {
    const {access} = await signedIn()
    expect((await confirm(access, await changeCode(Date.now()))).status).toBe(204)
    expect(await address()).toBe(NEW)
  })

  test("a password reset or a sign-out everywhere cancels it, for the old access token and for a new sign-in", async () => {
    for (const requestedAt of [undefined, Date.now()]) {
      const {access, userId} = await signedIn()
      const [one, two] = [await changeCode(requestedAt), await changeCode(requestedAt)]
      await revokeAllSessionsForUser({mentraUserId: userId})
      expect((await confirm(access, one)).status).toBe(400)
      expect((await confirm((await signedIn()).access, two)).status).toBe(400)
    }
    const {access} = await signedIn()
    const code = await changeCode(Date.now())
    await resetPassword(EMAIL, await issueEmailCode({purpose: "password_reset", subject: EMAIL, ttlSec: 900, payload: {userId: SUB}}), "new-password")
    expect((await confirm(access, code)).status).toBe(400)
    expect(await address()).toBe(EMAIL)
  })

  test("a password change on the phone that stays signed in cancels it too", async () => {
    const {access, userId} = await signedIn()
    const code = await changeCode(Date.now())
    await changePassword(userId, SUB, "old-password", "new-password", EMAIL, jose.decodeJwt(access).session_id as string)
    expect((await confirm(access, code)).status).toBe(400)
    expect(await address()).toBe(EMAIL)
  })

  test("requested with the old password while the sign-out runs, code sent after it: refused", async () => {
    const {userId} = await signedIn()
    const requestedAt = Date.now()
    await revokeAllSessionsForUser({mentraUserId: userId})
    expect((await confirm((await signedIn()).access, await changeCode(requestedAt))).status).toBe(400)
  })

  test("requested or confirmed with an ended session: refused, and the code stays unused", async () => {
    const {access} = await signedIn()
    const code = await changeCode(Date.now())
    await RefreshTokenModel.deleteMany({})
    expect((await post("change", access, {newEmail: NEW, password: "old-password"})).status).toBe(400)
    expect((await confirm(access, code)).status).toBe(400)
    expect(await address()).toBe(EMAIL)
    expect((await confirm((await signedIn()).access, code)).status).toBe(204)
  })

  test("signing out everywhere while a confirmed change is being applied: that change stands, any other one asked for before is refused", async () => {
    const {access, userId} = await signedIn()
    const [code, other] = [await changeCode(Date.now()), await changeCode(Date.now())]
    const inner = globalThis.fetch
    let ran = false
    spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes("/admin/users/") && init?.method === "PUT" && String(init.body).includes(NEW)) {
        ran = true
        await UserModel.updateOne({mentraUserId: userId}, {$set: {webSignInsRevokedAt: new Date()}})
      }
      return inner(input as RequestInfo, init)
    }) as never))
    expect((await confirm(access, code)).status).toBe(204)
    expect(ran).toBe(true)
    expect(await address()).toBe(NEW)
    expect((await confirm(access, other)).status).toBe(400)
  })
})

describe("one credential change at a time", () => {
  const NEW = "other@example.com"
  const signedIn = async (password = "old-password") => {
    const {access_token: access} = await login(EMAIL, password)
    const claims = jose.decodeJwt(access)
    return {access, userId: claims.sub!, sessionId: claims.session_id as string}
  }
  const call = (path: string, access: string | null, body: unknown) =>
    app.request(`https://core.test/api/account${path}`, {
      method: "POST",
      headers: {...(access ? {authorization: `Bearer ${access}`} : {}), "content-type": "application/json"},
      body: JSON.stringify(body),
    })
  const changeCode = (newEmail: string) =>
    issueEmailCode({purpose: "email_change", subject: SUB, ttlSec: 900, payload: {newEmail, requestedAt: Date.now()}})
  const resetCode = (email = EMAIL) => issueEmailCode({purpose: "password_reset", subject: email, ttlSec: 900, payload: {userId: SUB}})
  const reset = (code: string, newPassword: string, email = EMAIL) => call("/password/reset", null, {email, code, newPassword, signIn: false})
  const changeTo = (access: string, newPassword: string) => call("/password/change", access, {currentPassword: "old-password", newPassword})
  const address = async () => (await getUserById(SUB))?.email
  const cancel = (userId: string) => UserModel.updateOne({mentraUserId: userId}, {$set: {emailChangesCancelledAt: new Date()}})
  const signsIn = (password: string) => login(EMAIL, password).then(() => true, () => false)
  const lockOf = async (userId: string) => (await UserModel.findOne({mentraUserId: userId}).lean())?.credentialLock
  /** As another Core process holds it. */
  const heldElsewhere = (userId: string, ms: number) =>
    UserModel.updateOne({mentraUserId: userId}, {$set: {credentialLock: {id: "elsewhere", until: new Date(Date.now() + ms)}}})
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  type Write = (go: () => Promise<Response>, signal?: AbortSignal | null) => Promise<Response>
  /** Handle the directory writes whose body contains one of these texts. */
  function onWrites(steps: Record<string, Write>) {
    const inner = globalThis.fetch
    spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      const go = () => inner(input as RequestInfo, {...init, signal: undefined})
      const text = url.includes("/admin/users/") && init?.method === "PUT" && Object.keys(steps).find(t => String(init.body).includes(t))
      return text ? steps[text]!(go, init?.signal) : inner(input as RequestInfo, init)
    }) as never))
  }
  const onWrite = (text: string, step: Write) => onWrites({[text]: step})
  /** No answer until the caller gives up; Supabase applies it `lateMs` after that. */
  const landsLate = (lateMs: number) => (go: () => Promise<Response>, signal?: AbortSignal | null) =>
    new Promise<Response>((_resolve, reject) =>
      signal!.addEventListener("abort", () => {
        setTimeout(() => void go(), lateMs)
        reject(signal!.reason)
      }),
    )

  test("a reset during a password change waits for it, and its password is the one that stays", async () => {
    const other = await signedIn()
    const code = await resetCode()
    let resetting: Promise<Response> | undefined
    onWrite("change-password", async go => {
      resetting = Promise.resolve(reset(code, "reset-password"))
      await wait(300)
      return go()
    })
    expect((await changeTo(other.access, "change-password")).status).toBe(204)
    expect((await resetting!).status).toBe(200)
    expect(await signsIn("change-password")).toBe(false)
    expect(await signsIn("reset-password")).toBe(true)
    expect(await RefreshTokenModel.countDocuments({sessionId: other.sessionId})).toBe(0)
    expect(await lockOf(other.userId)).toBeUndefined()
  })

  test("a password or email change that got the lock after a reset is refused: its session has ended", async () => {
    const {access, userId} = await signedIn()
    const code = await changeCode(NEW)
    await heldElsewhere(userId, 600)
    const waiting = [Promise.resolve(changeTo(access, "change-password")), Promise.resolve(call("/email/change/confirm", access, {code}))]
    await wait(200)
    await RefreshTokenModel.deleteMany({})
    for (const response of await Promise.all(waiting)) expect(response.status).toBe(400)
    expect(await signsIn("old-password")).toBe(true)
    expect(await address()).toBe(EMAIL)
  })

  test("a write that lands after Core gave up on it comes before the next change", async () => {
    Object.assign(lockTimes, {ttlMs: 1500, writeMs: 200})
    const {access} = await signedIn()
    const code = await resetCode()
    onWrite("late-password", landsLate(600))
    expect((await changeTo(access, "late-password")).status).toBe(503)
    expect((await reset(code, "reset-password")).status).toBe(200)
    await wait(800)
    expect(await signsIn("late-password")).toBe(false)
    expect(await signsIn("reset-password")).toBe(true)
  })

  test("work that outlived its lock writes nothing", async () => {
    Object.assign(lockTimes, {ttlMs: 200})
    const {userId} = await signedIn()
    let wrote = false
    const work = withAccountLock({mentraUserId: userId, waitMs: 0}, async lock => {
      await wait(400)
      await lock.write(async () => { wrote = true })
    })
    await expect(work).rejects.toMatchObject({httpStatus: 503})
    expect(wrote).toBe(false)
    // Nor when somebody else holds it by then, whose lock stays theirs.
    const taken = withAccountLock({mentraUserId: userId, waitMs: 0}, async lock => {
      await heldElsewhere(userId, 60_000)
      await lock.write(async () => { wrote = true })
    })
    await expect(taken).rejects.toMatchObject({httpStatus: 503})
    expect(wrote).toBe(false)
    expect((await lockOf(userId))?.id).toBe("elsewhere")
  })

  test("the lock is held elsewhere: try again, nothing changed, and the reset code still works afterwards", async () => {
    Object.assign(lockTimes, {resetWaitMs: 400, changeWaitMs: 200})
    const {access, userId} = await signedIn()
    const [code, change] = [await resetCode(), await changeCode(NEW)]
    await heldElsewhere(userId, 60_000)
    for (const response of [
      await reset(code, "reset-password"),
      await changeTo(access, "change-password"),
      await call("/email/change/confirm", access, {code: change}),
    ]) {
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({error: "server_error"})
    }
    expect(await signsIn("old-password")).toBe(true)
    // A holder that crashed: its lock runs out.
    await heldElsewhere(userId, 200)
    expect((await reset(code, "reset-password")).status).toBe(200)
    expect(await signsIn("reset-password")).toBe(true)
  })

  test("a reset that Supabase did not confirm is no success, and a refused password frees the lock", async () => {
    Object.assign(lockTimes, {ttlMs: 500})
    const {userId} = await signedIn()
    onWrites({
      "lost-password": async () => { throw new Error("offline") },
      weak: async () => Response.json({msg: "Password is too weak"}, {status: 422}),
    })
    expect((await reset(await resetCode(), "lost-password")).status).toBe(503)
    expect(await lockOf(userId)).toBeTruthy()
    expect((await reset(await resetCode(), "weak")).status).toBe(400)
    expect(await lockOf(userId)).toBeUndefined()
  })

  test("a password that was set without a timely answer still ends the sessions it would have ended", async () => {
    Object.assign(lockTimes, {ttlMs: 500, writeMs: 200})
    const setButUnanswered: Write = async (go, signal) => {
      await go()
      return new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)))
    }
    onWrites({
      "reset-password": setButUnanswered,
      "change-password": setButUnanswered,
      weak: async () => Response.json({msg: "Password is too weak"}, {status: 422}),
    })
    const open = async () => (await RefreshTokenModel.find({}).lean()).map(session => session.sessionId as string)
    const [mine, other] = [await signedIn(), await signedIn()]
    expect((await changeTo(mine.access, "change-password")).status).toBe(503)
    expect(await open()).toEqual([mine.sessionId])
    expect((await reset(await resetCode(), "reset-password")).status).toBe(503)
    expect(await open()).toEqual([])
    await wait(500)
    const revokedAt = (await UserModel.findOne({mentraUserId: other.userId}).lean())?.webSignInsRevokedAt
    expect(revokedAt).toBeTruthy()
    // A password that was refused ends nothing.
    const {sessionId} = await signedIn("reset-password")
    expect((await reset(await resetCode(), "weak")).status).toBe(400)
    expect(await open()).toEqual([sessionId])
    expect((await UserModel.findOne({mentraUserId: other.userId}).lean())?.webSignInsRevokedAt).toEqual(revokedAt!)
  })

  test("nobody signs in on the old password while a new one may still land", async () => {
    Object.assign(lockTimes, {ttlMs: 1500, writeMs: 200})
    const {access_token: access, refresh_token: refreshToken} = await login(EMAIL, "old-password")
    const {sub: userId, session_id: sessionId} = jose.decodeJwt(access) as {sub: string; session_id: string}
    // A change that is merely under way keeps nobody waiting.
    await heldElsewhere(userId, 100)
    expect(await signsIn("old-password")).toBe(true)
    await wait(100)
    onWrite("late-password", landsLate(600))
    expect((await changeTo(access, "late-password")).status).toBe(503)
    await expect(login(EMAIL, "old-password")).rejects.toMatchObject({httpStatus: 503})
    const web = await supabaseSignIn(nowSec() + 1)
    expect((await exchange(web.token)).status).toBe(503)
    await expect(verifySupabaseHandoffToken(web.token)).rejects.toThrow("not settled")
    // The phone that made the change goes on.
    expect((await exchange(await mintedSubjectToken(access))).status).toBe(200)
    expect((await refreshSession({refreshToken})).access_token).toBeTruthy()
    await RefreshTokenModel.deleteMany({sessionId: {$ne: sessionId}})
    await wait(1500)
    expect(await signsIn("old-password")).toBe(false)
    expect(await signsIn("late-password")).toBe(true)
    // Nor later, with the sign-in from then.
    expect(await verifySupabaseHandoffToken(web.token)).toBeNull()
    expect((await exchange(web.token)).status).toBe(400)
    const later = await supabaseSignIn(nowSec() + 1)
    expect((await verifySupabaseHandoffToken(later.token))?.subject).toBe(SUB)
    // Without an answer the sign-in goes on, as before.
    for (const spy of spies.splice(0).reverse()) spy.mockRestore()
    userAnswers(async () => new Response("{}", {status: 500}))
    expect((await verifySupabaseHandoffToken(later.token))?.subject).toBe(SUB)
  })

  test("the sessions end after an unanswered password change even when sign-ins could not be held back", async () => {
    Object.assign(lockTimes, {ttlMs: 500, writeMs: 200})
    const {userId} = await signedIn()
    onWrite("late-password", landsLate(100))
    const inner = UserModel.updateOne.bind(UserModel) as (...args: unknown[]) => unknown
    spies.push(spyOn(UserModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      if (JSON.stringify(args[1]).includes("passwordUnclear")) throw new Error("no database")
      return inner(...args)
    }) as never))
    expect((await reset(await resetCode(), "late-password")).status).toBe(503)
    expect(await RefreshTokenModel.countDocuments({mentraUserId: userId})).toBe(0)
  })

  describe("the sessions could not be ended after the new password was set", () => {
    const dueOf = async (userId: string) => (await UserModel.findOne({mentraUserId: userId}).lean())?.sessionEndDue
    const open = async () => (await RefreshTokenModel.find({}).lean()).map(session => session.sessionId as string).sort()
    /** The database refuses to end sessions until the returned function is called. */
    const endingFails = () => {
      const inner = UserModel.findOneAndUpdate.bind(UserModel) as (...args: unknown[]) => unknown
      const spy = spyOn(UserModel, "findOneAndUpdate").mockImplementation(((...args: unknown[]) => {
        if (JSON.stringify(args[1]).includes("webSignInsRevokedAt")) throw new Error("no database")
        return inner(...args)
      }) as never)
      spies.push(spy)
      return () => {
        spies.splice(spies.indexOf(spy), 1)
        spy.mockRestore()
      }
    }

    test("a reset: the sweep ends them all, once the database answers", async () => {
      const {userId} = await signedIn()
      const answers = endingFails()
      expect((await reset(await resetCode(), "reset-password")).status).toBe(500)
      expect(await open()).toHaveLength(1)
      expect(await finishDueSessionEnds()).toEqual({ended: [], left: [userId]})
      expect(await dueOf(userId)).toBeTruthy()
      answers()
      expect(await finishDueSessionEnds()).toEqual({ended: [userId], left: []})
      expect(await open()).toEqual([])
      expect(await dueOf(userId)).toBeUndefined()
      expect(await lockOf(userId)).toBeUndefined()
      // Done once: a sign-in after it stays.
      const {sessionId} = await signedIn("reset-password")
      expect(await finishDueSessionEnds()).toEqual({ended: [], left: []})
      expect(await open()).toEqual([sessionId])
    })

    test("a password change: the sweep keeps the phone that made it", async () => {
      const [mine] = [await signedIn(), await signedIn()]
      const answers = endingFails()
      expect((await changeTo(mine!.access, "change-password")).status).toBe(500)
      expect(await open()).toHaveLength(2)
      answers()
      expect((await finishDueSessionEnds()).ended).toEqual([mine!.userId])
      expect(await open()).toEqual([mine!.sessionId])
    })

    test("a password change after it keeps no session the reset still has to end", async () => {
      const {userId, access} = await signedIn()
      const answers = endingFails()
      expect((await reset(await resetCode(), "old-password")).status).toBe(500)
      expect(await open()).toHaveLength(1)
      answers()
      expect((await changeTo(access, "change-password")).status).toBeLessThan(300)
      expect(await open()).toEqual([])
      expect(await dueOf(userId)).toBeUndefined()
    })

    test("a refused password owes nothing new and keeps what was due", async () => {
      const {userId, access, sessionId} = await signedIn()
      onWrite("weak", async () => Response.json({msg: "Password is too weak"}, {status: 422}))
      expect((await changeTo(access, "weak")).status).toBe(400)
      expect(await dueOf(userId)).toBeUndefined()
      expect(await finishDueSessionEnds()).toEqual({ended: [], left: []})
      expect(await open()).toEqual([sessionId])
      const answers = endingFails()
      expect((await reset(await resetCode(), "reset-password")).status).toBe(500)
      answers()
      const due = await dueOf(userId)
      expect((await reset(await resetCode(), "weak")).status).toBe(400)
      expect(await dueOf(userId)).toEqual(due!)
      await finishDueSessionEnds()
      expect(await open()).toEqual([])
    })

    test("a change that outlived its lock leaves what a later reset has to end", async () => {
      Object.assign(lockTimes, {ttlMs: 300, writeMs: 200})
      const {userId, access} = await signedIn()
      let slow = true
      const inner = globalThis.fetch
      spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await inner(input as RequestInfo, init)
        if (slow && String(input instanceof Request ? input.url : input).includes("grant_type=password")) {
          slow = false
          await wait(700)
        }
        return response
      }) as never))
      const late = changeTo(access, "change-password")
      await wait(400)
      const answers = endingFails()
      expect((await reset(await resetCode(), "reset-password")).status).toBe(500)
      const due = await dueOf(userId)
      const updates = spyOn(UserModel, "updateOne")
      spies.push(updates)
      expect((await late).status).toBe(503)
      // Not even for a moment: there was nothing to put back.
      expect(updates.mock.calls.filter(args => JSON.stringify(args).includes("sessionEndDue"))).toEqual([])
      expect(await dueOf(userId)).toEqual(due!)
      answers()
      expect((await finishDueSessionEnds()).ended).toEqual([userId])
      expect(await open()).toEqual([])
      expect(await signsIn("reset-password")).toBe(true)
    })

    test("a change that went well leaves nothing due, and the sweep stays out of one under way", async () => {
      const {userId, access, sessionId} = await signedIn()
      let swept: unknown
      onWrite("change-password", async go => {
        swept = await finishDueSessionEnds()
        expect(await open()).toEqual([sessionId])
        return go()
      })
      expect((await changeTo(access, "change-password")).status).toBeLessThan(300)
      expect(swept).toEqual({ended: [], left: [userId]})
      expect(await dueOf(userId)).toBeUndefined()
      expect(await open()).toEqual([sessionId])
    })
  })
  test("an email change that outlived its lock leaves a later one standing", async () => {
    const {access, userId} = await signedIn()
    // It stalls right before its address is sent, or after it was set.
    for (const stall of ["before", "after"] as const) {
      const [own, later] = [`${stall}-own@example.com`, `${stall}-later@example.com`]
      const [one, two] = [await changeCode(own), await changeCode(later)]
      let second: number | undefined
      const overtaken = async () => {
        await UserModel.updateOne({mentraUserId: userId}, {$set: {"credentialLock.until": new Date(0)}})
        second = (await call("/email/change/confirm", access, {code: two})).status
      }
      if (stall === "after") onWrite(own, async go => { const response = await go(); await overtaken(); return response })
      else {
        const inner = UserModel.updateOne.bind(UserModel) as (...args: unknown[]) => unknown
        const spy = spyOn(UserModel, "updateOne").mockImplementation(((...args: unknown[]) => {
          if (!JSON.stringify(args[1]).includes("credentialLock.until")) return inner(...args)
          spy.mockRestore()
          return overtaken().then(() => inner(...args))
        }) as never)
        spies.push(spy)
      }
      expect((await call("/email/change/confirm", access, {code: one})).status).toBe(stall === "before" ? 503 : 204)
      expect(second).toBe(204)
      expect(await address()).toBe(later)
      for (const spy of spies.splice(0).reverse()) spy.mockRestore()
    }
    expect((await changeTo(access, "change-password")).status).toBe(204)
    expect(await address()).toBe("after-later@example.com")
  })

  test("a reset code counts only while the address it was sent to is the account's", async () => {
    const {access} = await signedIn()
    const code = await resetCode()
    expect((await call("/email/change/confirm", access, {code: await changeCode(NEW)})).status).toBe(204)
    expect((await reset(code, "other-password")).status).toBe(400)
    expect((await reset(await resetCode(NEW), "reset-password", NEW)).status).toBe(200)
    expect((await login(NEW, "reset-password")).access_token).toBeTruthy()
  })

  describe("a new address that landed without an answer stays the account's", () => {
    const setButUnanswered: Write = async (go, signal) => {
      await go()
      return new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)))
    }
    const landed = async () => {
      Object.assign(lockTimes, {ttlMs: 600, writeMs: 200, changeWaitMs: 200, resetWaitMs: 1500})
      const {access, userId} = await signedIn()
      const taken = async () => Response.json({code: 422, error_code: "email_exists", msg: "already registered"}, {status: 422})
      let oldAddress = 0
      onWrites({[NEW]: setButUnanswered, [EMAIL]: async () => { oldAddress++; return taken() }})
      expect((await call("/email/change/confirm", access, {code: await changeCode(NEW)})).status).toBe(503)
      await wait(800)
      expect(await address()).toBe(NEW)
      // Core's own copy is marked, so its next lookup asks the directory.
      expect((await AccountEmailModel.findOne({mentraUserId: userId}).lean())?.recheck).toBe(true)
      return {access, writesOfOldAddress: () => oldAddress}
    }

    test("after a reset at the new address, also when the old one belongs to somebody else by then", async () => {
      const {writesOfOldAddress} = await landed()
      expect((await reset(await resetCode(NEW), "reset-password", NEW)).status).toBe(200)
      expect((await login(NEW, "reset-password")).access_token).toBeTruthy()
      expect(await address()).toBe(NEW)
      expect(writesOfOldAddress()).toBe(0)
    })

    test("after another email change and a password change", async () => {
      const {access, writesOfOldAddress} = await landed()
      expect((await call("/email/change/confirm", access, {code: await changeCode("third@example.com")})).status).toBe(204)
      expect((await changeTo(access, "change-password")).status).toBe(204)
      expect((await login("third@example.com", "change-password")).access_token).toBeTruthy()
      expect(writesOfOldAddress()).toBe(0)
    })

    test("a note left by an earlier version changes nothing", async () => {
      const {access, writesOfOldAddress} = await landed()
      await UserModel.collection.updateMany({}, {$set: {emailPutBack: EMAIL}})
      expect((await changeTo(access, "change-password")).status).toBe(204)
      expect(await address()).toBe(NEW)
      expect(writesOfOldAddress()).toBe(0)
    })
  })

  describe("a write to Supabase without a timely answer never undoes a later change", () => {
    const LATER = "later@example.com"
    const confirm = async (access: string, code: string) => (await call("/email/change/confirm", access, {code})).status
    /** Never applied, never answered. */
    const lost: Write = (_go, signal) =>
      new Promise<Response>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)))
    /** Applied at once and again after the caller gave up. */
    const twice: Write = async (go, signal) => { await go(); return landsLate(600)(go, signal) }
    const cases: [string, Write][] = [["late", landsLate(600)], ["twice", twice], ["never", lost]]
    beforeEach(() => { Object.assign(lockTimes, {ttlMs: 1500, writeMs: 200, resetWaitMs: 3000, changeWaitMs: 200}) })

    for (const [name, write] of cases) {
      test(`a new password that lands ${name}`, async () => {
        const {access} = await signedIn()
        const code = await resetCode()
        onWrite("first-password", write)
        expect((await changeTo(access, "first-password")).status).toBe(503)
        expect((await reset(code, "second-password")).status).toBe(200)
        await wait(800)
        expect(await signsIn("second-password")).toBe(true)
      })

      test(`a new address that lands ${name}`, async () => {
        const {access} = await signedIn()
        const [one, two] = [await changeCode(NEW), await changeCode(LATER)]
        onWrite(NEW, write)
        expect(await confirm(access, one)).toBe(503)
        // One in between is asked to wait, and its code still counts.
        expect(await confirm(access, two)).toBe(503)
        await wait(1500)
        expect(await confirm(access, two)).toBe(204)
        await wait(800)
        expect(await address()).toBe(LATER)
      })

    }

    test("under one lock, nothing is written after it, not even the same again", async () => {
      const {userId} = await signedIn()
      let made = 0
      await withAccountLock({mentraUserId: userId, waitMs: 0}, async lock => {
        await lock.write(async () => { made++; throw new Error("offline") }).catch(() => {})
        for (let i = 0; i < 2; i++) await expect(lock.write(async () => { made++ })).rejects.toMatchObject({httpStatus: 503})
      })
      expect(made).toBe(1)
      expect(await lockOf(userId)).toBeTruthy()
    })

    test("a password check that outlasts the lock changes nothing", async () => {
      Object.assign(lockTimes, {ttlMs: 300})
      const {access, userId} = await signedIn()
      const inner = globalThis.fetch
      let stalled = false
      spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!stalled && String(input instanceof Request ? input.url : input).includes("grant_type=password")) {
          stalled = true
          await wait(600)
        }
        return inner(input as RequestInfo, init)
      }) as never))
      expect((await changeTo(access, "change-password")).status).toBe(503)
      expect(stalled).toBe(true)
      expect(await signsIn("change-password")).toBe(false)
      expect(await signsIn("old-password")).toBe(true)
      expect((await UserModel.findOne({mentraUserId: userId}).lean())?.webSignInsRevokedAt ?? null).toBeNull()
    })
  })

  test("two email changes at once, cancelled while the first is being applied: the first stands, the second is refused", async () => {
    const {access, userId} = await signedIn()
    const [one, two] = [await changeCode(NEW), await changeCode("second@example.com")]
    let second: Promise<Response> | undefined
    onWrite(NEW, async go => {
      const response = await go()
      second = Promise.resolve(call("/email/change/confirm", access, {code: two}))
      await wait(200)
      await cancel(userId)
      return response
    })
    expect((await call("/email/change/confirm", access, {code: one})).status).toBe(204)
    expect((await second!).status).toBe(400)
    expect(await address()).toBe(NEW)
  })

  test("a provider sign-in counts from its start: refused when a sign-out came in between", async () => {
    for (const signOut of [false, true]) {
      const {userId} = await signedIn()
      const state = crypto.randomUUID()
      expect((await app.request(`https://core.test/api/account/oauth/google/start?state=${state}&code_challenge=abc`)).status).toBe(302)
      const inner = globalThis.fetch
      spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input)
        return url.includes("grant_type=pkce")
          ? Response.json({user: {id: SUB, email: EMAIL, email_confirmed_at: new Date().toISOString()}})
          : inner(input as RequestInfo, init)
      }) as never))
      if (signOut) await revokeAllSessionsForUser({mentraUserId: userId})
      const response = await app.request(`https://core.test/api/account/oauth/callback?state=${state}&code=code`)
      expect(response.status).toBe(signOut ? 503 : 302)
      expect(await RefreshTokenModel.countDocuments({})).toBe(signOut ? 0 : 2)
      spies.pop()!.mockRestore()
    }
  })

  test("an address Supabase refuses leaves no lock behind", async () => {
    const {access, userId} = await signedIn()
    for (const [answer, status] of [[422, 400], [429, 429]] as const) {
      onWrite(NEW, async () => Response.json({error_code: "email_exists"}, {status: answer}))
      expect((await call("/email/change/confirm", access, {code: await changeCode(NEW)})).status).toBe(status)
      spies.pop()!.mockRestore()
      expect(await lockOf(userId)).toBeUndefined()
    }
    expect((await reset(await resetCode(), "reset-password")).status).toBe(200)
  })

  test("a request timeout at Supabase counts as no answer", async () => {
    const {access, userId} = await signedIn()
    onWrite("change-password", async () => new Response("{}", {status: 408}))
    expect((await changeTo(access, "change-password")).status).toBe(502)
    expect(await lockOf(userId)).toBeTruthy()
  })

  test("nor is an answer that breaks off a refusal, whatever its status", async () => {
    const {access, userId} = await signedIn()
    onWrite("change-password", async () => new Response(new ReadableStream({pull: c => c.error(new Error("connection lost"))}), {status: 422}))
    expect((await changeTo(access, "change-password")).status).toBe(503)
    expect(await lockOf(userId)).toBeTruthy()
  })

  test("nor is a server error that mentions the password a refusal of it", async () => {
    const {access, userId} = await signedIn()
    onWrite("change-password", async () => Response.json({msg: "Password service unavailable"}, {status: 500}))
    expect((await changeTo(access, "change-password")).status).toBe(502)
    expect(await lockOf(userId)).toBeTruthy()
  })

  test("a waiting reset goes before every other change, and its mark runs out by itself", async () => {
    const {access, userId} = await signedIn()
    const code = await resetCode()
    await heldElsewhere(userId, 500)
    const resetting = Promise.resolve(reset(code, "reset-password"))
    await wait(200)
    const order: string[] = []
    const changes = Array.from({length: 8}, () => Promise.resolve(changeTo(access, "change-password")).then(r => { order.push(`change ${r.status}`) }))
    expect((await resetting.then(r => { order.push(`reset ${r.status}`); return r })).status).toBe(200)
    await Promise.all(changes)
    expect(order[0]).toBe("reset 200")
    expect(new Set(order.slice(1))).toEqual(new Set(["change 400"]))
    expect(await signsIn("reset-password")).toBe(true)
    // Without a valid code nobody leaves a mark.
    await UserModel.updateOne({mentraUserId: userId}, {$unset: {resetWaitingUntil: 1}})
    await heldElsewhere(userId, 300)
    expect((await reset("000000", "other-password")).status).toBe(400)
    expect((await UserModel.findOne({mentraUserId: userId}).lean())?.resetWaitingUntil).toBeUndefined()
  })
})
