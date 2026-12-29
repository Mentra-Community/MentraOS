/**
 * @fileoverview Checking the Microsoft tokens of people signing in with Mentra's
 * multitenant app.
 *
 * Every directory signs with Microsoft's common keys, and the issuer is the
 * directory's own: `https://login.microsoftonline.com/{tid}/v2.0`. So a token
 * is checked against the issuer its own `tid` names, and `iss` must equal it
 * exactly: a token from one directory can never pass as another's. The person
 * is `(entra:<tid>, oid)`: `oid` is the same for every app in the directory,
 * unlike `sub`.
 *
 *   - The phone's access token (`verifySessionToken`): `aud` the app's client
 *     ID, `scp` containing `mentra.session`, `azp` the app itself (the Mentra
 *     App signs in as Mentra's app).
 *   - A website's ID token (`verifyWebIdToken`): `aud` the client ID and the
 *     sign-in's `nonce`.
 *
 * Microsoft's directories for personal accounts are refused here, whatever the
 * token says: they can never connect.
 *
 * Directory roles: `wids` holds the template IDs of the person's active,
 * tenant-wide Entra roles (the app registration's `groupMembershipClaims` is
 * `DirectoryRole`). The connect page reads it to know whether the person can
 * approve Mentra for their directory (`connect.service.ts`).
 *
 * Email: `email` is optional in Microsoft's tokens and set by the directory, so
 * it is trusted as verified only when `xms_edov` (the email's domain is
 * verified in the directory) is true. It names the person; it never
 * identifies them, and never makes them an Organization Admin: the directory's
 * own admins decide which domains it verifies (`isOrganizationAdminEmail`).
 * An account with no mailbox (`mail` empty in Entra) has no
 * `email` at all: the person is still `(entra:<tid>, oid)`, with no verified
 * email, so nothing addressed to an email reaches them (invitations).
 *
 * Sign-in name: `preferred_username` (usually the UPN) is the person's sign-in
 * name, which the directory can change. Core shows it where it names a person
 * who has no verified email (`displayAddress`: the Portal's Members, the connect
 * page), finds the company's domain from it, and hints it to Microsoft when the
 * person's hour is over (`signin_identities.signInName`), but never trusts it as
 * an email: it never sets `emailVerified`, nothing is matched on it, and no email
 * goes to it.
 */

import {COMPANY_TENANT_PREFIX} from "@mentra/cloud-shared"
import * as jose from "jose"

import {canonicalEmail} from "../signin/email-trust"
import {IdentityProviderUnavailableError} from "../signin/idp-tokens"
import {KeySetUnavailableError, verifyWithKeySet} from "../signin/key-sets"
import {directoryIssuer, isDirectoryId, MICROSOFT_JWKS_URL, microsoftApp, SESSION_SCOPE} from "./app"

const CLOCK_TOLERANCE_SEC = 60

/** Microsoft's directory for personal (consumer) accounts, and the tenant ID of personal accounts' tokens. */
export const CONSUMER_DIRECTORY_IDS: ReadonlySet<string> = new Set([
  "9188040d-6c67-4c5b-b112-36a304b66dad",
  "9cd80435-793b-4f48-844b-6b3f37d1c1f3",
])

/** The source ID of Mentra's Microsoft app, in `signin_identities` and Core's callback path. */
export const MICROSOFT_SOURCE_ID = "microsoft"

/**
 * How long a company person's sign-in is good for, on the phone and on websites alike. The phone's Core session is
 * one access token of this lifetime, never refreshed (`refreshSession`); a website's sign-in at Core's sign-in server,
 * its tokens and a Portal session end this long after the person signed in with Microsoft, and the next sign-in goes
 * back to Microsoft, which refuses someone their company disabled and applies its Conditional Access.
 */
export const COMPANY_SESSION_MAX_AGE_MS = 60 * 60_000

/** When a sign-in at `authTime` by someone of tenant `tenantId` ends: `authTime` plus an hour for `entra:` tenants, else null. */
export function companySignInExpiresAt(tenantId: string, authTime: Date): Date | null {
  return directoryOfTenant(tenantId) ? new Date(authTime.getTime() + COMPANY_SESSION_MAX_AGE_MS) : null
}

/**
 * When a phone session from the Microsoft access token of `person` must end (Unix seconds): the token's own `exp`,
 * and at most an hour after Microsoft issued it, whatever lifetime Microsoft gave it (60 to 90 minutes, or a day for
 * a client that handles Continuous Access Evaluation). Microsoft checked the person when it issued the token, so the
 * session ends within the hour of that check however late the token is exchanged. Null without `iat` or `exp`.
 */
export function companySessionEndsAt(person: Pick<MicrosoftPerson, "issuedAt" | "expiresAt">): number | null {
  if (typeof person.issuedAt !== "number" || typeof person.expiresAt !== "number") return null
  return Math.min(person.expiresAt, person.issuedAt + COMPANY_SESSION_MAX_AGE_MS / 1000)
}

/** Core's key for people of directory `tid`: `entra:<tid>`. */
export function microsoftTenantId(tid: string): string {
  return `${COMPANY_TENANT_PREFIX}${tid}`
}

/** The directory of a Core tenant ID `entra:<tid>`, or null for any other tenant. */
export function directoryOfTenant(tenantId: string): string | null {
  if (!tenantId.startsWith(COMPANY_TENANT_PREFIX)) return null
  const tid = tenantId.slice(COMPANY_TENANT_PREFIX.length)
  return isDirectoryId(tid) ? tid : null
}

/** A Microsoft token Core refused (as opposed to Microsoft's keys being unreachable). */
export class MicrosoftTokenRefused extends Error {
  override name = "MicrosoftTokenRefused"
}

export interface MicrosoftPerson {
  /** The directory. */
  tid: string
  /** The person in the directory. */
  oid: string
  issuer: string
  email: string | null
  emailVerified: boolean
  name: string | null
  /** The address the person signs in with (`preferred_username`), for display; never trusted. */
  username: string | null
  /** `wids`: template IDs of the person's active tenant-wide directory roles (empty when the token has none). */
  directoryRoles: string[]
  issuedAt: number | null
  /**
   * `auth_time`: when the person last actually signed in, which a silent renewal doesn't change (`iat` does). In
   * tokens for Mentra's API because its app registration asks for it as an optional claim (`register.ts`); null when
   * a token lacks it.
   */
  authTime: number | null
  expiresAt: number | null
  jti: string | null
}

/**
 * The address to show a Microsoft person by: their verified email, else their sign-in name (`preferred_username`).
 * An unverified email is never shown: the directory sets it, unchecked, so it could name anyone. Display only.
 */
export function displayAddress(person: {email?: string | null; emailVerified?: boolean | null; username?: string | null}): string | null {
  if (person.emailVerified === true && person.email) return person.email
  return person.username?.trim().toLowerCase() || null
}

/** Whether `iss` has the shape of a Microsoft directory's v2.0 issuer. */
export function looksLikeMicrosoftIssuer(iss: string | undefined): boolean {
  return typeof iss === "string" && /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/.test(iss)
}

async function verify(token: string, audience: string): Promise<{payload: jose.JWTPayload; tid: string; issuer: string}> {
  let claims: jose.JWTPayload
  try {
    claims = jose.decodeJwt(token)
  } catch {
    throw new MicrosoftTokenRefused("not a JWT")
  }
  const tid = claims.tid
  if (!isDirectoryId(tid)) throw new MicrosoftTokenRefused("no directory in the token")
  if (CONSUMER_DIRECTORY_IDS.has(tid)) throw new MicrosoftTokenRefused("a personal Microsoft account")
  const issuer = directoryIssuer(tid)
  try {
    const {payload} = await verifyWithKeySet(token, MICROSOFT_JWKS_URL, {
      issuer,
      audience,
      algorithms: ["RS256"],
      clockTolerance: CLOCK_TOLERANCE_SEC,
    })
    // `iss` was checked against the issuer of the token's own `tid`, and the signed `tid` is the one decoded.
    if (payload.tid !== tid) throw new MicrosoftTokenRefused("directory mismatch")
    return {payload, tid, issuer}
  } catch (err) {
    if (err instanceof KeySetUnavailableError) throw new IdentityProviderUnavailableError(err.message)
    if (err instanceof MicrosoftTokenRefused) throw err
    throw new MicrosoftTokenRefused(`token refused: ${(err as {code?: string})?.code ?? "invalid"}`)
  }
}

function person(payload: jose.JWTPayload, tid: string, issuer: string): MicrosoftPerson {
  const oid = payload.oid
  if (typeof oid !== "string" || !/^[0-9a-f-]{36}$/.test(oid)) throw new MicrosoftTokenRefused("no oid in the token")
  const email = canonicalEmail(payload.email)
  const username = typeof payload.preferred_username === "string" && payload.preferred_username ? payload.preferred_username : null
  return {
    tid,
    oid,
    issuer,
    email,
    emailVerified: email !== null && payload.xms_edov === true,
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : null,
    username,
    directoryRoles: Array.isArray(payload.wids) ? payload.wids.filter((id): id is string => typeof id === "string") : [],
    issuedAt: typeof payload.iat === "number" ? payload.iat : null,
    authTime: typeof payload.auth_time === "number" ? payload.auth_time : null,
    expiresAt: typeof payload.exp === "number" ? payload.exp : null,
    jti: typeof payload.uti === "string" ? payload.uti : null,
  }
}

/** The phone's access token for Mentra's session scope. */
export async function verifySessionToken(token: string): Promise<MicrosoftPerson> {
  const {clientId} = microsoftApp()
  const {payload, tid, issuer} = await verify(token, clientId)
  if (payload.ver !== "2.0") throw new MicrosoftTokenRefused("not a v2.0 token")
  const scopes = typeof payload.scp === "string" ? payload.scp.split(" ") : []
  if (!scopes.includes(SESSION_SCOPE)) throw new MicrosoftTokenRefused("not a Mentra session token")
  if (payload.azp !== clientId) throw new MicrosoftTokenRefused("issued to another app")
  return person(payload, tid, issuer)
}

/** A website sign-in's ID token, for the sign-in's `nonce`. */
export async function verifyWebIdToken(idToken: string, nonce: string): Promise<MicrosoftPerson> {
  const {payload, tid, issuer} = await verify(idToken, microsoftApp().clientId)
  if (typeof payload.nonce !== "string" || payload.nonce !== nonce) throw new MicrosoftTokenRefused("nonce mismatch")
  return person(payload, tid, issuer)
}

/** Why an app token can't say whether the directory approved Mentra, when it can't. */
export type AppTokenProblem = "not_a_jwt" | "wrong_directory" | "wrong_audience"

/** What Core read in an app token: its `roles`, and the claims that say which directory and app it is for. */
export interface AppTokenReading {
  roles: string[]
  /** Set when the token isn't one for Mentra's app in the directory asked for: its roles are then ignored. */
  problem: AppTokenProblem | null
  /** For the log when the approval isn't there: never the token itself. */
  claims: {tid: string | null; aud: string[]; ver: string | null; issuedAt: number | null}
}

/**
 * Reads an app token Core just got from Microsoft's token endpoint for directory `tid`. The token came straight from
 * Microsoft over TLS, so it is read, not verified; its `tid` and `aud` are still checked so that a mistake elsewhere
 * can never read one directory's approval as another's. Mentra's app accepts v2.0 tokens
 * (`requestedAccessTokenVersion: 2`), whose `aud` is the client ID; a v1.0 token's would be `api://<clientId>`.
 */
export function readAppToken(appToken: string, tid: string, clientId: string): AppTokenReading {
  let claims: jose.JWTPayload
  try {
    claims = jose.decodeJwt(appToken)
  } catch {
    return {roles: [], problem: "not_a_jwt", claims: {tid: null, aud: [], ver: null, issuedAt: null}}
  }
  const audience = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter((aud): aud is string => typeof aud === "string")
  const read = {
    tid: typeof claims.tid === "string" ? claims.tid : null,
    aud: audience,
    ver: typeof claims.ver === "string" ? claims.ver : null,
    issuedAt: typeof claims.iat === "number" ? claims.iat : null,
  }
  const roles = Array.isArray(claims.roles) ? claims.roles.filter((role): role is string => typeof role === "string") : []
  if (claims.tid !== tid) return {roles, problem: "wrong_directory", claims: read}
  if (!audience.includes(clientId) && !audience.includes(`api://${clientId}`)) return {roles, problem: "wrong_audience", claims: read}
  return {roles, problem: null, claims: read}
}
