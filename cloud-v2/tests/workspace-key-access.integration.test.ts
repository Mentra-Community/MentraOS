/**
 * @fileoverview Workspace keys made before Read and Write are given the access that keeps them doing what they
 * did, once, at Core's start (`migrateWorkspaceKeyAccess`).
 *
 * Old rows are written the way the earlier Core wrote them (capability names as scopes, a publishing key's
 * packages, a service-minted key's service), straight into the collection, since the model no longer has those
 * fields. Then the step runs, and each key is validated as a bearer token.
 *
 * Safety: the test connects through `localTestMongoUrl` (loopback only, random database name, ignores
 * `MONGO_URL`) and asserts the live connection is on that database before any destructive call. The database is
 * dropped in `afterAll`, only if the check passed.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/workspace-key-access.integration.test.ts`
 */

import {createHash, randomBytes} from "node:crypto"

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test"
import type {Model} from "mongoose"

import {connectMongo, disconnectMongo} from "../packages/core/src/connections/mongo.connection"
import {AccessCredentialModel} from "../packages/core/src/models/access-credential.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {WorkspaceAuditCounterModel} from "../packages/core/src/models/workspace-audit-counter.model"
import {WorkspaceAuditEventModel} from "../packages/core/src/models/workspace-audit-event.model"
import {WorkspaceInvitationModel} from "../packages/core/src/models/workspace-invitation.model"
import {WorkspaceMembershipModel} from "../packages/core/src/models/workspace-membership.model"
import {WorkspaceModel} from "../packages/core/src/models/workspace.model"
import {validateCredentialToken} from "../packages/core/src/services/workspaces/credential.service"
import {accessForOldKey, migrateWorkspaceKeyAccess} from "../packages/core/src/services/workspaces/workspace-key-access"
import {createWorkspace, getActiveMembership, type Actor} from "../packages/core/src/services/workspaces/workspace.service"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {membershipRow} from "./support/membership-row"

const MODELS: Model<any>[] = [
  WorkspaceModel,
  WorkspaceMembershipModel,
  WorkspaceInvitationModel,
  AccessCredentialModel,
  WorkspaceAuditCounterModel,
  WorkspaceAuditEventModel,
  UserModel,
]

const ADMIN_EMAIL = "org-admin@example.test"
const savedAdmins = process.env.CLOUD_CORE_ADMIN_EMAILS

let databaseUrl: string
let verified = false

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ulid = () => Array.from(randomBytes(26), byte => CROCKFORD[byte % 32]).join("")
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex")

const user = (mentraUserId: string): Actor => ({
  kind: "user",
  mentraUserId,
  email: `${mentraUserId}@example.test`,
  emailVerified: true,
  isOrganizationAdmin: false,
})

let seq = 0
async function addMember(workspaceId: string, mentraUserId: string, role: string): Promise<string> {
  const membershipId = `wm_seed_${seq++}`
  await WorkspaceMembershipModel.create(
    membershipRow({membershipId, workspaceId, mentraUserId, email: `${mentraUserId}@example.test`, role, status: "active", startedAt: new Date()}),
  )
  return membershipId
}

/** A workspace with an owner, an admin and a developer, and the membership id of each. */
async function workspace(name = "Acme") {
  const workspaceId = (await createWorkspace(user(`mu_owner_${seq}`), {name})).workspaceId
  const owner = (await getActiveMembership(workspaceId, `mu_owner_${seq++}`))!.membershipId
  return {
    workspaceId,
    owner,
    admin: await addMember(workspaceId, `mu_admin_${seq}`, "admin"),
    developer: await addMember(workspaceId, `mu_dev_${seq}`, "developer"),
  }
}

/** A key row as the earlier Core wrote it, with the fields it no longer has; returns its token. */
async function oldKey(fields: Record<string, unknown>) {
  const credentialId = ulid()
  const secret = randomBytes(32).toString("base64url")
  const prefix = (fields.prefix as string | undefined) ?? "msk"
  const now = new Date()
  await AccessCredentialModel.collection.insertOne({
    credentialId,
    prefix,
    credentialKind: prefix === "mak" ? "organization" : "workspace",
    name: "old key",
    env: "local",
    hash: sha256Hex(secret),
    last4: secret.slice(-4),
    scopes: [],
    packageNames: [],
    createdByMembershipId: null,
    createdByMentraUserId: null,
    createdByEmail: null,
    issuedByService: null,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    ...fields,
  })
  return {credentialId, token: `${prefix}_local_${credentialId}.${secret}`}
}

const raw = (credentialId: string) => AccessCredentialModel.collection.findOne({credentialId})

beforeAll(async () => {
  databaseUrl = localTestMongoUrl("workspace-key-access")
  await connectMongo(databaseUrl)
  assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
  verified = true
  for (const model of MODELS) {
    await model.createCollection()
    await model.syncIndexes()
  }
})

afterAll(async () => {
  if (verified && WorkspaceModel.db.readyState === 1) {
    assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
    await WorkspaceModel.db.dropDatabase()
  }
  await disconnectMongo()
})

beforeEach(async () => {
  assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
  await Promise.all(MODELS.map(model => model.deleteMany({})))
  process.env.CLOUD_CORE_ADMIN_EMAILS = ADMIN_EMAIL
})

afterEach(() => {
  if (savedAdmins === undefined) delete process.env.CLOUD_CORE_ADMIN_EMAILS
  else process.env.CLOUD_CORE_ADMIN_EMAILS = savedAdmins
})

describe("accessForOldKey", () => {
  test("write capabilities become Read/Write, read ones Read, anything else nothing", () => {
    const by = (scopes: string[], createdByMembershipId: string | null = "wm_1") => accessForOldKey({scopes, createdByMembershipId})
    expect(by(["fleet.read", "miniapps.assign"])).toEqual(["read", "write"])
    expect(by(["miniapps.assign"])).toEqual(["read", "write"])
    expect(by(["tools.read", "tools.write"])).toEqual(["read", "write"])
    expect(by(["tools.write"])).toEqual(["read", "write"])
    expect(by(["miniapps.publish", "tools.write"])).toEqual(["read", "write"])
    expect(by(["tools.read"])).toEqual(["read"])
    expect(by(["fleet.read"])).toEqual(["read"])
    expect(by(["miniapps.publish", "fleet.read"])).toEqual(["read"])
    expect(by(["miniapps.publish"])).toBeNull()
    expect(by(["workspace.credentials.revoke"])).toBeNull()
    expect(by([])).toBeNull()
    // A key no member created (a service minted it) has nobody to act as.
    expect(by(["tools.read"], null)).toBeNull()
  })
})

describe("migrateWorkspaceKeyAccess", () => {
  test("each old shape becomes Read, Read/Write or revoked, and keeps doing what it did", async () => {
    const ws = await workspace()
    const settingsByAdmin = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.admin, scopes: ["fleet.read", "miniapps.assign"]})
    const settingsReader = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.owner, scopes: ["fleet.read"]})
    const toolsReader = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.developer, scopes: ["tools.read"]})
    const toolsWriter = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.developer, scopes: ["tools.read", "tools.write"]})
    const publisher = await oldKey({
      workspaceId: ws.workspaceId,
      createdByMembershipId: ws.developer,
      scopes: ["miniapps.publish"],
      packageNames: ["com.acme.app"],
    })
    const storeKey = await oldKey({
      workspaceId: ws.workspaceId,
      scopes: ["miniapps.publish"],
      packageNames: ["com.acme.app"],
      issuedByService: "store",
      createdByEmail: "staff@example.test",
    })

    // Before the step, an old key does nothing at all: it is refused, never widened.
    expect(await validateCredentialToken(settingsByAdmin.token)).toBeNull()

    const result = await migrateWorkspaceKeyAccess()

    expect(result.readWrite.sort()).toEqual([settingsByAdmin.credentialId, toolsWriter.credentialId].sort())
    expect(result.read.sort()).toEqual([settingsReader.credentialId, toolsReader.credentialId].sort())
    expect(result.revoked.sort()).toEqual([publisher.credentialId, storeKey.credentialId].sort())
    expect(result.failed).toEqual([])

    // The settings key still reads and changes Fleet settings, as an Admin.
    expect((await validateCredentialToken(settingsByAdmin.token))?.scopes).toEqual(["fleet.read", "miniapps.assign", "tools.read", "tools.write"])
    expect((await validateCredentialToken(settingsReader.token))?.scopes).toEqual(["fleet.read", "tools.read"])
    // A Developer's tools keys keep reading, and writing where they did.
    expect((await validateCredentialToken(toolsReader.token))?.scopes).toEqual(["tools.read"])
    expect((await validateCredentialToken(toolsWriter.token))?.scopes).toEqual(["tools.read", "tools.write"])
    expect(await validateCredentialToken(publisher.token)).toBeNull()
    expect(await validateCredentialToken(storeKey.token)).toBeNull()

    // The fields only old keys carried are gone from the rewritten rows.
    const rewritten = await raw(settingsByAdmin.credentialId)
    expect(rewritten).toMatchObject({scopes: ["read", "write"], revokedAt: null})
    expect(rewritten).not.toHaveProperty("packageNames")
    expect(rewritten).not.toHaveProperty("issuedByService")
    expect(await raw(publisher.credentialId)).toMatchObject({revokedAt: expect.any(Date)})

    // Each change is audited as the system.
    const events = await WorkspaceAuditEventModel.find({workspaceId: ws.workspaceId, action: {$in: ["credential.scopes_changed", "credential.revoked"]}}).lean()
    expect(events.map(event => [event.action, event.target?.credentialId]).sort()).toEqual(
      [
        ["credential.scopes_changed", settingsByAdmin.credentialId],
        ["credential.scopes_changed", settingsReader.credentialId],
        ["credential.scopes_changed", toolsReader.credentialId],
        ["credential.scopes_changed", toolsWriter.credentialId],
        ["credential.revoked", publisher.credentialId],
        ["credential.revoked", storeKey.credentialId],
      ].sort(),
    )
    for (const event of events) expect(event.actor).toMatchObject({kind: "system"})
    expect(events.find(event => event.target?.credentialId === settingsByAdmin.credentialId)).toMatchObject({
      before: {scopes: ["fleet.read", "miniapps.assign"]},
      after: {scopes: ["read", "write"], reason: "read_write_keys"},
    })
  })

  test("a second run changes and records nothing", async () => {
    const ws = await workspace()
    await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.admin, scopes: ["fleet.read", "miniapps.assign"]})
    await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.developer, scopes: ["miniapps.publish"]})
    await migrateWorkspaceKeyAccess()
    const rows = await AccessCredentialModel.collection.find({}).sort({credentialId: 1}).toArray()
    const events = await WorkspaceAuditEventModel.countDocuments({})
    const revision = (await WorkspaceModel.findOne({workspaceId: ws.workspaceId}).lean())!.authorizationRevision

    expect(await migrateWorkspaceKeyAccess()).toEqual({read: [], readWrite: [], revoked: [], failed: []})
    expect(await AccessCredentialModel.collection.find({}).sort({credentialId: 1}).toArray()).toEqual(rows)
    expect(await WorkspaceAuditEventModel.countDocuments({})).toBe(events)
    expect((await WorkspaceModel.findOne({workspaceId: ws.workspaceId}).lean())!.authorizationRevision).toBe(revision)
  })

  test("operator keys, revoked keys and keys already Read or Read/Write are never touched", async () => {
    const ws = await workspace()
    const operator = await oldKey({prefix: "mak", scopes: ["organization.incidents.read"], createdByEmail: ADMIN_EMAIL})
    // A legacy admin key converted to an operator key keeps its msk_ prefix.
    const legacy = await oldKey({credentialKind: "organization", scopes: ["organization.incidents.read"], createdByEmail: ADMIN_EMAIL})
    const revoked = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.developer, scopes: ["tools.write"], revokedAt: new Date()})
    const current = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.developer, scopes: ["read"]})
    const before = await Promise.all([operator, legacy, revoked, current].map(key => raw(key.credentialId)))

    expect(await migrateWorkspaceKeyAccess()).toEqual({read: [], readWrite: [], revoked: [], failed: []})

    expect(await Promise.all([operator, legacy, revoked, current].map(key => raw(key.credentialId)))).toEqual(before)
    expect(await validateCredentialToken(operator.token)).toMatchObject({scopes: ["organization.incidents.read"]})
    expect(await validateCredentialToken(legacy.token)).toMatchObject({scopes: ["organization.incidents.read"]})
    expect(await WorkspaceAuditEventModel.countDocuments({action: {$ne: "workspace.created"}})).toBe(0)
  })

  test("a key whose workspace is deleted or missing is revoked", async () => {
    const ws = await workspace()
    const gone = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.admin, scopes: ["fleet.read", "miniapps.assign"]})
    // Written around the service (which revokes a deleted workspace's keys itself), as an old row could be.
    await WorkspaceModel.updateOne({workspaceId: ws.workspaceId}, {$set: {status: "deleted", deletedAt: new Date()}})
    const missing = await oldKey({workspaceId: "ws_missing", createdByMembershipId: "wm_missing", scopes: ["tools.read"]})

    const result = await migrateWorkspaceKeyAccess()

    expect(result.revoked.sort()).toEqual([gone.credentialId, missing.credentialId].sort())
    for (const key of [gone, missing]) expect(await raw(key.credentialId)).toMatchObject({revokedAt: expect.any(Date)})
  })

  test("a key a Developer made with tools.write keeps tool writes but never gains Fleet; demoted, it narrows", async () => {
    const ws = await workspace()
    const key = await oldKey({workspaceId: ws.workspaceId, createdByMembershipId: ws.developer, scopes: ["tools.read", "tools.write"]})
    await migrateWorkspaceKeyAccess()
    expect((await validateCredentialToken(key.token))?.scopes).toEqual(["tools.read", "tools.write"])
    await WorkspaceMembershipModel.updateOne({membershipId: ws.developer}, {$set: {role: "admin"}})
    // Promoted, the creator's Read/Write key follows the role.
    expect((await validateCredentialToken(key.token))?.scopes).toEqual(["fleet.read", "miniapps.assign", "tools.read", "tools.write"])
  })
})
