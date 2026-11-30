/**
 * @fileoverview The directory's registration over the registry's signed service API:
 * `POST /api/internal/registry/register {token, url}`.
 *
 * A person submitting a miniapp URL to the directory gets it registered as their own install would: Core reads the
 * URL itself, with the person as the one registering, under the same archive rules, verified-email gate and hourly
 * allowance (`registerForPerson`). The Store's signature alone registers nothing: the person's Core access token
 * does.
 *
 * Everything runs through the real app against a local replica set, signed as the Store signs, with real Core access
 * tokens and a fake in place of Core's fetcher (`fetchMiniappManifest`).
 *
 * Safety: the test connects through `localTestMongoUrl` (loopback only, random database name, ignores `MONGO_URL`)
 * and asserts the live connection is on that database before any destructive call. The database is dropped in
 * `afterAll`, only if the check passed.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/registry-register-api.integration.test.ts`
 */

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test} from "bun:test"

import {createApp} from "../packages/core/src/api/app"
import {connectMongo, disconnectMongo} from "../packages/core/src/connections/mongo.connection"
import {AccountEmailModel} from "../packages/core/src/models/account-email.model"
import {AuthRateLimitModel} from "../packages/core/src/models/auth-rate-limit.model"
import {MiniappRegistryArchiveRuleModel, MiniappRegistryEntryModel} from "../packages/core/src/models/miniapp-registry.model"
import {SigninIdentityModel} from "../packages/core/src/models/signin-identity.model"
import {UserModel} from "../packages/core/src/models/user.model"
import * as trustedEmail from "../packages/core/src/services/account/trusted-email.service"
import * as fetcher from "../packages/core/src/services/registry/miniapp-fetcher"
import type {MiniappFetchResult} from "../packages/core/src/services/registry/miniapp-fetcher"
import {archive, REGISTRATIONS_PER_HOUR, reverificationsIdle} from "../packages/core/src/services/registry/registry.service"
import {createCoreWorkspaceClient, SERVICE_HEADERS, signServiceRequest} from "../packages/workspace-contract/src/server"
import {resetCoreKeyCaches} from "./support/key-caches"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {applyEnv, coreAccessToken, HOSTED_ENV} from "./support/signin-harness"

setDefaultTimeout(30_000)

const MODELS = [
  AccountEmailModel,
  AuthRateLimitModel,
  MiniappRegistryArchiveRuleModel,
  MiniappRegistryEntryModel,
  SigninIdentityModel,
  UserModel,
]
const PATH = "/api/internal/registry/register"
const BASE = "https://core.test"
const READDOC_URL = "https://readdocs.example.com/mentra/"
const READDOC = "com.example.readdocs"
const SHA = "AB".repeat(32)

const databaseUrl = localTestMongoUrl("registry-register-api")
let verified = false
let app: ReturnType<typeof createApp>
let restoreEnv: () => void = () => {}
const mocks: Array<{mockRestore(): void}> = []
/** What each URL serves to Core's fetcher. */
let served: Map<string, MiniappFetchResult>
/** Every URL Core's fetcher read, in order. */
let fetches: string[]
/** The accounts whose email the account directory confirms. */
let verifiedEmails: Map<string, string>

beforeAll(async () => {
  restoreEnv = applyEnv({...HOSTED_ENV, CLOUD_CORE_SERVICE_SECRETS: JSON.stringify({store: ["store-s1"], fleet: ["fleet-f1"]})})
  resetCoreKeyCaches()
  await connectMongo(databaseUrl)
  assertConnectedTo(databaseUrl, UserModel.db.name)
  verified = true
  for (const model of MODELS) {
    await model.createCollection()
    await model.syncIndexes()
  }
  app = createApp({readinessChecks: []})
})

afterAll(async () => {
  if (verified) {
    assertConnectedTo(databaseUrl, UserModel.db.name)
    await UserModel.db.dropDatabase()
  }
  await disconnectMongo()
  restoreEnv()
  resetCoreKeyCaches()
})

beforeEach(async () => {
  assertConnectedTo(databaseUrl, UserModel.db.name)
  await Promise.all(MODELS.map((model) => model.deleteMany({})))
  served = new Map()
  fetches = []
  verifiedEmails = new Map()
  mocks.push(
    spyOn(trustedEmail, "trustedAccountEmail").mockImplementation(async (mentraUserId) => verifiedEmails.get(mentraUserId) ?? null),
    spyOn(fetcher, "fetchMiniappManifest").mockImplementation(async (url) => {
      fetches.push(url)
      return served.get(url) ?? {kind: "unreachable", reason: "dns"}
    }),
  )
})

afterEach(async () => {
  await reverificationsIdle()
  for (const mock of mocks.splice(0)) mock.mockRestore()
})

// --- Fixtures --------------------------------------------------------------

interface Person {
  mentraUserId: string
  token: string
}

let people = 0
/** A signed-in person; `verifiedEmail: false` is one whose email the account directory doesn't confirm. */
async function person(options: {verifiedEmail?: boolean} = {}): Promise<Person> {
  const sub = `supa-rr-${++people}`
  const email = `rr${people}@example.test`
  const token = await coreAccessToken({sub, email, emailVerified: options.verifiedEmail ?? true})
  const user = await UserModel.findOne({tenantId: "mentra", tenantUserId: sub}).lean()
  const mentraUserId = user!.mentraUserId
  if (options.verifiedEmail ?? true) verifiedEmails.set(mentraUserId, email)
  return {mentraUserId, token}
}

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    packageName: READDOC,
    version: "1.2.0",
    name: "ReadDoc",
    description: "Read PDFs on your glasses.",
    icon: "icon.png",
    ageRating: "4+",
    entry: {background: "background/index.js", ui: "ui/index.html"},
    bundle: {url: `${READDOC}-1.2.0.zip`, sha256: SHA},
    ...overrides,
  }
}

function serve(url: string, body: unknown): void {
  served.set(url, {kind: "ok", manifest: {finalUrl: `${url}miniapp.json`, status: 200, body: JSON.stringify(body), etag: '"v1"'}})
}

/** A request to `/register` signed as `service` signs it. */
async function register(body: unknown, options: {service?: "store" | "fleet"; secret?: string} = {}) {
  const text = JSON.stringify(body)
  const timestampMs = Date.now()
  const service = options.service ?? "store"
  const response = await app.request(`${BASE}${PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [SERVICE_HEADERS.service]: service,
      [SERVICE_HEADERS.timestamp]: String(timestampMs),
      [SERVICE_HEADERS.signature]: signServiceRequest({
        secret: options.secret ?? (service === "fleet" ? "fleet-f1" : "store-s1"),
        method: "POST",
        pathWithQuery: PATH,
        body: text,
        timestampMs,
      }),
    },
    body: text,
  })
  const raw = await response.text()
  return {status: response.status, json: raw ? JSON.parse(raw) : null, headers: response.headers}
}

/** The Store's own client, speaking to this app. */
function storeClient() {
  return createCoreWorkspaceClient({
    baseUrl: BASE,
    service: "store",
    secret: "store-s1",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
      app.request(typeof input === "string" ? input : input.toString(), init)) as typeof fetch,
  })
}

// --- Tests -----------------------------------------------------------------

describe("POST /api/internal/registry/register", () => {
  test("registers a URL nobody has installed, as the person's own install would", async () => {
    const developer = await person()
    serve(READDOC_URL, manifest())
    const answer = await register({token: developer.token, url: READDOC_URL})
    expect(answer.status).toBe(200)
    expect(answer.json).toEqual({outcome: "accepted"})
    expect(answer.headers.get("cache-control")).toBe("no-store")
    expect(fetches).toEqual([READDOC_URL])
    const entry = await MiniappRegistryEntryModel.findOne({url: READDOC_URL}).lean()
    expect(entry?.packageName).toBe(READDOC)
    expect(entry?.verification).toBe("verified")
    expect(entry?.firstRegisteredBy).toBe(developer.mentraUserId)
  })

  test("the Store's client reads each outcome, and the directory then finds the entry", async () => {
    const developer = await person()
    serve(READDOC_URL, manifest())
    const client = storeClient()
    expect(await client.registerRegistryUrl(developer.token, READDOC_URL)).toEqual({outcome: "accepted"})
    const entry = await client.getRegistryEntry(READDOC_URL)
    expect(entry?.packageName).toBe(READDOC)
    expect(entry?.manifest?.name).toBe("ReadDoc")
  })

  test("answers why a URL isn't a miniapp Core can register, and registers nothing", async () => {
    const developer = await person()
    serve(READDOC_URL, manifest({packageName: "com.mentra.readdocs"}))
    expect((await register({token: developer.token, url: READDOC_URL})).json).toEqual({outcome: "domain_mismatch"})
    serve(READDOC_URL, "not json")
    expect((await register({token: developer.token, url: READDOC_URL})).json).toEqual({outcome: "invalid_manifest"})
    expect((await register({token: developer.token, url: "https://gone.example.org/"})).json).toEqual({outcome: "unreachable"})
    expect((await register({token: developer.token, url: "http://readdocs.example.com/mentra/"})).json).toEqual({outcome: "not_https"})
    expect((await register({token: developer.token, url: "https://192.168.1.20/app/"})).json).toEqual({outcome: "local_network_url"})
    expect(await MiniappRegistryEntryModel.countDocuments()).toBe(0)
  })

  test("an archived URL is answered without reading it", async () => {
    const developer = await person()
    await archive({kind: "domain", value: "example.com"}, {reason: "test", createdBy: "admin@example.com"})
    serve(READDOC_URL, manifest())
    expect((await register({token: developer.token, url: READDOC_URL})).json).toEqual({outcome: "archived"})
    expect(fetches).toEqual([])
  })

  test("a person whose email isn't verified registers nothing", async () => {
    const unverified = await person({verifiedEmail: false})
    serve(READDOC_URL, manifest())
    const answer = await register({token: unverified.token, url: READDOC_URL})
    expect(answer.status).toBe(403)
    expect(answer.json).toMatchObject({error: "forbidden", reason: "email_unverified"})
    expect(fetches).toEqual([])
    expect(await storeClient().registerRegistryUrl(unverified.token, READDOC_URL)).toEqual({refused: "email_unverified"})
  })

  test("a token Core doesn't accept registers nothing", async () => {
    serve(READDOC_URL, manifest())
    const answer = await register({token: "not-a-token", url: READDOC_URL})
    expect(answer.status).toBe(401)
    expect(answer.json).toEqual({error: "invalid_token"})
    expect(await storeClient().registerRegistryUrl("not-a-token", READDOC_URL)).toEqual({refused: "invalid_token"})
    expect(fetches).toEqual([])
  })

  test("counts against the person's hourly allowance, shared with their phone's installs", async () => {
    const developer = await person()
    const windowMs = 60 * 60_000
    const windowStart = Math.floor(Date.now() / windowMs) * windowMs
    await AuthRateLimitModel.create({
      _id: `miniapp-registry:${developer.mentraUserId}:${windowStart}`,
      count: REGISTRATIONS_PER_HOUR,
      windowEndsAt: new Date(windowStart + windowMs),
    })
    serve(READDOC_URL, manifest())
    const answer = await register({token: developer.token, url: READDOC_URL})
    expect(answer.status).toBe(429)
    expect(answer.json).toMatchObject({error: "rate_limited"})
    expect(answer.json.retryAfterSeconds).toBeGreaterThan(0)
    expect(answer.headers.get("retry-after")).toBe(String(answer.json.retryAfterSeconds))
    const refused = await storeClient().registerRegistryUrl(developer.token, READDOC_URL)
    expect(refused).toMatchObject({refused: "rate_limited"})
    expect(fetches).toEqual([])
  })

  test("is the Store's route only, and takes {token, url}", async () => {
    const developer = await person()
    serve(READDOC_URL, manifest())
    expect((await register({token: developer.token, url: READDOC_URL}, {service: "fleet"})).status).toBe(403)
    expect((await register({token: developer.token, url: READDOC_URL}, {secret: "wrong"})).status).toBe(401)
    expect((await register({url: READDOC_URL})).status).toBe(400)
    expect((await register({token: developer.token, url: "not a url"})).status).toBe(400)
    expect(fetches).toEqual([])
  })
})
