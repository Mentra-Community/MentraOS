import {describe, expect, test} from "bun:test"
import * as jose from "jose"

import {RELAY_ENVIRONMENTS} from "./config"
import {bearerToken, isPackageName, tunnelId, verifyCliToken, verifyMiniappToken} from "./tokens"

const env = RELAY_ENVIRONMENTS.staging!
const core = await jose.generateKeyPair("EdDSA", {crv: "Ed25519"})
const other = await jose.generateKeyPair("EdDSA", {crv: "Ed25519"})
const keys = async () => core.publicKey
const tunnel = {owner: "user-a", packageName: "com.example.notes"}

async function cliToken(claims: Record<string, unknown> = {}, opts: {kid?: string; typ?: string; key?: CryptoKey} = {}) {
  return new jose.SignJWT({client_id: env.cliClientId, ...claims})
    .setProtectedHeader({alg: "EdDSA", kid: opts.kid ?? "mentra-oidc-1", typ: opts.typ ?? "at+jwt"})
    .setIssuer(env.issuer)
    .setAudience("urn:mentra:core")
    .setSubject("user-a")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(opts.key ?? core.privateKey)
}

async function miniappToken(
  claims: Record<string, unknown> = {localBuild: true},
  opts: {sub?: string; aud?: string; iss?: string; kid?: string; exp?: string; key?: CryptoKey} = {},
) {
  return new jose.SignJWT(claims)
    .setProtectedHeader({alg: "EdDSA", kid: opts.kid ?? "mentra-miniapp-1"})
    .setIssuer(opts.iss ?? "cloud-core")
    .setAudience(opts.aud ?? "com.example.notes")
    .setSubject(opts.sub ?? "user-a")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "1h")
    .sign(opts.key ?? core.privateKey)
}

describe("mentra login's token opens a tunnel", () => {
  test("names the developer", async () => {
    expect(await verifyCliToken(await cliToken(), env, keys)).toBe("user-a")
  })
  test("refused: another client, another key, another kid, not an access token", async () => {
    expect(await verifyCliToken(await cliToken({client_id: "mcp_01ABC"}), env, keys)).toBeNull()
    expect(await verifyCliToken(await cliToken({}, {key: other.privateKey}), env, keys)).toBeNull()
    expect(await verifyCliToken(await cliToken({}, {kid: "mentra-miniapp-1"}), env, keys)).toBeNull()
    expect(await verifyCliToken(await cliToken({}, {typ: "JWT"}), env, keys)).toBeNull()
    expect(await verifyCliToken("not-a-token", env, keys)).toBeNull()
  })
  test("refused: another deployment's sign-in server", async () => {
    expect(await verifyCliToken(await cliToken(), RELAY_ENVIRONMENTS.prod!, keys)).toBeNull()
  })
})

describe("a development build's miniapp token reaches its owner's tunnel", () => {
  test("the owner's local-build token for the tunnel's package", async () => {
    expect(await verifyMiniappToken(await miniappToken(), tunnel, env, keys)).toBe(true)
    expect(await verifyMiniappToken(await miniappToken({localBuild: true}, {iss: env.coreUrl}), tunnel, env, keys)).toBe(true)
  })
  test("refused: someone else, another package, a release's token, a workspace's", async () => {
    expect(await verifyMiniappToken(await miniappToken({localBuild: true}, {sub: "user-b"}), tunnel, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken({localBuild: true}, {aud: "com.example.other"}), tunnel, env, keys)).toBe(
      false,
    )
    expect(await verifyMiniappToken(await miniappToken({}), tunnel, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken({workspaceId: "w1"}), tunnel, env, keys)).toBe(false)
  })
  test("refused: another key, another kid, another issuer, expired", async () => {
    expect(await verifyMiniappToken(await miniappToken(undefined, {key: other.privateKey}), tunnel, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken(undefined, {kid: "mentra-oidc-1"}), tunnel, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken(undefined, {iss: "https://evil.example"}), tunnel, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken(undefined, {exp: "-5m"}), tunnel, env, keys)).toBe(false)
  })
  test("refused: the developer's CLI token is not a miniapp token", async () => {
    expect(await verifyMiniappToken(await cliToken(), tunnel, env, keys)).toBe(false)
  })
})

describe("a shared tunnel lets anyone signed in to a Mentra App through", () => {
  const shared = {...tunnel, shared: true}
  test("anyone's local-build token for the tunnel's package", async () => {
    expect(await verifyMiniappToken(await miniappToken({localBuild: true}, {sub: "user-b"}), shared, env, keys)).toBe(true)
    expect(await verifyMiniappToken(await miniappToken(), shared, env, keys)).toBe(true)
  })
  test("refused: another package, a release's token, a workspace's, another key, the CLI's token", async () => {
    expect(
      await verifyMiniappToken(await miniappToken({localBuild: true}, {sub: "user-b", aud: "com.example.other"}), shared, env, keys),
    ).toBe(false)
    expect(await verifyMiniappToken(await miniappToken({}, {sub: "user-b"}), shared, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken({workspaceId: "w1"}, {sub: "user-b"}), shared, env, keys)).toBe(false)
    expect(
      await verifyMiniappToken(await miniappToken(undefined, {sub: "user-b", key: other.privateKey}), shared, env, keys),
    ).toBe(false)
    expect(await verifyMiniappToken(await cliToken(), shared, env, keys)).toBe(false)
  })
  test("not shared, as each connect without --share sets it: the owner only", async () => {
    const own = {...tunnel, shared: false}
    expect(await verifyMiniappToken(await miniappToken({localBuild: true}, {sub: "user-b"}), own, env, keys)).toBe(false)
    expect(await verifyMiniappToken(await miniappToken(), own, env, keys)).toBe(true)
  })
})

test("tunnel ids are stable, keyed, and differ per person and package", async () => {
  const id = await tunnelId("k1", "user-a", "com.example.notes")
  expect(id).toMatch(/^[a-z2-7]{16}$/)
  expect(await tunnelId("k1", "user-a", "com.example.notes")).toBe(id)
  expect(await tunnelId("k2", "user-a", "com.example.notes")).not.toBe(id)
  expect(await tunnelId("k1", "user-b", "com.example.notes")).not.toBe(id)
  expect(await tunnelId("k1", "user-a", "com.example.other")).not.toBe(id)
})

test("bearer tokens and package names", () => {
  expect(bearerToken("Bearer abc.def-ghi")).toBe("abc.def-ghi")
  expect(bearerToken("Basic abc")).toBeNull()
  expect(bearerToken(null)).toBeNull()
  expect(isPackageName("com.example.notes")).toBe(true)
  expect(isPackageName("notes")).toBe(false)
  expect(isPackageName("com.Example.notes")).toBe(false)
})
