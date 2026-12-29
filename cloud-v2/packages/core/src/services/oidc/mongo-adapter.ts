/**
 * @fileoverview MongoDB storage for Core's OpenID Connect provider.
 *
 * One collection per provider model, `oidc_<model>` (`oidc_session`,
 * `oidc_grant`, `oidc_authorization_code`, `oidc_refresh_token`, ...). Each
 * document is `{_id, payload, expiresAt, consumedAt?, grantId?, uid?,
 * accountId?}`; `expiresAt` carries a TTL index, and `grantId`, `uid` and
 * `accountId` are indexed for revocation and session lookup.
 *
 * - Bearer values (authorization codes, refresh tokens, opaque access tokens)
 *   are stored only as their SHA-256: a database read yields nothing a client
 *   could present.
 * - Consumption is atomic: a code or refresh token is consumed by one
 *   conditional update. The library checks `consumed` before calling
 *   `consume`, so two concurrent redemptions could both pass that check; the
 *   loser of the update ends the whole grant and fails with `invalid_grant`,
 *   exactly as a replay does.
 * - Clients are not stored here: the `Client` model reads Core's client
 *   registry (`clients.ts`).
 *
 * The adapter uses Core's Mongoose connection at call time, so it follows
 * whichever database Core is connected to.
 */

import {createHash} from "node:crypto"

import mongoose from "mongoose"
import {errors} from "oidc-provider"

import {findClient, providerClientMetadata} from "./clients"

/** Models whose ids are bearer values: stored hashed. */
const HASHED_MODELS = new Set(["AccessToken", "AuthorizationCode", "RefreshToken"])
/** Models that belong to a grant and end with it. */
const GRANT_MEMBER_MODELS = ["AccessToken", "AuthorizationCode", "RefreshToken"] as const
/** Every model this adapter stores, with the secondary indexes it needs. */
export const OIDC_STORED_MODELS: ReadonlyArray<{model: string; indexes: ReadonlyArray<"grantId" | "uid" | "accountId">}> = [
  {model: "Session", indexes: ["uid", "accountId"]},
  {model: "Interaction", indexes: []},
  {model: "Grant", indexes: ["accountId"]},
  {model: "AuthorizationCode", indexes: ["grantId"]},
  {model: "RefreshToken", indexes: ["grantId"]},
  {model: "AccessToken", indexes: ["grantId"]},
  {model: "ReplayDetection", indexes: []},
]

export function oidcCollectionName(model: string): string {
  return `oidc_${model.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()}`
}

interface StoredDocument {
  _id: string
  payload: Record<string, unknown>
  expiresAt?: Date
  consumedAt?: number
  grantId?: string
  uid?: string
  accountId?: string
}

function collection(model: string) {
  const db = mongoose.connection.db
  if (!db) throw new Error("the provider's storage is not connected")
  return db.collection<StoredDocument>(oidcCollectionName(model))
}

function storageKey(model: string, id: string): string {
  return HASHED_MODELS.has(model) ? createHash("sha256").update(id).digest("hex") : id
}

/** Create the provider's collections and indexes (startup migration). Idempotent. */
export async function ensureOidcCollections(): Promise<void> {
  for (const {model, indexes} of OIDC_STORED_MODELS) {
    const target = collection(model)
    await target.createIndex({expiresAt: 1}, {expireAfterSeconds: 0})
    for (const field of indexes) await target.createIndex({[field]: 1})
  }
}

/** End one grant: its codes, tokens and the grant itself. */
export async function revokeGrantEverywhere(grantId: string): Promise<void> {
  await Promise.all([
    ...GRANT_MEMBER_MODELS.map(model => collection(model).deleteMany({grantId})),
    collection("Grant").deleteOne({_id: grantId}),
  ])
}

/** An authorization code or refresh token a token request presented, by its value. */
export interface SpentCredential {
  model: "AuthorizationCode" | "RefreshToken"
  value: string
}

/**
 * Undo a token exchange whose answer Core could not deliver: the refresh token it issued is removed, and the
 * code or refresh token it spent is usable again. Only for an exchange the provider accepted and Core then
 * failed to finish (`api/oidc/oidc.api.ts`): there is never a moment with two working refresh tokens, since
 * the new one is removed first.
 */
export async function undoTokenExchange(spent: SpentCredential, issuedRefreshToken: string | null): Promise<void> {
  if (issuedRefreshToken) await collection("RefreshToken").deleteOne({_id: storageKey("RefreshToken", issuedRefreshToken)})
  await collection(spent.model).updateOne({_id: storageKey(spent.model, spent.value)}, {$unset: {consumedAt: ""}})
}

/** A person's grant to a client, as remembered consent and Connected apps read it. */
export interface StoredGrant {
  grantId: string
  clientId: string
  scopes: string[]
  /** The scopes granted for each resource (for an AI client, the Mentra MCP's: `mcp read` or `mcp read write`). */
  resources: Record<string, string[]>
  grantedAt: Date | null
}

function storedGrant(document: StoredDocument): StoredGrant {
  const payload = document.payload as {clientId?: unknown; iat?: unknown; openid?: {scope?: unknown}; resources?: unknown}
  const resources: Record<string, string[]> = {}
  if (payload.resources && typeof payload.resources === "object") {
    for (const [resource, scope] of Object.entries(payload.resources as Record<string, unknown>)) {
      if (typeof scope === "string") resources[resource] = scope.split(" ").filter(Boolean)
    }
  }
  return {
    grantId: document._id,
    clientId: typeof payload.clientId === "string" ? payload.clientId : "",
    scopes: typeof payload.openid?.scope === "string" ? payload.openid.scope.split(" ").filter(Boolean) : [],
    resources,
    grantedAt: typeof payload.iat === "number" ? new Date(payload.iat * 1000) : null,
  }
}

/** One unexpired grant of a person, or null: what the Mentra MCP reads at every call. */
export async function findGrant(grantId: string, accountId: string): Promise<StoredGrant | null> {
  const document = await collection("Grant").findOne({_id: grantId, accountId, expiresAt: {$gt: new Date()}})
  return document ? storedGrant(document) : null
}

/** A person's unexpired grants, oldest first; with `clientId`, only that client's. */
export async function listGrants(accountId: string, clientId?: string): Promise<StoredGrant[]> {
  const filter: Record<string, unknown> = {accountId, expiresAt: {$gt: new Date()}}
  if (clientId !== undefined) filter["payload.clientId"] = clientId
  const documents = await collection("Grant").find(filter).toArray()
  return documents
    .map(storedGrant)
    .sort((a, b) => (a.grantedAt?.getTime() ?? 0) - (b.grantedAt?.getTime() ?? 0))
}

/** End every grant a person gave one client: its codes and tokens with them. Returns how many grants ended. */
export async function revokeGrantsOfClient(accountId: string, clientId: string): Promise<number> {
  const grants = await listGrants(accountId, clientId)
  await Promise.all(grants.map(grant => revokeGrantEverywhere(grant.grantId)))
  return grants.length
}

/**
 * End every provider session and grant of a person: the sign-in site asks for
 * credentials again, and every client's next refresh fails.
 */
export async function revokeProviderSessionsAndGrants(accountId: string): Promise<{sessions: number; grants: number}> {
  const grants = await collection("Grant").find({accountId}, {projection: {_id: 1}}).toArray()
  await Promise.all(grants.map(grant => revokeGrantEverywhere(grant._id)))
  const sessions = await collection("Session").deleteMany({accountId})
  await collection("Interaction").deleteMany({"payload.result.login.accountId": accountId})
  return {sessions: sessions.deletedCount, grants: grants.length}
}

/** `oidc-provider`'s storage adapter, one instance per model. */
export class MongoAdapter {
  constructor(private readonly model: string) {}

  async upsert(id: string, payload: Record<string, unknown>, expiresIn?: number): Promise<void> {
    if (this.model === "Client") throw new Error("clients come from Core's client registry")
    const stored: Record<string, unknown> = {...payload}
    if (HASHED_MODELS.has(this.model)) delete stored.jti
    const set: Partial<StoredDocument> = {payload: stored}
    if (typeof expiresIn === "number") set.expiresAt = new Date(Date.now() + expiresIn * 1000)
    if (typeof payload.grantId === "string") set.grantId = payload.grantId
    if (typeof payload.uid === "string") set.uid = payload.uid
    if (typeof payload.accountId === "string") set.accountId = payload.accountId
    await collection(this.model).updateOne({_id: storageKey(this.model, id)}, {$set: set}, {upsert: true})
  }

  async find(id: string): Promise<Record<string, unknown> | undefined> {
    if (this.model === "Client") {
      const client = await findClient(id)
      return client ? providerClientMetadata(client) : undefined
    }
    const document = await collection(this.model).findOne({_id: storageKey(this.model, id)})
    return this.toPayload(document, id)
  }

  async findByUid(uid: string): Promise<Record<string, unknown> | undefined> {
    const document = await collection(this.model).findOne({uid})
    return this.toPayload(document, document?._id)
  }

  async findByUserCode(): Promise<undefined> {
    return undefined
  }

  async consume(id: string): Promise<void> {
    const key = storageKey(this.model, id)
    const won = await collection(this.model).findOneAndUpdate(
      {_id: key, consumedAt: {$exists: false}},
      {$set: {consumedAt: Math.floor(Date.now() / 1000)}},
    )
    if (won) return
    // Lost a concurrent redemption: the same rule as a replay.
    const document = await collection(this.model).findOne({_id: key}, {projection: {grantId: 1}})
    if (document?.grantId) await revokeGrantEverywhere(document.grantId)
    throw new errors.InvalidGrant(`${this.model === "RefreshToken" ? "refresh token" : "grant"} already used`)
  }

  async destroy(id: string): Promise<void> {
    await collection(this.model).deleteOne({_id: storageKey(this.model, id)})
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await collection(this.model).deleteMany({grantId})
  }

  private toPayload(document: StoredDocument | null, id: string | undefined): Record<string, unknown> | undefined {
    if (!document) return undefined
    if (document.expiresAt && document.expiresAt.getTime() <= Date.now()) return undefined
    const payload: Record<string, unknown> = {...document.payload}
    if (HASHED_MODELS.has(this.model) && id !== undefined) payload.jti = id
    if (document.consumedAt !== undefined) payload.consumed = document.consumedAt
    return payload
  }
}
