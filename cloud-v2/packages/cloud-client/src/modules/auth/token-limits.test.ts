import {describe, expect, test} from "bun:test"
import {Auth} from "./auth"
import {DEFAULT_REFRESH_TOKEN_KEY, TokenStore} from "./token-store"
import type {AuthConfig} from "../../config"
import {AuthExpiredError, AuthUnavailableError} from "../../errors"
import {createHttpClient} from "../../http"
import {noopLogger} from "../../logger"
import type {HttpTransport} from "../../transports"

/**
 * A token request that gets no answer fails after two minutes, so that the callers sharing it aren't held forever and
 * the next one starts afresh. Giving up says nothing about the credentials: it signs nobody out, one refresh runs at a
 * time, and the token in storage stays one that Core takes, unless Core gets to two given-up refreshes late.
 */

const LIMIT_MS = 120_000
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

const SUBJECT: AuthConfig = {core: {subjectToken: "subject", subjectTokenType: "oidc"}, runtime: {source: "core"}}

/**
 * Core's rotation (`refreshSession` in `core/src/services/session.service.ts`): each refresh replaces the token, the
 * one before works until a token that replaced it is used, and one displaced replacement works too.
 */
function fakeCore(first: string) {
  let live = first
  let previous: string | null = null
  let other: string | null = null
  let count = 1
  return (presented: string | null): Response => {
    const next = `refresh-${++count}`
    if (presented === previous) other = live
    else if (presented === live || presented === other) {
      previous = presented
      other = null
    } else return Response.json({error: "invalid_grant"}, {status: 400})
    live = next
    const claims = {sub: "mu_1", tenant_id: "mentra", exp: Math.floor(Date.now() / 1000) + 3600}
    return Response.json({
      access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${next}`,
      refresh_token: next,
      token_type: "Bearer",
      expires_in: 3600,
    })
  }
}

function harness(config: AuthConfig = SUBJECT, refreshToken: string | null = "refresh-1") {
  const values = new Map<string, string>(refreshToken ? [[DEFAULT_REFRESH_TOKEN_KEY, refreshToken]] : [])
  const storage = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => void values.set(key, value),
    delete: async (key: string) => void values.delete(key),
  }
  const core = fakeCore("refresh-1")
  const requests: Array<{endpoint: string; form: URLSearchParams; signal?: AbortSignal | null; answer: (r: Response) => void}> = []
  // A transport that ignores the abort: an answer can still arrive after the limit.
  const transport: HttpTransport = (url, init) =>
    new Promise((answer) => {
      const endpoint = String(url).split("/").pop()!
      requests.push({endpoint, form: new URLSearchParams(String(init?.body ?? "")), signal: init?.signal, answer})
    })
  let now = 0
  let id = 0
  const timers = new Map<number, {at: number; run: () => void}>()
  const auth = new Auth({
    http: createHttpClient({baseUrl: "https://core.example.test", logger: noopLogger, fetch: transport}),
    store: new TokenStore({storage}),
    config,
    logger: noopLogger,
    baseUrl: "https://core.example.test",
    fetch: transport,
    timers: {
      setTimeout: (run, ms) => {
        timers.set(++id, {at: now + ms, run})
        return id
      },
      clearTimeout: (handle) => void timers.delete(handle as number),
      setInterval: () => 0,
      clearInterval: () => {},
    },
  })
  const t = {
    auth,
    core,
    requests,
    timers,
    expired: 0,
    stored: () => values.get(DEFAULT_REFRESH_TOKEN_KEY),
    passes: async (ms: number) => {
      await flush()
      now += ms
      for (const [key, timer] of [...timers]) {
        if (timer.at > now) continue
        timers.delete(key)
        timer.run()
      }
      await flush()
    },
    /** Core handles the request's refresh token now, and the answer reaches the phone. */
    answer: async (index: number) => {
      requests[index]!.answer(core(requests[index]!.form.get("refresh_token")))
      await flush()
    },
  }
  auth.onExpired(() => t.expired++)
  return t
}

const outcome = (promise: Promise<unknown>) => promise.then(
  () => "token",
  (error: unknown) => error,
)

describe("a Core token refresh that gets no answer", () => {
  test("fails every caller after two minutes, keeps the refresh token and signs nobody out", async () => {
    const t = harness()
    const callers = [t.auth.getCoreToken(), t.auth.getCoreToken(), t.auth.getCoreToken()].map(outcome)
    await t.passes(LIMIT_MS - 1)
    expect(t.requests[0]!.signal?.aborted).toBe(false)
    await t.passes(1)
    for (const caller of callers) expect(await caller).toBeInstanceOf(AuthUnavailableError)
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]!.signal?.aborted).toBe(true)
    expect(t.stored()).toBe("refresh-1")
    expect(t.expired).toBe(0)
  })

  test("the callers after it share one new refresh, and the slow answer changes nothing", async () => {
    const t = harness()
    void outcome(t.auth.getCoreToken())
    await t.passes(LIMIT_MS)
    const next = [t.auth.getCoreToken(), t.auth.getCoreToken(), t.auth.getCoreToken()].map(outcome)
    await flush()
    expect(t.requests.map(({form}) => form.get("refresh_token"))).toEqual(["refresh-1", "refresh-1"])

    await t.answer(1)
    expect(await Promise.all(next)).toEqual(["token", "token", "token"])
    const kept = t.stored()
    // Core gets to the first request only now, and replaces the token once more.
    await t.answer(0)
    expect(t.stored()).toBe(kept)

    const renewed = outcome(t.auth.getCoreToken({forceRefresh: true}))
    await flush()
    await t.answer(2)
    expect(await renewed).toBe("token")
    expect(t.expired).toBe(0)
  })

  test("Core replaced the token and the answer came after the limit: the token kept still works", async () => {
    const t = harness()
    void outcome(t.auth.getCoreToken())
    await t.passes(LIMIT_MS)
    await t.answer(0)
    expect(t.stored()).toBe("refresh-1")

    const next = outcome(t.auth.getCoreToken())
    await flush()
    await t.answer(1)
    expect(await next).toBe("token")
    expect(t.stored()).toBe("refresh-3")
    expect(t.expired).toBe(0)
  })

  test("Core gets to two given-up refreshes after a third succeeded: the token kept is dead", async () => {
    /** Two refreshes time out and a third works; then Core replaces the token for the first two. */
    const lateTwice = async (config: AuthConfig) => {
      const t = harness(config)
      for (let i = 0; i < 2; i++) {
        void outcome(t.auth.getCoreToken())
        await t.passes(LIMIT_MS)
      }
      const third = outcome(t.auth.getCoreToken())
      await flush()
      await t.answer(2)
      expect(await third).toBe("token")
      await t.answer(0)
      await t.answer(1)
      const next = outcome(t.auth.getCoreToken({forceRefresh: true}))
      await flush()
      await t.answer(3)
      return {...t, next, expired: () => t.expired}
    }

    // The host's sign-in gives a new subject token, so the person stays signed in.
    let subjects = 0
    const renews = await lateTwice({
      core: {getSubjectToken: async () => ({token: `subject-${++subjects}`, type: "oidc"})},
      runtime: {source: "core"},
    })
    expect(renews.requests.at(-1)!.form.get("subject_token")).toBe("subject-1")
    renews.requests.at(-1)!.answer(fakeCore("new")("new"))
    expect(await renews.next).toBe("token")
    expect(renews.expired()).toBe(0)

    // One that has a single token to give must sign the person in again.
    const signedOut = await lateTwice(SUBJECT)
    expect(await signedOut.next).toBeInstanceOf(AuthExpiredError)
    expect(signedOut.expired()).toBe(1)
  })

  test("a refusal that comes after the limit neither clears the new token nor signs the person out", async () => {
    const t = harness()
    void outcome(t.auth.getCoreToken())
    await t.passes(LIMIT_MS)
    const next = outcome(t.auth.getCoreToken())
    await flush()
    await t.answer(1)
    expect(await next).toBe("token")
    t.requests[0]!.answer(Response.json({error: "invalid_grant"}, {status: 400}))
    await flush()
    expect(t.stored()).toBe("refresh-2")
    expect(t.expired).toBe(0)
  })

  test("one that takes almost two minutes works, and leaves no timer", async () => {
    const t = harness()
    const token = outcome(t.auth.getCoreToken())
    await t.passes(LIMIT_MS - 1)
    await t.answer(0)
    expect(await token).toBe("token")
    expect(t.stored()).toBe("refresh-2")
    expect(t.timers.size).toBe(0)
  })
})

test("a sign-in of the host's that never answers fails after two minutes, and its late token isn't used", async () => {
  const subjects: Array<(subject: {token: string; type: "oidc"}) => void> = []
  const config: AuthConfig = {
    core: {getSubjectToken: () => new Promise((resolve) => subjects.push(resolve))},
    runtime: {source: "core"},
  }
  const t = harness(config, null)
  const first = [t.auth.getCoreToken(), t.auth.getCoreToken()].map(outcome)
  await t.passes(LIMIT_MS)
  for (const caller of first) expect(await caller).toBeInstanceOf(AuthUnavailableError)
  expect(subjects).toHaveLength(1)

  const next = outcome(t.auth.getCoreToken())
  await flush()
  subjects[1]!({token: "second", type: "oidc"})
  subjects[0]!({token: "late", type: "oidc"})
  await flush()
  expect(t.requests.map(({form}) => form.get("subject_token"))).toEqual(["second"])
  t.requests[0]!.answer(t.core("refresh-1"))
  expect(await next).toBe("token")
  expect(t.expired).toBe(0)
})

test.each([
  ["miniapp", (auth: Auth) => auth.getMiniappToken("com.example.app").then(({token}) => token)],
  ["runtime", (auth: Auth) => auth.getRuntimeToken()],
] as const)("a %s token that never arrives fails after two minutes, and the next call asks again", async (_kind, ask) => {
  const t = harness()
  const first = [ask(t.auth), ask(t.auth)].map(outcome)
  await flush()
  await t.answer(0)
  await t.passes(LIMIT_MS)
  for (const caller of first) expect(await caller).toBeInstanceOf(AuthUnavailableError)
  expect(t.requests).toHaveLength(2)

  const next = ask(t.auth)
  await flush()
  t.requests[2]!.answer(
    Response.json({token: "new", expiresAt: Date.now() / 1000 + 3600, access_token: "new", token_type: "Bearer", expires_in: 3600}),
  )
  expect(await next).toBe("new")
  expect(t.expired).toBe(0)
})
