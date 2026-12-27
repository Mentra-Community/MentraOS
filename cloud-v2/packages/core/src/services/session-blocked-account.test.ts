import crypto from "node:crypto"
import {afterEach, beforeEach, describe, expect, spyOn, test} from "bun:test"
import * as jose from "jose"

import {OemModel} from "../models/oem.model"
import {RefreshTokenModel} from "../models/refresh-token.model"
import {UserModel} from "../models/user.model"
import {createSession, refreshSession, resetSigningKeyCache} from "./session.service"

const SUPABASE_ID = "4f0c1a52-6d1e-4b57-9c0e-3c4d6c1f0a11"
const SECRET = "test-supabase-secret-of-enough-length"
const ENV = {
  SUPABASE_URL: "https://project.supabase.test",
  SUPABASE_SERVICE_ROLE_KEY: "sb_secret_test",
  SUPABASE_JWT_SECRET: SECRET,
  REFRESH_TOKEN_PEPPER: "test-pepper",
}
const KEYS = ["MENTRA_JWT_PRIVATE_KEY", "MENTRA_JWT_PUBLIC_KEY"]
const saved = new Map<string, string | undefined>()
const spies: {mockRestore(): void}[] = []
let created: unknown[]
let rotated: number
let asked: string[]

const lean = (value: unknown) => ({lean: () => Promise.resolve(value)})

beforeEach(() => {
  for (const name of [...Object.keys(ENV), ...KEYS]) saved.set(name, process.env[name])
  Object.assign(process.env, ENV)
  const {privateKey, publicKey} = crypto.generateKeyPairSync("ed25519")
  process.env.MENTRA_JWT_PRIVATE_KEY = privateKey.export({type: "pkcs8", format: "der"}).toString("base64")
  process.env.MENTRA_JWT_PUBLIC_KEY = publicKey.export({type: "spki", format: "der"}).toString("base64")
  resetSigningKeyCache()
  created = []
  rotated = 0
  asked = []
  person("mentra")
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  resetSigningKeyCache()
})

/** One person of `tenantId`, with one live session. */
function person(tenantId: string): void {
  for (const spy of spies.splice(0)) spy.mockRestore()
  const user = {mentraUserId: "mu_1", tenantId, tenantUserId: SUPABASE_ID}
  spies.push(
    spyOn(UserModel, "findOne").mockImplementation((() => lean(user)) as never),
    spyOn(UserModel, "exists").mockImplementation((() => ({session: () => Promise.resolve(null)})) as never),
    spyOn(OemModel, "findOne").mockImplementation((() => lean({tenantId, disabled: false})) as never),
    spyOn(RefreshTokenModel, "findOne").mockImplementation((() =>
      lean({sessionId: "sess_1", mentraUserId: "mu_1", tenantId})) as never),
    spyOn(RefreshTokenModel, "findOneAndUpdate").mockImplementation((() => {
      rotated++
      return lean({sessionId: "sess_1"})
    }) as never),
    spyOn(RefreshTokenModel, "create").mockImplementation(((doc: unknown) => {
      created.push(doc)
      return Promise.resolve(doc)
    }) as never),
  )
}

function supabase(answer: (init?: RequestInit) => Promise<Response>): void {
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation(((url: string, init?: RequestInit) => {
      asked.push(String(url))
      return answer(init)
    }) as never),
  )
}
const account = (banned_until?: string | null) => () =>
  Promise.resolve(Response.json({id: SUPABASE_ID, email: "person@example.test", banned_until}))
const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString()

const signIn = async () =>
  createSession({
    subjectToken: await new jose.SignJWT({})
      .setProtectedHeader({alg: "HS256"})
      .setIssuer(`${ENV.SUPABASE_URL}/auth/v1`)
      .setSubject(SUPABASE_ID)
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(SECRET)),
  })
const refresh = () => refreshSession({refreshToken: "presented"})

describe("an account blocked in Supabase", () => {
  test("cannot open a session", async () => {
    supabase(account(inOneHour()))
    await expect(signIn()).rejects.toThrow("account is blocked")
    expect(created).toEqual([])
    expect(asked).toEqual([`${ENV.SUPABASE_URL}/auth/v1/admin/users/${SUPABASE_ID}`])
  })

  test("cannot refresh, and its refresh token is not rotated", async () => {
    supabase(account(inOneHour()))
    await expect(refresh()).rejects.toThrow("account is blocked")
    expect(rotated).toBe(0)
  })
})

describe("everyone else signs in and refreshes as before", () => {
  const cases: [string, (init?: RequestInit) => Promise<Response>][] = [
    ["never blocked", account()],
    ["unblocked", account(null)],
    ["a block that has ended", account(new Date(Date.now() - 1000).toISOString())],
    ["an unreadable block date", account("soon")],
    ["no such account", () => Promise.resolve(Response.json({msg: "User not found"}, {status: 404}))],
    ["Supabase answers with an error", () => Promise.resolve(new Response("oops", {status: 500}))],
    ["Supabase limits us", () => Promise.resolve(new Response("{}", {status: 429}))],
    ["Supabase cannot be reached", () => Promise.reject(new TypeError("fetch failed"))],
  ]
  for (const [name, answer] of cases) {
    test(name, async () => {
      supabase(answer)
      expect((await signIn()).token_type).toBe("Bearer")
      expect((await refresh()).token_type).toBe("Bearer")
      expect(created).toHaveLength(1)
      expect(rotated).toBe(1)
      expect(asked).toHaveLength(2)
    })
  }

  test("Supabase never answers: the wait is about a second", async () => {
    supabase(
      (init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))),
    )
    const started = Date.now()
    expect((await refresh()).token_type).toBe("Bearer")
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  test("a Core without Supabase asks nobody", async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    supabase(account(inOneHour()))
    expect((await refresh()).token_type).toBe("Bearer")
    expect(asked).toEqual([])
  })

  test("another company's tenant is not looked up in Supabase", async () => {
    person("acme")
    supabase(account(inOneHour()))
    expect((await refresh()).token_type).toBe("Bearer")
    expect(asked).toEqual([])
  })
})
