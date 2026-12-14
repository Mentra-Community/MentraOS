/**
 * The two tokens the relay accepts, both signed by its Core (its JWKS):
 *
 * - `mentra login`'s access token opens a tunnel. It names the developer (`sub`).
 * - A development build's miniapp token reaches a tunnel. The Mentra App sends it when the relay asks for sign-in, and
 *   the miniapp sends it to its backend. It must name the tunnel's package and be a local build's: a development
 *   build's token never names a workspace, and is the only kind the phone gets for a build at a relay. It must also
 *   name the tunnel's owner, unless the tunnel is shared: then anyone signed in to a Mentra App gets through, and the
 *   tunnel's address, which nobody can work out, is what lets them in.
 */
import * as jose from "jose"

import type {RelayEnvironment} from "./config"

const CLOCK_TOLERANCE_SEC = 30
const PACKAGE_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

/** A key lookup, as `jose.createRemoteJWKSet` returns. */
export type KeySource = jose.JWTVerifyGetKey

/** The developer a `mentra login` access token names, or null when the relay doesn't accept it. */
export async function verifyCliToken(token: string, env: RelayEnvironment, keys: KeySource): Promise<string | null> {
  try {
    const header = jose.decodeProtectedHeader(token)
    if (header.alg !== "EdDSA" || header.kid !== "mentra-oidc-1") return null
    const {payload} = await jose.jwtVerify(token, keys, {
      issuer: env.issuer,
      audience: "urn:mentra:core",
      algorithms: ["EdDSA"],
      typ: "at+jwt",
      clockTolerance: CLOCK_TOLERANCE_SEC,
      requiredClaims: ["sub", "exp", "client_id"],
    })
    if (payload.client_id !== env.cliClientId) return null
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null
  } catch {
    return null
  }
}

/**
 * Whether a miniapp token lets its bearer reach the tunnel of `owner`'s development build of `packageName`: the owner's
 * only, or anyone's when the tunnel is `shared`.
 */
export async function verifyMiniappToken(
  token: string,
  tunnel: {owner: string; packageName: string; shared?: boolean},
  env: RelayEnvironment,
  keys: KeySource,
): Promise<boolean> {
  try {
    const header = jose.decodeProtectedHeader(token)
    if (header.alg !== "EdDSA" || header.kid !== "mentra-miniapp-1") return false
    const {payload} = await jose.jwtVerify(token, keys, {
      // Core signs with its origin, or the default `cloud-core`.
      issuer: ["cloud-core", env.coreUrl],
      audience: tunnel.packageName,
      algorithms: ["EdDSA"],
      clockTolerance: CLOCK_TOLERANCE_SEC,
      requiredClaims: ["sub", "exp"],
    })
    return payload.localBuild === true && (tunnel.shared === true || payload.sub === tunnel.owner)
  } catch {
    return false
  }
}

/** The bearer token of an `Authorization` header, or null. */
export function bearerToken(header: string | null): string | null {
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(header?.trim() ?? "")
  return match ? match[1]! : null
}

export function isPackageName(value: string | null): value is string {
  return typeof value === "string" && value.length <= 200 && PACKAGE_NAME.test(value)
}

/**
 * The tunnel of `owner`'s development build of `packageName`: the same for every `mentra dev` of theirs, so the phone's
 * install keeps its address. Keyed, so nobody can work out another person's tunnel from their id and package.
 */
export async function tunnelId(key: string, owner: string, packageName: string): Promise<string> {
  const hmacKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), {name: "HMAC", hash: "SHA-256"}, false, [
    "sign",
  ])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(`${owner}\n${packageName}`)))
  return base32(mac).slice(0, 16)
}

function base32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
  let out = ""
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return out
}
