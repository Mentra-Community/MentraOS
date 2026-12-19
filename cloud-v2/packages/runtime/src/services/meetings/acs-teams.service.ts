/**
 * @fileoverview ACS credentials for the Mentra App's phone-native Teams calls.
 *
 * A person signed in with Microsoft gets an ACS token as their own Teams user:
 * the app sends its Microsoft token for ACS's Teams scopes, and Microsoft
 * exchanges it (`getTokenForTeamsUser`) against the app it was issued to and
 * the person's object ID, both from here, never from the request. Everyone
 * else, and a person Microsoft says has no Teams license, gets a guest token.
 *
 * Which Microsoft sign-ins are Teams users (`teamsSubjectFor`), from
 * `ENTRA_CLIENT_ID` (the app the person's Microsoft token is issued to) and
 * `ENTRA_TENANT_ID`:
 *   - a directory ID: a Private Cloud's own directory, the only one;
 *   - `organizations`: hosted Mentra, with Mentra's multitenant app. Every
 *     directory Core signs a person in from with that app, which Core does
 *     only for a directory that has connected (`(entra:<tid>, oid)`), and
 *     never Microsoft's directories for personal accounts.
 */

import {CommunicationIdentityClient, type CommunicationUserToken} from "@azure/communication-identity"
import type {VerifiedAccessToken} from "@mentra/cloud-shared"

export const ACS_GUEST_TOKEN_EXPIRES_IN_MINUTES = 120
export const ACS_GUEST_MINT_LIMIT_PER_WINDOW = 12
export const ACS_GUEST_MINT_WINDOW_MS = 10 * 60 * 1000
export const ACS_GUEST_TOKEN_REUSE_MIN_REMAINING_MS = 15 * 60 * 1000
export const ACS_GUEST_STATE_IDLE_TTL_MS = 4 * 60 * 60 * 1000
export const ACS_GUEST_STATE_MAX_ENTRIES = 10_000
const ACS_GUEST_STATE_SWEEP_INTERVAL_MS = 5 * 60 * 1000
const ACS_GUEST_STATE_SWEEP_BATCH_SIZE = 25

export interface AcsIdentityClient {
  createUserAndToken(
    scopes: string[],
    options: {tokenExpiresInMinutes: number},
  ): Promise<Pick<CommunicationUserToken, "token" | "expiresOn" | "user">>
  getToken?(
    user: {communicationUserId: string},
    scopes: string[],
    options: {tokenExpiresInMinutes: number},
  ): Promise<Pick<CommunicationUserToken, "token" | "expiresOn">>
  deleteUser?(user: {communicationUserId: string}): Promise<void>
  getTokenForTeamsUser(input: {
    teamsUserAadToken: string
    clientId: string
    userObjectId: string
  }): Promise<{token: string; expiresOn: Date}>
}

export type AcsMeetingCredential =
  | {
      token: string
      expiresOn: string
      identityMode: "guest"
      acsUserId: string
      guestReason?: "teams-license-unavailable"
    }
  | {
      token: string
      expiresOn: string
      identityMode: "teams-user"
    }

interface GuestMintState {
  mints: number[]
  acsUserId?: string
  cached?: Extract<AcsMeetingCredential, {identityMode: "guest"}>
  inFlight?: Promise<Extract<AcsMeetingCredential, {identityMode: "guest"}>>
  cleanupInFlight?: Promise<void>
  lastAccessedAt: number
}

const guestMintState = new Map<string, GuestMintState>()
let lastGuestStateSweepAt = 0
let testClient: AcsIdentityClient | null = null

export class TeamsIdentityRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TeamsIdentityRejectedError"
  }
}

export class AcsCredentialError extends Error {
  constructor(
    message: string,
    readonly status: 429 | 502 | 503,
  ) {
    super(message)
    this.name = "AcsCredentialError"
  }
}

export interface TeamsSubject {
  token: string
  tenantId: string
  objectId: string
}

export function assertAcsTeamsConfigured(): void {
  if (!process.env.ACS_CONNECTION_STRING?.trim()) throw new Error("meetings service requires ACS_CONNECTION_STRING")
}

/** `ENTRA_TENANT_ID` on hosted Mentra: every directory Core signs people in from with Mentra's multitenant app. */
export const ANY_CONNECTED_DIRECTORY = "organizations"

/** Microsoft's directories for personal (consumer) accounts: never a Teams user here. */
const CONSUMER_DIRECTORY_IDS: ReadonlySet<string> = new Set([
  "9188040d-6c67-4c5b-b112-36a304b66dad",
  "9cd80435-793b-4f48-844b-6b3f37d1c1f3",
])

function isDirectoryId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
}

/** Whether people of directory `tid` may be Teams users on this Runtime. */
function directoryAllowed(tid: string, directory: string): boolean {
  if (directory === ANY_CONNECTED_DIRECTORY) return isDirectoryId(tid) && !CONSUMER_DIRECTORY_IDS.has(tid)
  return tid === directory
}

/**
 * The Teams user an authenticated Runtime caller is, for the opaque Microsoft token they sent. Their directory and
 * object ID come from the Core-signed identity, never from the request or the token: ACS, the token's resource
 * server, checks the token against them. Microsoft-owned access tokens are not necessarily readable JWTs:
 * https://learn.microsoft.com/entra/identity-platform/access-tokens#token-ownership
 */
export function teamsSubjectFor(identity: VerifiedAccessToken, token: string): TeamsSubject {
  const federated = identity.federatedIdentity
  const rejected = () => new TeamsIdentityRejectedError("Teams identity exchange rejected")
  if (!federated || federated.providerKind !== "microsoft-entra") throw rejected()
  const tid = federated.directoryTenantId
  if (!tid || !federated.subject) throw rejected()
  // The directory's own v2.0 issuer: a sign-in from one directory never passes as another's.
  if (federated.issuer !== `https://login.microsoftonline.com/${tid}/v2.0`) throw rejected()
  const {directory} = teamsUserConfiguration()
  if (!directoryAllowed(tid, directory)) throw rejected()
  // Hosted Mentra: Core keys a person of Mentra's multitenant app `entra:<tid>`, and signs them in only once their
  // directory has connected. Another sign-in source on that Core is not a Teams user of Mentra's app.
  if (directory === ANY_CONNECTED_DIRECTORY && identity.tenantId !== `entra:${tid}`) throw rejected()
  return {token, tenantId: tid, objectId: federated.subject}
}

export async function exchangeAcsTeamsUserToken(
  subject: TeamsSubject,
): Promise<Extract<AcsMeetingCredential, {identityMode: "teams-user"}>> {
  const {directory, clientId} = teamsUserConfiguration()
  if (!directoryAllowed(subject.tenantId, directory) || !subject.objectId)
    throw new TeamsIdentityRejectedError("Teams token subject does not match Runtime identity")
  const client = identityClient()
  let result
  try {
    // These trusted identifiers must never come from the request body or a decoded
    // access token. Microsoft validates both against its opaque token.
    result = await client.getTokenForTeamsUser({
      teamsUserAadToken: subject.token,
      clientId,
      userObjectId: subject.objectId,
    })
  } catch (error) {
    if (isTeamsLicenseUnavailable(error)) throw error
    const status = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined
    if (status === 400 || status === 401 || status === 403)
      throw new TeamsIdentityRejectedError(
        "Microsoft could not verify your Teams account. Sign in again or contact your administrator",
      )
    if (status === 429) throw new AcsCredentialError("Microsoft Teams is busy; try again later", 429)
    // Azure errors can include the request (and its bearer). Never forward/log them.
    throw new AcsCredentialError("Teams identity provider unavailable", 502)
  }
  return {
    token: result.token,
    expiresOn: result.expiresOn.toISOString(),
    identityMode: "teams-user",
  }
}

/** Only Microsoft's explicit license rejection permits automatic guest joining. */
export function isTeamsLicenseUnavailable(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && error.code === "UserLicenseNotPresentForbidden"
  )
}

/** The subject identifiers must come from the authenticated Runtime user. */
export async function issueAcsTeamsCredential(
  subject: TeamsSubject,
  authenticatedUserId: string,
): Promise<AcsMeetingCredential> {
  try {
    return await exchangeAcsTeamsUserToken(subject)
  } catch (error) {
    if (!isTeamsLicenseUnavailable(error)) throw error
    return {...(await mintAcsGuestToken(authenticatedUserId)), guestReason: "teams-license-unavailable"}
  }
}

export async function mintAcsGuestToken(
  authenticatedUserId: string,
): Promise<Extract<AcsMeetingCredential, {identityMode: "guest"}>> {
  const now = Date.now()
  const state = await guestStateFor(authenticatedUserId, now)
  if (state.cached && Date.parse(state.cached.expiresOn) - now > ACS_GUEST_TOKEN_REUSE_MIN_REMAINING_MS) {
    return state.cached
  }
  if (state.inFlight) return state.inFlight

  const mint = mintGuestTokenForState(state, now)
  state.inFlight = mint
  try {
    return await mint
  } finally {
    if (state.inFlight === mint) state.inFlight = undefined
    state.lastAccessedAt = Date.now()
  }
}

async function mintGuestTokenForState(
  state: GuestMintState,
  now: number,
): Promise<Extract<AcsMeetingCredential, {identityMode: "guest"}>> {
  enforceGuestMintLimit(state, now)

  try {
    const client = identityClient()
    const options = {
      tokenExpiresInMinutes: ACS_GUEST_TOKEN_EXPIRES_IN_MINUTES,
    }
    let credential: Extract<AcsMeetingCredential, {identityMode: "guest"}>
    if (state.acsUserId && client.getToken) {
      const result = await client.getToken({communicationUserId: state.acsUserId}, ["voip"], options)
      credential = {
        token: result.token,
        expiresOn: result.expiresOn.toISOString(),
        identityMode: "guest",
        acsUserId: state.acsUserId,
      }
    } else {
      const result = await client.createUserAndToken(["voip"], options)
      credential = {
        token: result.token,
        expiresOn: result.expiresOn.toISOString(),
        identityMode: "guest",
        acsUserId: result.user.communicationUserId,
      }
    }
    state.acsUserId = credential.acsUserId
    state.cached = credential
    return credential
  } catch (error) {
    if (error instanceof AcsCredentialError) throw error
    // Only a confirmed missing ACS user invalidates the reusable identity.
    // Network, throttling, and provider failures must not rotate the caller to
    // a new communication user on the next retry.
    if (isMissingAcsUserError(error)) {
      state.acsUserId = undefined
      state.cached = undefined
    }
    throw new AcsCredentialError("Teams meeting provider unavailable", 502)
  }
}

export function resetAcsTeamsAuthCache(): void {
  guestMintState.clear()
  lastGuestStateSweepAt = 0
  testClient = null
}

/** Test-only observation for the bounded in-process guest state. */
export function getAcsGuestStateSizeForTests(): number {
  return guestMintState.size
}

/** Test-only seam for exercising both ACS identity operations without Azure. */
export function setAcsIdentityClientForTests(client: AcsIdentityClient | null): void {
  testClient = client
  guestMintState.clear()
  lastGuestStateSweepAt = 0
}

function identityClient(): AcsIdentityClient {
  assertAcsTeamsConfigured()
  return testClient ?? new CommunicationIdentityClient(process.env.ACS_CONNECTION_STRING!)
}

/** The app people's Teams tokens are issued to, and the directory they may be from (or `organizations`). */
function teamsUserConfiguration(): {
  directory: string
  clientId: string
} {
  const directory = process.env.ENTRA_TENANT_ID?.trim()
  const clientId = process.env.ENTRA_CLIENT_ID?.trim()
  if (!directory || !clientId) {
    throw new AcsCredentialError("Microsoft Teams employee identity is not configured", 503)
  }
  return {directory, clientId}
}

async function guestStateFor(authenticatedUserId: string, now: number): Promise<GuestMintState> {
  let state = guestMintState.get(authenticatedUserId)
  if (state) {
    if (state.cleanupInFlight) {
      await state.cleanupInFlight
      return guestStateFor(authenticatedUserId, Date.now())
    }
    state.lastAccessedAt = now
    return state
  }

  pruneGuestMintState(now)
  if (guestMintState.size >= ACS_GUEST_STATE_MAX_ENTRIES) {
    const cleanup = [...guestMintState.values()].find(({cleanupInFlight}) => cleanupInFlight)?.cleanupInFlight
    if (cleanup) {
      await cleanup
      if (guestMintState.size >= ACS_GUEST_STATE_MAX_ENTRIES) {
        throw new AcsCredentialError("Teams credential service is temporarily at capacity", 503)
      }
      return guestStateFor(authenticatedUserId, Date.now())
    }
    throw new AcsCredentialError("Teams credential service is temporarily at capacity", 503)
  }

  state = {mints: [], lastAccessedAt: now}
  guestMintState.set(authenticatedUserId, state)
  return state
}

function pruneGuestMintState(now: number): void {
  if (
    now - lastGuestStateSweepAt >= ACS_GUEST_STATE_SWEEP_INTERVAL_MS ||
    guestMintState.size >= ACS_GUEST_STATE_MAX_ENTRIES
  ) {
    lastGuestStateSweepAt = now
    let started = 0
    for (const [userId, state] of guestMintState) {
      if (
        started < ACS_GUEST_STATE_SWEEP_BATCH_SIZE &&
        !state.inFlight &&
        !state.cleanupInFlight &&
        now - state.lastAccessedAt >= ACS_GUEST_STATE_IDLE_TTL_MS
      ) {
        startGuestStateCleanup(userId, state)
        started += 1
      }
    }
  }
}

function startGuestStateCleanup(userId: string, state: GuestMintState): void {
  const client = identityClient()
  if (state.acsUserId && !client.deleteUser) return
  const deletion = state.acsUserId
    ? Promise.resolve().then(() => client.deleteUser!({communicationUserId: state.acsUserId!}))
    : Promise.resolve()
  const cleanup = deletion
    .then(
      () => true,
      (error) => isMissingAcsUserError(error),
    )
    .then((identityIsGone) => {
      if (
        identityIsGone &&
        guestMintState.get(userId) === state &&
        state.cleanupInFlight === cleanup &&
        !state.inFlight
      ) {
        guestMintState.delete(userId)
      }
    })
    .finally(() => {
      // Retain the mapping when ACS cleanup fails transiently so we never lose
      // track of a persistent identity and create an orphan on the next request.
      if (guestMintState.get(userId) === state && state.cleanupInFlight === cleanup) {
        state.cleanupInFlight = undefined
      }
    })
  state.cleanupInFlight = cleanup
}

function isMissingAcsUserError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const candidate = error as {
    status?: unknown
    statusCode?: unknown
    code?: unknown
  }
  return (
    candidate.status === 404 ||
    candidate.statusCode === 404 ||
    candidate.code === "ResourceNotFound" ||
    candidate.code === "UserNotFound" ||
    candidate.code === "IdentityNotFound"
  )
}

function enforceGuestMintLimit(state: GuestMintState, now: number): void {
  state.mints = state.mints.filter((mintedAt) => now - mintedAt < ACS_GUEST_MINT_WINDOW_MS)
  if (state.mints.length >= ACS_GUEST_MINT_LIMIT_PER_WINDOW) {
    throw new AcsCredentialError("Too many Teams credential requests. Try again in a few minutes.", 429)
  }
  state.mints.push(now)
}
