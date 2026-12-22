/**
 * @fileoverview Workspace lifecycle, membership and role-transition integration tests.
 *
 * These run the real services, models and transactions against a local replica
 * set; nothing is mocked.
 * The interesting cases are the concurrent ones: two owners demoting each other
 * (or leaving) at the same time must leave exactly one owner.
 *
 * Safety: the test connects through `localTestMongoUrl` (loopback only, random
 * database name, ignores `MONGO_URL`) and asserts the live connection is on
 * that database before any destructive call. The database is dropped in
 * `afterAll`, only if the check passed.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/workspace-service.integration.test.ts`
 */

import {createHash} from "node:crypto"

import {afterAll, beforeAll, beforeEach, describe, expect, spyOn, test} from "bun:test"
import type {Model} from "mongoose"

import {connectMongo, disconnectMongo, withTransaction} from "../packages/core/src/connections/mongo.connection"
import {AccessCredentialModel} from "../packages/core/src/models/access-credential.model"
import {LegacyBrowserIdentityModel} from "../packages/core/src/models/legacy-browser-identity.model"
import {CompanyConnectionModel} from "../packages/core/src/models/company-connection.model"
import {LicenseModel} from "../packages/core/src/models/license.model"
import {SigninIdentityModel} from "../packages/core/src/models/signin-identity.model"
import {UserModel} from "../packages/core/src/models/user.model"
import {WorkspaceAuditCounterModel} from "../packages/core/src/models/workspace-audit-counter.model"
import {WorkspaceAuditEventModel} from "../packages/core/src/models/workspace-audit-event.model"
import {WorkspaceInvitationModel} from "../packages/core/src/models/workspace-invitation.model"
import {WorkspaceMembershipModel} from "../packages/core/src/models/workspace-membership.model"
import {WorkspaceModel} from "../packages/core/src/models/workspace.model"
import {runWithRequestId} from "../packages/core/src/services/request-context"
import {
  clampPageSize,
  listChanges,
  listWorkspaceAudit,
  recordWorkspaceEvent,
  redactSecrets,
} from "../packages/core/src/services/workspaces/audit.service"
import {ensureWorkspace} from "../packages/core/src/services/workspaces/automatic-workspace.service"
import {holdsNothing, replaceableWorkspaces} from "../packages/core/src/services/workspaces/workspace-holdings"
import {validateCredentialToken} from "../packages/core/src/services/workspaces/credential.service"
import {
  clearDeletionHold,
  listDeletionHolds,
  setDeletionHold,
} from "../packages/core/src/services/workspaces/deletion-hold.service"
import {workspaceCreationPolicy} from "../packages/core/src/services/workspaces/organization"
import {
  changeRole,
  countActiveOwners,
  createWorkspace,
  createWorkspaceForOwner,
  deleteWorkspace,
  getActiveMembership,
  getWorkspace,
  leaveWorkspace,
  listAllWorkspaces,
  listMembers,
  listWorkspacesForUser,
  recoverOwnership,
  removeMember,
  renameWorkspace,
  WorkspaceError,
  type Actor,
} from "../packages/core/src/services/workspaces/workspace.service"
import {assertConnectedTo, localTestMongoUrl} from "./support/local-mongo"
import {nextHoldAsOf} from "./support/hold-as-of"
import {membershipRow} from "./support/membership-row"

const MODELS: Model<any>[] = [
  UserModel,
  WorkspaceModel,
  WorkspaceMembershipModel,
  WorkspaceInvitationModel,
  AccessCredentialModel,
  WorkspaceAuditCounterModel,
  WorkspaceAuditEventModel,
  SigninIdentityModel,
  LicenseModel,
  CompanyConnectionModel,
]

let databaseUrl: string
// Set only once the live connection is confirmed to be our random database;
// every destructive call is gated on it.
let verified = false

type UserActor = Actor & {kind: "user"}

function user(id: string, overrides: Partial<UserActor> = {}): UserActor {
  return {
    kind: "user",
    mentraUserId: id,
    email: `${id}@example.test`,
    emailVerified: true,
    isOrganizationAdmin: false,
    ...overrides,
  }
}

const orgAdmin = user("mu_org_admin", {isOrganizationAdmin: true})
const system: Actor = {kind: "system"}
const service: Actor = {kind: "service", service: "store", email: null}

let counter = 0
const nextId = () => `${Date.now().toString(36)}${(counter++).toString(36)}`

/** A Microsoft directory connected to the workspace (stands in for the connect page). */
const connectDirectory = (workspaceId: string) =>
  CompanyConnectionModel.create({
    tid: "4a1c2b3d-0000-4000-8000-00000000a001",
    workspaceId,
    status: "connected",
    connectedByMentraUserId: "mu_me",
    connectedAt: new Date(),
  })

/** Add an active membership directly (stands in for the invitation flow). */
async function addMember(
  workspaceId: string,
  mentraUserId: string,
  role: string,
  fields: Record<string, unknown> = {},
) {
  const membershipId = `wm_${nextId()}`
  await WorkspaceMembershipModel.create(
    membershipRow({
      membershipId,
      workspaceId,
      mentraUserId,
      email: `${mentraUserId}@example.test`,
      role,
      status: "active",
      startedAt: new Date(),
      ...fields,
    }),
  )
  return membershipId
}

async function membershipIdOf(workspaceId: string, mentraUserId: string): Promise<string> {
  const row = await getActiveMembership(workspaceId, mentraUserId)
  if (!row) throw new Error(`no active membership for ${mentraUserId}`)
  return row.membershipId
}

async function revisionOf(workspaceId: string): Promise<number> {
  const row = await getWorkspace(workspaceId)
  if (!row) throw new Error(`no workspace ${workspaceId}`)
  return row.authorizationRevision
}

async function seedCredential(
  workspaceId: string | null,
  createdByMembershipId: string | null,
  fields: Record<string, unknown> = {},
) {
  const credentialId = `01CRED${nextId()}`.toUpperCase()
  await AccessCredentialModel.create({
    credentialId,
    prefix: "msk",
    credentialKind: "workspace",
    workspaceId,
    name: "key",
    env: "local",
    hash: "a".repeat(64),
    last4: "abcd",
    createdByMembershipId,
    ...fields,
  })
  return credentialId
}

async function revokedAtOf(credentialId: string): Promise<Date | null> {
  const row = await AccessCredentialModel.findOne({credentialId}).lean()
  if (!row) throw new Error(`no credential ${credentialId}`)
  return row.revokedAt ?? null
}

async function thrown(fn: () => Promise<unknown>): Promise<any> {
  try {
    await fn()
  } catch (err) {
    return err
  }
  throw new Error("expected the call to throw")
}

async function expectError(fn: () => Promise<unknown>, code: string, status: number) {
  const err = await thrown(fn)
  expect(err).toBeInstanceOf(WorkspaceError)
  expect({code: err.code, status: err.status}).toEqual({code, status})
}

/** Run `fn` with `CLOUD_CORE_WORKSPACE_CREATION` set (or unset for `undefined`), then restore it. */
async function withCreationPolicy<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.CLOUD_CORE_WORKSPACE_CREATION
  try {
    if (value === undefined) delete process.env.CLOUD_CORE_WORKSPACE_CREATION
    else process.env.CLOUD_CORE_WORKSPACE_CREATION = value
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.CLOUD_CORE_WORKSPACE_CREATION
    else process.env.CLOUD_CORE_WORKSPACE_CREATION = saved
  }
}

/** A workspace owned by `owner` (the creator). */
async function newWorkspace(owner: UserActor = user("mu_owner"), name = "Acme") {
  const summary = await createWorkspace(owner, {name})
  return summary.workspaceId
}

beforeAll(async () => {
  databaseUrl = localTestMongoUrl("workspace-service")
  await connectMongo(databaseUrl)
  // `connectMongo` ignores a second connect, so a connection leaked by another
  // test file would silently win. Fail before touching any data in that case.
  assertConnectedTo(databaseUrl, WorkspaceModel.db.name)
  verified = true
  // Startup migrations are not run here. Transactions cannot create a collection
  // (and the unique indexes are the point), so build both up front.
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
})

describe("createWorkspace", () => {
  test("creator becomes owner and sees owner capabilities", async () => {
    const creator = user("mu_creator")
    const summary = await createWorkspace(creator, {name: "  Acme Labs  "})

    expect(summary).toEqual({
      workspaceId: expect.stringMatching(/^ws_[0-9A-HJKMNP-TV-Z]{26}$/),
      name: "Acme Labs",
      status: "active",
      authorizationRevision: 0,
    })
    expect(await WorkspaceModel.findOne({workspaceId: summary.workspaceId}).lean()).toMatchObject({
      createdByMentraUserId: "mu_creator",
      deletedAt: null,
    })

    const membership = await getActiveMembership(summary.workspaceId, "mu_creator")
    expect(membership).toMatchObject({
      role: "owner",
      status: "active",
      email: "mu_creator@example.test",
    })
    expect(membership!.membershipId).toMatch(/^wm_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(membership!.roleHistory as unknown).toEqual([
      {role: "owner", from: membership!.startedAt, authorizationRevision: 0},
    ])
    expect(membership).not.toHaveProperty("name")

    const listed = await listWorkspacesForUser("mu_creator")
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      workspaceId: summary.workspaceId,
      name: "Acme Labs",
      membership: {membershipId: membership!.membershipId, role: "owner"},
    })
    expect(listed[0]!.capabilities).toContain("workspace.delete")
    expect(listed[0]!.capabilities).toContain("workspace.roles.managePrivileged")
    expect(listed[0]!.capabilities).toContain("miniapps.publish")

    const audit = await listWorkspaceAudit(summary.workspaceId, {limit: 10})
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: "workspace.created",
      actor: {kind: "user", mentraUserId: "mu_creator", email: "mu_creator@example.test"},
      target: {workspaceId: summary.workspaceId, membershipId: membership!.membershipId},
      after: {name: "Acme Labs", role: "owner"},
      requestId: null,
    })
  })

  test("names are trimmed and must be 1-80 characters (400 invalid_request)", async () => {
    for (const bad of ["", "   ", "x".repeat(81), 42 as unknown as string, undefined as unknown as string]) {
      await expectError(() => createWorkspace(user("mu_a"), {name: bad}), "invalid_request", 400)
    }
    expect((await createWorkspace(user("mu_a"), {name: "x".repeat(80)})).name).toHaveLength(80)
    expect(await WorkspaceModel.countDocuments({})).toBe(1)
  })

  test("an actor without a user id cannot create a workspace (403 forbidden)", async () => {
    const actors = [
      user(""),
      user("   "),
      {...user("mu_x"), mentraUserId: undefined as unknown as string},
      {kind: "system"} as unknown as UserActor,
      service as unknown as UserActor,
    ]
    for (const actor of actors) await expectError(() => createWorkspace(actor, {name: "Nobody"}), "forbidden", 403)
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
    expect(await WorkspaceMembershipModel.countDocuments({})).toBe(0)
  })

  test("an unverified email cannot create a workspace (403 email_unverified), not even an admin's", async () => {
    await expectError(
      () => createWorkspace(user("mu_unverified", {emailVerified: false}), {name: "Nope"}),
      "email_unverified",
      403,
    )
    await expectError(
      () => createWorkspace({...orgAdmin, emailVerified: undefined as unknown as boolean}, {name: "Nope"}),
      "email_unverified",
      403,
    )
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
    expect(await WorkspaceMembershipModel.countDocuments({})).toBe(0)
    expect(await WorkspaceAuditEventModel.countDocuments({})).toBe(0)
  })

  test("CLOUD_CORE_WORKSPACE_CREATION=organization-admins limits creation to organization admins", async () => {
    await withCreationPolicy("organization-admins", async () => {
      expect(workspaceCreationPolicy()).toBe("organization-admins")
      await expectError(() => createWorkspace(user("mu_plain"), {name: "Nope"}), "forbidden", 403)
      expect(await WorkspaceModel.countDocuments({})).toBe(0)
      expect(await WorkspaceMembershipModel.countDocuments({})).toBe(0)
      expect(await WorkspaceAuditEventModel.countDocuments({})).toBe(0)
      expect((await createWorkspace(orgAdmin, {name: "Allowed"})).name).toBe("Allowed")
    })
    // The value is read at call time, trimmed and case-insensitive.
    await withCreationPolicy("  Organization-Admins ", async () => {
      expect(workspaceCreationPolicy()).toBe("organization-admins")
      await expectError(() => createWorkspace(user("mu_plain"), {name: "Still no"}), "forbidden", 403)
    })
    await withCreationPolicy("open", async () => {
      expect(workspaceCreationPolicy()).toBe("open")
      expect((await createWorkspace(user("mu_plain_open"), {name: "Open"})).name).toBe("Open")
    })
    await withCreationPolicy(undefined, async () => {
      expect(workspaceCreationPolicy()).toBe("open")
      expect((await createWorkspace(user("mu_plain_default"), {name: "Default"})).name).toBe("Default")
    })
    const names = (await WorkspaceModel.find({}).sort({_id: 1}).lean()).map(row => row.name)
    expect(names).toEqual(["Allowed", "Open", "Default"])
  })

  test("an unrecognized CLOUD_CORE_WORKSPACE_CREATION throws instead of opening creation up", async () => {
    for (const typo of ["organization-admin", "admins", "closed", "true"]) {
      await withCreationPolicy(typo, async () => {
        expect(() => workspaceCreationPolicy()).toThrow("CLOUD_CORE_WORKSPACE_CREATION")
        for (const actor of [user("mu_plain"), orgAdmin]) {
          const err = await thrown(() => createWorkspace(actor, {name: "Typo"}))
          // A configuration fault, not a client error.
          expect(err).not.toBeInstanceOf(WorkspaceError)
          expect(err.message).toContain("CLOUD_CORE_WORKSPACE_CREATION")
        }
      })
    }
    expect(await WorkspaceModel.countDocuments({})).toBe(0)
    expect(await WorkspaceMembershipModel.countDocuments({})).toBe(0)
  })
})

describe("deleted accounts", () => {
  /** What account deletion does first: the users row becomes a tombstone. */
  async function deleteAccount(mentraUserId: string) {
    await UserModel.updateOne(
      {mentraUserId},
      {$set: {supportTelemetryDeletedAt: new Date()}, $setOnInsert: {tenantId: "mentra", tenantUserId: `sb-${mentraUserId}`}},
      {upsert: true},
    )
  }

  test("a deleted account cannot create a workspace (account_deleted), and nothing is written", async () => {
    await deleteAccount("mu_gone")
    await expectError(() => createWorkspace(user("mu_gone"), {name: "Ghost"}), "account_deleted", 403)
    expect(await WorkspaceModel.countDocuments({name: "Ghost"})).toBe(0)
    expect(await WorkspaceMembershipModel.countDocuments({mentraUserId: "mu_gone"})).toBe(0)
  })

  test("a deleted account's owner membership can always be removed or demoted, with one live owner left", async () => {
    const ws = await newWorkspace()
    const demoted = await addMember(ws, "mu_gone_a", "owner")
    const removed = await addMember(ws, "mu_gone_b", "owner")
    await deleteAccount("mu_gone_a")
    await deleteAccount("mu_gone_b")
    expect(await countActiveOwners(ws)).toBe(1)

    // Demoting one is not demoting the last live owner.
    await changeRole(user("mu_owner"), ws, demoted, "admin", 0)
    expect((await getActiveMembership(ws, "mu_gone_a"))!.role).toBe("admin")
    // Removing one is not removing the last live owner either.
    await removeMember(user("mu_owner"), ws, removed, 1)
    expect(await getActiveMembership(ws, "mu_gone_b")).toBeNull()
    expect((await getActiveMembership(ws, "mu_owner"))!.role).toBe("owner")
    expect(await countActiveOwners(ws)).toBe(1)
  })

  test("the last-owner guard never counts a deleted account's owner membership", async () => {
    const ws = await newWorkspace()
    // An owner membership of a deleted account, as a failed deletion could leave behind.
    await addMember(ws, "mu_gone", "owner")
    await deleteAccount("mu_gone")
    expect(await countActiveOwners(ws)).toBe(1)

    const ownerId = (await getActiveMembership(ws, "mu_owner"))!.membershipId
    await expectError(() => leaveWorkspace(user("mu_owner"), ws), "last_owner", 409)
    await expectError(() => changeRole(user("mu_owner"), ws, ownerId, "admin", 0), "last_owner", 409)
    await expectError(() => removeMember(orgAdmin, ws, ownerId, 0), "last_owner", 409)
    expect((await getActiveMembership(ws, "mu_owner"))!.role).toBe("owner")

    // A live second owner still counts.
    await addMember(ws, "mu_owner2", "owner")
    expect(await countActiveOwners(ws)).toBe(2)
    await leaveWorkspace(user("mu_owner"), ws)
    expect(await countActiveOwners(ws)).toBe(1)
  })
})

describe("the automatic workspace", () => {
  /** A Core user row for `actor`, as every sign-in makes, with the name its sign-ins carried (none for null). */
  async function account(actor: UserActor, name: string | null = null) {
    const tenantUserId = `sb-${actor.mentraUserId}`
    await UserModel.create({mentraUserId: actor.mentraUserId, tenantId: "mentra", tenantUserId})
    await SigninIdentityModel.create({
      mentraUserId: actor.mentraUserId,
      tenantId: "mentra",
      sourceId: "mentra",
      subject: tenantUserId,
      email: actor.email,
      emailVerified: actor.emailVerified,
      name,
      signedInAt: new Date(),
    })
    return actor
  }

  async function counts() {
    return {
      workspaces: await WorkspaceModel.countDocuments({}),
      // The one-workspace guard shares the collection and has no workspaceId.
      memberships: await WorkspaceMembershipModel.countDocuments({workspaceId: {$exists: true}}),
      events: await WorkspaceAuditEventModel.countDocuments({}),
    }
  }

  describe("ensureWorkspace", () => {
    test("a person in no workspace gets an automatic one, named for them, as its Owner", async () => {
      const dana = await account(user("mu_dana"), "Dana Reyes")

      const ensured = await ensureWorkspace(dana)

      expect(ensured).toEqual({
        created: true,
        workspace: {
          workspaceId: expect.stringMatching(/^ws_[0-9A-HJKMNP-TV-Z]{26}$/),
          name: "Dana Reyes's Workspace",
          status: "active",
          authorizationRevision: 0,
        },
        membership: {membershipId: expect.stringMatching(/^wm_/), role: "owner"},
      })
      const {workspaceId} = ensured.workspace
      expect(await WorkspaceModel.findOne({workspaceId}).lean()).toMatchObject({
        automatic: true,
        createdByMentraUserId: "mu_dana",
      })
      expect(await getActiveMembership(workspaceId, "mu_dana")).toMatchObject({
        membershipId: ensured.membership.membershipId,
        role: "owner",
        email: "mu_dana@example.test",
      })
      const audit = await listWorkspaceAudit(workspaceId, {limit: 10})
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({
        action: "workspace.created",
        actor: {kind: "user", mentraUserId: "mu_dana"},
        target: {workspaceId, membershipId: ensured.membership.membershipId},
        after: {name: "Dana Reyes's Workspace", role: "owner", automatic: true},
      })
      // The write that serializes concurrent ensures.
      expect((await UserModel.findOne({mentraUserId: "mu_dana"}).lean())!.portalWorkspaceAt).toBeInstanceOf(Date)
    })

    test("without a sign-in name the name comes from the email, and without either it is My Workspace", async () => {
      const john = await account(user("mu_john", {email: "john.smith+test@example.com"}))
      expect((await ensureWorkspace(john)).workspace.name).toBe("John Smith's Workspace")
      const nobody = await account(user("mu_nameless", {email: null}))
      expect((await ensureWorkspace(nobody)).workspace.name).toBe("My Workspace")
    })

    test("asking again, as a retry after a lost answer does, gives the same workspace and makes nothing", async () => {
      const dana = await account(user("mu_dana"), "Dana Reyes")
      const first = await ensureWorkspace(dana)
      const before = await counts()

      const again = await ensureWorkspace(dana)

      expect(again).toEqual({...first, created: false})
      expect(await counts()).toEqual(before)
      expect(before).toEqual({workspaces: 1, memberships: 1, events: 1})
    })

    test("a person in a workspace, automatic or not, gets their oldest workspace, and nothing is made", async () => {
      const owner = await account(user("mu_owner"))
      const made = await createWorkspace(owner, {name: "Acme"})
      const member = await account(user("mu_member"))
      const theirs = await newWorkspace(user("mu_other"), "Theirs")
      // Their membership in the newer workspace is the older one, but the oldest workspace is the one created first.
      await addMember(made.workspaceId, "mu_member", "developer", {startedAt: new Date()})
      await addMember(theirs, "mu_member", "member", {startedAt: new Date(Date.now() - 60_000)})
      const before = await counts()

      expect(await ensureWorkspace(owner)).toMatchObject({
        created: false,
        workspace: {workspaceId: made.workspaceId, name: "Acme"},
        membership: {role: "owner"},
      })
      const answered = await ensureWorkspace(member)
      expect(answered).toMatchObject({
        created: false,
        workspace: {workspaceId: made.workspaceId},
        membership: {role: "developer"},
      })
      // The list gives the same first workspace.
      expect((await listWorkspacesForUser("mu_member"))[0]!.workspaceId).toBe(answered.workspace.workspaceId)
      expect(await counts()).toEqual(before)
      expect(await WorkspaceModel.countDocuments({automatic: true})).toBe(0)
    })

    test("the users-row write alone makes a second ensure wait for the first, with the feed counter stubbed out", async () => {
      const dana = await account(user("mu_dana"), "Dana Reyes")
      // Every workspace event writes the one feed counter, which would conflict two ensures by itself. Stubbed,
      // it conflicts with nothing, so only the users-row write is left to serialize them.
      const counter = spyOn(WorkspaceAuditCounterModel, "findOneAndUpdate").mockImplementation(
        (() => ({lean: async () => ({seq: Math.floor(Date.now() + Math.random() * 1e6)})})) as never,
      )
      const realUpdate = UserModel.updateOne.bind(UserModel)
      let firstHasWritten!: () => void
      const written = new Promise<void>(resolve => (firstHasWritten = resolve))
      let releaseFirst!: () => void
      const released = new Promise<void>(resolve => (releaseFirst = resolve))
      // Hold the first ensure inside its transaction right after its users-row write.
      const gate = spyOn(UserModel, "updateOne").mockImplementationOnce(((...args: Parameters<typeof realUpdate>) =>
        (async () => {
          const result = await (realUpdate as any)(...args)
          firstHasWritten()
          await released
          return result
        })()) as never)
      try {
        const first = ensureWorkspace(dana)
        await written
        let secondDone = false
        const second = ensureWorkspace(dana).then(answer => {
          secondDone = true
          return answer
        })
        // Without the users-row write the second would create its own workspace and commit within a few ms.
        await new Promise(resolve => setTimeout(resolve, 400))
        expect(secondDone).toBe(false)
        expect(await WorkspaceModel.countDocuments({})).toBe(0)

        releaseFirst()
        const [a, b] = await Promise.all([first, second])
        expect([a.created, b.created]).toEqual([true, false])
        expect(b.workspace.workspaceId).toBe(a.workspace.workspaceId)
        expect(await WorkspaceModel.countDocuments({})).toBe(1)
        expect(await WorkspaceMembershipModel.countDocuments({mentraUserId: "mu_dana", status: "active"})).toBe(1)
      } finally {
        releaseFirst()
        gate.mockRestore()
        counter.mockRestore()
      }
    })

    test("two ensures at once leave exactly one workspace and one membership, and both answers name it", async () => {
      for (let round = 0; round < 5; round++) {
        const actor = await account(user(`mu_racer${round}`), `Racer ${round}`)

        const answers = await Promise.all([ensureWorkspace(actor), ensureWorkspace(actor)])

        const ids = new Set(answers.map(answer => answer.workspace.workspaceId))
        expect(ids.size).toBe(1)
        expect(answers.map(answer => answer.created).sort()).toEqual([false, true])
        expect(new Set(answers.map(answer => answer.membership.membershipId)).size).toBe(1)
        expect(await WorkspaceModel.countDocuments({createdByMentraUserId: actor.mentraUserId})).toBe(1)
        expect(
          await WorkspaceMembershipModel.countDocuments({mentraUserId: actor.mentraUserId, status: "active"}),
        ).toBe(1)
      }
    })

    test("an unverified email gets none (email_unverified), but still gets a workspace it is already in", async () => {
      const unverified = await account(user("mu_unverified", {emailVerified: false}))
      await expectError(() => ensureWorkspace(unverified), "email_unverified", 403)
      expect(await counts()).toEqual({workspaces: 0, memberships: 0, events: 0})

      const ws = await newWorkspace()
      await addMember(ws, "mu_unverified", "member")
      expect((await ensureWorkspace(unverified)).workspace.workspaceId).toBe(ws)
    })

    test("under organization-admins a non-admin gets none (forbidden), an Organization Admin theirs", async () => {
      const plain = await account(user("mu_plain"))
      const admin = await account(orgAdmin, "Ada Admin")
      await withCreationPolicy("organization-admins", async () => {
        await expectError(() => ensureWorkspace(plain), "forbidden", 403)
        expect(await counts()).toEqual({workspaces: 0, memberships: 0, events: 0})
        expect(await ensureWorkspace(admin)).toMatchObject({
          created: true,
          workspace: {name: "Ada Admin's Workspace"},
          membership: {role: "owner"},
        })
      })
    })

    test("a deleted account, one Core has no row for, and a non-person are refused, writing nothing", async () => {
      const gone = await account(user("mu_gone"))
      await UserModel.updateOne({mentraUserId: "mu_gone"}, {$set: {supportTelemetryDeletedAt: new Date()}})
      await expectError(() => ensureWorkspace(gone), "account_deleted", 403)
      await expectError(() => ensureWorkspace(user("mu_unknown")), "user_not_found", 404)
      for (const actor of [user(""), {kind: "system"} as unknown as UserActor, service as unknown as UserActor]) {
        await expectError(() => ensureWorkspace(actor), "forbidden", 403)
      }
      expect(await counts()).toEqual({workspaces: 0, memberships: 0, events: 0})
    })
  })

  describe("holding nothing", () => {
    async function automaticOf(actor: UserActor): Promise<string> {
      const ensured = await ensureWorkspace(await account(actor))
      return ensured.workspace.workspaceId
    }

    async function license(workspaceId: string, fields: Record<string, unknown> = {}) {
      await LicenseModel.create({
        _id: `01LICENSE${nextId()}`.toUpperCase(),
        owner: {type: "workspace", workspaceId},
        product: "mentra.call.unlimited",
        quantity: 1,
        validFrom: new Date(Date.now() - 60_000),
        paidThrough: new Date(Date.now() + 86_400_000),
        revision: 1,
        ...fields,
      })
    }

    async function invite(workspaceId: string, fields: Record<string, unknown> = {}) {
      await WorkspaceInvitationModel.create({
        invitationId: `wi_${nextId()}`,
        workspaceId,
        email: `invitee-${nextId()}@example.test`,
        role: "member",
        status: "pending",
        tokenHash: createHash("sha256").update(nextId()).digest("hex"),
        invitedByAuthority: "system",
        invitedByMembershipId: null,
        expiresAt: new Date(Date.now() + 86_400_000),
        ...fields,
      })
    }

    async function replaceable(actor: UserActor, workspaceId: string) {
      const listed = (await listWorkspacesForUser(actor.mentraUserId)).find(item => item.workspaceId === workspaceId)
      const single = await withTransaction(session => holdsNothing(session, workspaceId, actor.mentraUserId))
      const batched = (await replaceableWorkspaces(actor.mentraUserId, [workspaceId])).has(workspaceId)
      // The three ways of asking always agree.
      expect({single, batched}).toEqual({single: listed?.replaceable ?? false, batched: listed?.replaceable ?? false})
      return listed?.replaceable ?? false
    }

    test("an automatic workspace with only its Owner in it holds nothing, and is replaceable", async () => {
      const me = user("mu_me")
      const ws = await automaticOf(me)
      expect(await replaceable(me, ws)).toBe(true)
      // An expired invitation, a revoked key and an ended license hold nothing either.
      await invite(ws, {expiresAt: new Date(Date.now() - 1000)})
      await seedCredential(ws, null, {revokedAt: new Date()})
      await license(ws, {endedAt: new Date(), endedReason: "workspace_deleted"})
      expect(await replaceable(me, ws)).toBe(true)
    })

    test("a second member, a pending invitation, a key, a license or a deletion hold each hold it", async () => {
      const cases: Array<[string, (ws: string) => Promise<unknown>]> = [
        ["a second member", ws => addMember(ws, "mu_second", "member")],
        ["a member imported from the Store, waiting for sign-in", ws =>
          WorkspaceMembershipModel.create(
            membershipRow({
              membershipId: `wm_${nextId()}`,
              workspaceId: ws,
              mentraUserId: null,
              pendingWorkosUserId: `user_${nextId()}`,
              email: "imported@example.test",
              role: "member",
              status: "active",
              startedAt: new Date(),
            }),
          )],
        ["a pending invitation", ws => invite(ws)],
        ["an unrevoked key", ws => seedCredential(ws, null)],
        ["a license that has not ended", ws => license(ws)],
        ["a deletion hold", ws =>
          setDeletionHold("store", ws, {reason: "owns_miniapps", count: 1, asOf: nextHoldAsOf()})],
        ["a connected Microsoft directory", ws => connectDirectory(ws)],
      ]
      for (const [what, hold] of cases) {
        await Promise.all(MODELS.map(model => model.deleteMany({})))
        const me = user("mu_me")
        const ws = await automaticOf(me)
        expect({what, replaceable: await replaceable(me, ws)}).toEqual({what, replaceable: true})
        await hold(ws)
        expect({what, replaceable: await replaceable(me, ws)}).toEqual({what, replaceable: false})
      }
    })

    test("one made with createWorkspace, someone else's, and one with two Owners are never replaceable", async () => {
      const me = await account(user("mu_me"))
      const made = await createWorkspace(me, {name: "Made"})
      expect(await replaceable(me, made.workspaceId)).toBe(false)
      expect((await listWorkspacesForUser("mu_me"))[0]).toMatchObject({
        workspaceId: made.workspaceId,
        replaceable: false,
      })

      const theirs = await automaticOf(user("mu_them"))
      expect(await replaceable(me, theirs)).toBe(false)
      expect((await replaceableWorkspaces("mu_me", [theirs, "ws_missing", ""])).size).toBe(0)

      // Recovered by someone else, the person's automatic workspace has another member: it holds something.
      const rescuer = await account(user("mu_rescuer"))
      const mine = await automaticOf(user("mu_mine"))
      await recoverOwnership(system, mine, "mu_rescuer")
      expect(await replaceable(user("mu_mine"), mine)).toBe(false)
      expect(await replaceable(rescuer, mine)).toBe(false)
    })

    test("a deleted workspace holds nothing for nobody: it is not replaceable", async () => {
      const me = user("mu_me")
      const ws = await automaticOf(me)
      await deleteWorkspace(me, ws, {confirmName: (await getWorkspace(ws))!.name})
      expect(await replaceableWorkspaces("mu_me", [ws])).toEqual(new Set())
      expect(await withTransaction(session => holdsNothing(session, ws, "mu_me"))).toBe(false)
    })

    test("listing reads each check once for all workspaces, and nothing for ones that are not automatic", async () => {
      const me = await account(user("mu_me"))
      const reads = [
        spyOn(WorkspaceMembershipModel, "aggregate"),
        spyOn(WorkspaceInvitationModel, "distinct"),
        spyOn(AccessCredentialModel, "distinct"),
        spyOn(LicenseModel, "distinct"),
      ]
      try {
        // Several workspaces are only ever legacy data now (one workspace per person), so they are made for
        // others and handed to the person directly.
        await createWorkspace(me, {name: "One"})
        const two = await createWorkspace(await account(user("mu_two")), {name: "Two"})
        await WorkspaceMembershipModel.updateMany({workspaceId: two.workspaceId}, {$set: {mentraUserId: "mu_me"}})
        for (const read of reads) read.mockClear()
        const plain = await listWorkspacesForUser("mu_me")
        expect(plain.map(item => item.replaceable)).toEqual([false, false])
        expect(reads.map(read => read.mock.calls.length)).toEqual([0, 0, 0, 0])

        // Two automatic workspaces of the person's (as a recovery can leave): one read per check for both.
        const first = (await ensureWorkspace(await account(user("mu_a")))).workspace.workspaceId
        const second = (await ensureWorkspace(await account(user("mu_b")))).workspace.workspaceId
        await WorkspaceMembershipModel.updateMany(
          {workspaceId: {$in: [first, second]}},
          {$set: {mentraUserId: "mu_me"}},
        )
        for (const read of reads) read.mockClear()
        const listed = await listWorkspacesForUser("mu_me")
        expect(listed.map(item => item.replaceable)).toEqual([false, false, true, true])
        expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1, 1, 1])
      } finally {
        for (const read of reads) read.mockRestore()
      }
    })
  })

  describe("listing without replaceable", () => {
    test("{replaceable: false} asks no holding question and leaves replaceable off the items", async () => {
      const me = user("mu_me")
      await ensureWorkspace(await account(me))
      const reads = [
        spyOn(WorkspaceMembershipModel, "aggregate"),
        spyOn(WorkspaceInvitationModel, "distinct"),
        spyOn(AccessCredentialModel, "distinct"),
        spyOn(LicenseModel, "distinct"),
      ]
      try {
        const plain = await listWorkspacesForUser("mu_me", {replaceable: false})
        expect(plain).toHaveLength(1)
        expect(Object.keys(plain[0]!)).not.toContain("replaceable")
        expect(reads.map(read => read.mock.calls.length)).toEqual([0, 0, 0, 0])

        const full = await listWorkspacesForUser("mu_me")
        expect(full[0]!.replaceable).toBe(true)
        expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1, 1, 1])
      } finally {
        for (const read of reads) read.mockRestore()
      }
    })
  })

  describe("leaving one's own automatic workspace", () => {
    test("its only Owner leaves an automatic workspace that holds nothing, which deletes it", async () => {
      const me = user("mu_me")
      const automaticId = (await ensureWorkspace(await account(me))).workspace.workspaceId

      await leaveWorkspace(me, automaticId)

      expect(await listWorkspacesForUser("mu_me")).toEqual([])
      expect(await WorkspaceModel.findOne({workspaceId: automaticId}).lean()).toMatchObject({status: "deleted"})
      const deleted = (await listWorkspaceAudit(automaticId, {limit: 10})).find(e => e.action === "workspace.deleted")
      expect(deleted).toMatchObject({actor: {kind: "user", mentraUserId: "mu_me"}, after: {status: "deleted", reason: "left"}})
    })

    test("an automatic workspace that holds something, or one made directly, keeps its last Owner", async () => {
      const me = user("mu_me")
      const automaticId = (await ensureWorkspace(await account(me))).workspace.workspaceId
      await addMember(automaticId, "mu_other", "member")
      await expectError(() => leaveWorkspace(me, automaticId), "last_owner", 409)

      const made = await newWorkspace(user("mu_owner"), "Made")
      await expectError(() => leaveWorkspace(user("mu_owner"), made), "last_owner", 409)
    })
  })

  describe("giving way to recovered ownership", () => {
    async function automaticOf(actor: UserActor): Promise<string> {
      return (await ensureWorkspace(await account(actor))).workspace.workspaceId
    }

    test("recovering ownership of another workspace deletes the person's empty automatic one, in one transaction", async () => {
      const me = user("mu_me")
      const automaticId = await automaticOf(me)
      const target = await newWorkspace(user("mu_owner"), "Target")

      await recoverOwnership(orgAdmin, target, "mu_me")

      expect((await listWorkspacesForUser("mu_me")).map(item => item.workspaceId)).toEqual([target])
      expect(await WorkspaceModel.findOne({workspaceId: automaticId}).lean()).toMatchObject({status: "deleted"})
      const deleted = (await listWorkspaceAudit(automaticId, {limit: 10})).find(e => e.action === "workspace.deleted")
      expect(deleted).toMatchObject({
        actor: {kind: "user", mentraUserId: "mu_org_admin"},
        before: {name: "Mu Me's Workspace", status: "active"},
        after: {status: "deleted", reason: "joined_another_workspace"},
      })
      const feed = (await listChanges({})).events
      expect(feed.map(e => [e.workspaceId, e.action]).filter(([, action]) => action !== "workspace.created")).toEqual([
        [automaticId, "workspace.deleted"],
        [target, "membership.ownership_recovered"],
      ])
    })

    test("a failure after the yield leaves the automatic workspace and gives the person nothing", async () => {
      const me = user("mu_me")
      const automaticId = await automaticOf(me)
      const target = await newWorkspace(user("mu_owner"), "Target")
      const create = spyOn(WorkspaceMembershipModel, "create").mockRejectedValueOnce(new Error("forced failure"))
      try {
        expect((await thrown(() => recoverOwnership(system, target, "mu_me"))).message).toBe("forced failure")
      } finally {
        create.mockRestore()
      }

      expect(await WorkspaceModel.findOne({workspaceId: automaticId}).lean()).toMatchObject({status: "active"})
      expect(await getActiveMembership(target, "mu_me")).toBeNull()
      expect(await WorkspaceAuditEventModel.countDocuments({action: "workspace.deleted"})).toBe(0)
    })

    test("an automatic workspace that holds something, or one made with createWorkspace, is kept beside the recovered one", async () => {
      const holds: Array<[string, (workspaceId: string) => Promise<unknown>]> = [
        ["a second member", ws => addMember(ws, "mu_second", "member")],
        ["a key", ws => seedCredential(ws, null)],
        ["a license", ws =>
          LicenseModel.create({
            _id: `01LICENSE${nextId()}`.toUpperCase(),
            owner: {type: "workspace", workspaceId: ws},
            product: "mentra.call.unlimited",
            quantity: 1,
            validFrom: new Date(Date.now() - 60_000),
            paidThrough: new Date(Date.now() + 86_400_000),
            revision: 1,
          })],
        ["a deletion hold", ws =>
          setDeletionHold("store", ws, {reason: "owns_miniapps", count: 1, asOf: nextHoldAsOf()})],
        ["a connected Microsoft directory", ws => connectDirectory(ws)],
      ]
      for (const [what, hold] of holds) {
        await Promise.all(MODELS.map(model => model.deleteMany({})))
        const automaticId = await automaticOf(user("mu_me"))
        await hold(automaticId)
        const target = await newWorkspace(user("mu_owner"), "Target")

        await recoverOwnership(orgAdmin, target, "mu_me")

        expect({what, status: (await WorkspaceModel.findOne({workspaceId: automaticId}).lean())!.status}).toEqual({
          what,
          status: "active",
        })
        expect(await getActiveMembership(target, "mu_me")).toMatchObject({role: "owner"})
      }

      await Promise.all(MODELS.map(model => model.deleteMany({})))
      const me = await account(user("mu_me"))
      const made = await createWorkspace(me, {name: "Made"})
      const target = await newWorkspace(user("mu_owner"), "Target")
      await recoverOwnership(orgAdmin, target, "mu_me")
      expect((await WorkspaceModel.findOne({workspaceId: made.workspaceId}).lean())!.status).toBe("active")
      expect(await getActiveMembership(target, "mu_me")).toMatchObject({role: "owner"})
    })

    test("a workspace where the person is a Member, or promoted in place, is never deleted", async () => {
      const host = user("mu_host")
      const hostWs = await automaticOf(host)
      await account(user("mu_me"))
      await addMember(hostWs, "mu_me", "member")
      const target = await newWorkspace(user("mu_owner"), "Target")

      await recoverOwnership(orgAdmin, target, "mu_me")
      expect((await WorkspaceModel.findOne({workspaceId: hostWs}).lean())!.status).toBe("active")
      expect(await getActiveMembership(target, "mu_me")).toMatchObject({role: "owner"})

      // Recovering the host workspace's owner role for a member of it deletes nothing either: no membership is made.
      await recoverOwnership(orgAdmin, hostWs, "mu_me")
      expect((await WorkspaceModel.findOne({workspaceId: hostWs}).lean())!.status).toBe("active")
      expect(await getActiveMembership(hostWs, "mu_me")).toMatchObject({role: "owner"})
      expect(await getActiveMembership(hostWs, "mu_host")).toMatchObject({role: "owner"})
    })

    test("someone who is already the target's owner, or has no new membership to make, loses nothing", async () => {
      const me = user("mu_me")
      const automaticId = await automaticOf(me)

      await recoverOwnership(orgAdmin, automaticId, "mu_me")

      expect((await WorkspaceModel.findOne({workspaceId: automaticId}).lean())!.status).toBe("active")
      expect(await WorkspaceAuditEventModel.countDocuments({action: "workspace.deleted"})).toBe(0)
    })
  })
})

describe("memberships imported from the Store, pending their person's first sign-in", () => {
  /** A membership imported under a WorkOS user id, with no Core user yet. */
  async function addPending(workspaceId: string, workosUserId: string, role: string, fields: Record<string, unknown> = {}) {
    return addMember(workspaceId, "unused", role, {
      mentraUserId: null,
      pendingWorkosUserId: workosUserId,
      email: `${workosUserId}@example.test`,
      ...fields,
    })
  }

  test("are listed with the other members, and count as owners for the last-owner guard", async () => {
    const ws = await newWorkspace()
    const pendingOwner = await addPending(ws, "user_owner", "owner")
    await addPending(ws, "user_dev", "developer")

    expect((await listMembers(ws)).map(row => [row.mentraUserId ?? null, row.pendingWorkosUserId ?? null, row.role])).toEqual([
      ["mu_owner", null, "owner"],
      [null, "user_owner", "owner"],
      [null, "user_dev", "developer"],
    ])
    // Nobody can take that ownership up yet (no legacy identity to claim it): the signed-in owner is
    // the only one who counts, and may not leave.
    expect(await countActiveOwners(ws)).toBe(1)
    await expectError(() => leaveWorkspace(user("mu_owner"), ws), "last_owner", 409)
    // Once a verified email can claim it, someone holds it: the signed-in owner may leave.
    await LegacyBrowserIdentityModel.create({workosUserId: "user_owner", email: "owner@studio.example"})
    expect(await countActiveOwners(ws)).toBe(2)
    await leaveWorkspace(user("mu_owner"), ws)
    expect(await countActiveOwners(ws)).toBe(1)

    // A pending owner who is the last owner is guarded like any other.
    const revision = await revisionOf(ws)
    await expectError(() => removeMember(orgAdmin, ws, pendingOwner, revision), "last_owner", 409)
    await expectError(() => changeRole(orgAdmin, ws, pendingOwner, "admin", revision), "last_owner", 409)
    expect(await countActiveOwners(ws)).toBe(1)
  })

  test("a pending owner nobody can claim is no owner: removing it is allowed while a signed-in owner remains", async () => {
    const ws = await newWorkspace()
    const unclaimable = await addPending(ws, "user_gone", "owner")
    expect(await countActiveOwners(ws)).toBe(1)
    await removeMember(orgAdmin, ws, unclaimable, await revisionOf(ws))
    expect(await WorkspaceMembershipModel.findOne({membershipId: unclaimable}).lean()).toMatchObject({status: "ended"})
    expect(await countActiveOwners(ws)).toBe(1)
  })

  test("an admin changes a pending member's role and removes them, with their keys, audited without a user id", async () => {
    const ws = await newWorkspace()
    const admin = user("mu_admin")
    await addMember(ws, "mu_admin", "admin")
    const pending = await addPending(ws, "user_dev", "developer")
    const key = await seedCredential(ws, pending)

    await changeRole(admin, ws, pending, "member", await revisionOf(ws))
    const changed = (await WorkspaceMembershipModel.findOne({membershipId: pending}).lean())!
    expect(changed).toMatchObject({role: "member", mentraUserId: null, pendingWorkosUserId: "user_dev"})
    expect(changed.roleHistory.map(entry => entry.role)).toEqual(["developer", "member"])

    await removeMember(admin, ws, pending, await revisionOf(ws))
    expect(await WorkspaceMembershipModel.findOne({membershipId: pending}).lean()).toMatchObject({
      status: "ended",
      endedReason: "removed",
    })
    expect(await revokedAtOf(key)).toBeInstanceOf(Date)
    const events = await WorkspaceAuditEventModel.find({workspaceId: ws, "target.membershipId": pending})
      .sort({eventId: 1})
      .lean()
    expect(events.map(event => [event.action, event.target])).toEqual([
      ["membership.role_changed", {membershipId: pending, mentraUserId: null, email: "user_dev@example.test"}],
      ["membership.removed", {membershipId: pending, mentraUserId: null, email: "user_dev@example.test"}],
    ])
  })

  test("a key created by a pending membership validates until the membership ends", async () => {
    const ws = await newWorkspace()
    const pending = await addPending(ws, "user_dev", "developer")
    const secret = "s".repeat(43)
    const credentialId = "01HZPEND1NGKEY000000000000"
    await AccessCredentialModel.create({
      credentialId,
      prefix: "msk",
      credentialKind: "workspace",
      workspaceId: ws,
      name: "CI",
      env: "local",
      hash: createHash("sha256").update(secret).digest("hex"),
      last4: secret.slice(-4),
      scopes: ["read"],
      createdByMembershipId: pending,
    })
    const token = `msk_local_${credentialId}.${secret}`
    const saved = process.env.CLOUD_CORE_CREDENTIAL_ENVIRONMENTS
    process.env.CLOUD_CORE_CREDENTIAL_ENVIRONMENTS = "local"
    try {
      expect(await validateCredentialToken(token)).toMatchObject({workspaceId: ws, scopes: ["tools.read"]})
      await removeMember(orgAdmin, ws, pending, await revisionOf(ws))
      expect(await validateCredentialToken(token)).toBeNull()
    } finally {
      if (saved === undefined) delete process.env.CLOUD_CORE_CREDENTIAL_ENVIRONMENTS
      else process.env.CLOUD_CORE_CREDENTIAL_ENVIRONMENTS = saved
    }
  })
})

describe("changeRole", () => {
  test("admin promotes member to developer; cannot grant admin (403 forbidden)", async () => {
    const ws = await newWorkspace()
    await addMember(ws, "mu_admin", "admin")
    const memberId = await addMember(ws, "mu_member", "member")
    const adminId = await membershipIdOf(ws, "mu_admin")
    const admin = user("mu_admin")

    const promoted = await changeRole(admin, ws, memberId, "developer", await revisionOf(ws))
    expect(promoted.authorizationRevision).toBe(1)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("developer")

    await expectError(() => changeRole(admin, ws, memberId, "admin", 1), "forbidden", 403)
    await expectError(() => changeRole(admin, ws, memberId, "owner", 1), "forbidden", 403)
    // Admin-or-owner on either side is owner-only: an admin cannot demote another admin either.
    await addMember(ws, "mu_admin2", "admin")
    const admin2Id = await membershipIdOf(ws, "mu_admin2")
    await expectError(() => changeRole(admin, ws, admin2Id, "member", 1), "forbidden", 403)
    await expectError(() => changeRole(admin, ws, adminId, "member", 1), "forbidden", 403)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("developer")
    expect(await revisionOf(ws)).toBe(1)

    // The owner can grant admin.
    const ownerGrant = await changeRole(user("mu_owner"), ws, memberId, "admin", 1)
    expect(ownerGrant.authorizationRevision).toBe(2)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("admin")

    // Each change appended a role interval at the revision it produced; refused changes appended nothing.
    const history = (await getActiveMembership(ws, "mu_member"))!.roleHistory
    expect(history.map(entry => [entry.role, entry.authorizationRevision])).toEqual([
      ["member", 0],
      ["developer", 1],
      ["admin", 2],
    ])
    expect(history[1]!.from.getTime()).toBeLessThanOrEqual(history[2]!.from.getTime())
    // The role and the last history entry always agree.
    expect(history.at(-1)!.role).toBe("admin")
  })

  test("changing to the same role appends nothing", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    await changeRole(user("mu_owner"), ws, memberId, "member", await revisionOf(ws))

    expect((await getActiveMembership(ws, "mu_member"))!.roleHistory).toHaveLength(1)
  })

  test("a role change is audited with before and after and bumps the revision once", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    await changeRole(user("mu_owner"), ws, memberId, "developer", 0)

    const events = await listWorkspaceAudit(ws, {limit: 10})
    expect(events[0]).toMatchObject({
      action: "membership.role_changed",
      actor: {kind: "user", mentraUserId: "mu_owner"},
      target: {membershipId: memberId, mentraUserId: "mu_member", email: "mu_member@example.test"},
      before: {role: "member"},
      after: {role: "developer"},
    })
    expect(await revisionOf(ws)).toBe(1)
  })

  test("owner cannot demote themselves when they are the last owner (409 last_owner)", async () => {
    const ws = await newWorkspace()
    const ownerId = await membershipIdOf(ws, "mu_owner")

    await expectError(() => changeRole(user("mu_owner"), ws, ownerId, "admin", 0), "last_owner", 409)
    // An organization admin cannot leave a workspace ownerless either.
    await expectError(() => changeRole(orgAdmin, ws, ownerId, "member", 0), "last_owner", 409)
    expect((await getActiveMembership(ws, "mu_owner"))!.role).toBe("owner")
    expect((await getActiveMembership(ws, "mu_owner"))!.roleHistory).toHaveLength(1)
    expect(await revisionOf(ws)).toBe(0)

    // With a second owner, the same demotion goes through.
    await addMember(ws, "mu_owner2", "owner")
    await changeRole(user("mu_owner"), ws, ownerId, "admin", 0)
    expect((await getActiveMembership(ws, "mu_owner"))!.role).toBe("admin")
    expect(await countActiveOwners(ws)).toBe(1)
    // Now mu_owner2 is the last owner.
    const owner2Id = await membershipIdOf(ws, "mu_owner2")
    await expectError(() => changeRole(user("mu_owner2"), ws, owner2Id, "admin", 1), "last_owner", 409)
  })

  test("concurrent demotions of two owners: exactly one fails", async () => {
    for (let round = 0; round < 5; round++) {
      const a = user(`mu_a${round}`)
      const b = user(`mu_b${round}`)
      const ws = await newWorkspace(a, `Race ${round}`)
      const mA = await membershipIdOf(ws, a.mentraUserId)
      const mB = await addMember(ws, b.mentraUserId, "owner")
      const r = await revisionOf(ws)

      const results = await Promise.allSettled([changeRole(a, ws, mB, "admin", r), changeRole(b, ws, mA, "admin", r)])

      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
      const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult
      expect(rejected.reason).toBeInstanceOf(WorkspaceError)
      expect({code: rejected.reason.code, status: rejected.reason.status}).toEqual({
        code: "membership_changed",
        status: 409,
      })
      expect(await countActiveOwners(ws)).toBe(1)
      // Exactly one transition was recorded and the revision moved once.
      expect(await revisionOf(ws)).toBe(r + 1)
      expect(
        await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "membership.role_changed"}),
      ).toBe(1)
      // Only the demoted owner's history grew.
      const histories = await WorkspaceMembershipModel.find({workspaceId: ws}).lean()
      expect(histories.map(row => row.roleHistory.length).sort()).toEqual([1, 2])
    }
  })

  test("stale expectedRevision returns 409 membership_changed", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")
    await changeRole(user("mu_owner"), ws, memberId, "developer", 0)

    await expectError(() => changeRole(user("mu_owner"), ws, memberId, "member", 0), "membership_changed", 409)
    await expectError(() => changeRole(user("mu_owner"), ws, memberId, "member", 7), "membership_changed", 409)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("developer")
    expect((await getActiveMembership(ws, "mu_member"))!.roleHistory).toHaveLength(2)
    expect(await revisionOf(ws)).toBe(1)
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "membership.role_changed"})).toBe(1)
  })

  test("organization admins and the system act as owner; service actors and non-members cannot", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    // An organization admin with no membership grants admin.
    await changeRole(orgAdmin, ws, memberId, "admin", 0)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("admin")
    // The system actor too.
    await changeRole(system, ws, memberId, "developer", 1)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("developer")
    expect((await listWorkspaceAudit(ws, {limit: 1}))[0]!.actor).toEqual({kind: "system"})

    await expectError(() => changeRole(service, ws, memberId, "member", 2), "forbidden", 403)
    await expectError(() => changeRole(user("mu_stranger"), ws, memberId, "member", 2), "forbidden", 403)
    // A plain member (no membership management) cannot either.
    await addMember(ws, "mu_plain", "member")
    await expectError(() => changeRole(user("mu_plain"), ws, memberId, "member", 2), "forbidden", 403)
    // A developer neither.
    await expectError(() => changeRole(user("mu_member"), ws, memberId, "member", 2), "forbidden", 403)
    expect(await revisionOf(ws)).toBe(2)
  })

  test("unknown roles, unknown memberships and other workspaces' memberships are rejected", async () => {
    const ws = await newWorkspace()
    const other = await newWorkspace(user("mu_other_owner"), "Other")
    const memberId = await addMember(ws, "mu_member", "member")
    const foreignId = await membershipIdOf(other, "mu_other_owner")

    await expectError(() => changeRole(user("mu_owner"), ws, memberId, "superuser" as never, 0), "invalid_role", 400)
    await expectError(() => changeRole(user("mu_owner"), ws, "wm_missing", "admin", 0), "not_found", 404)
    await expectError(() => changeRole(user("mu_owner"), ws, foreignId, "member", 0), "not_found", 404)
    await expectError(() => changeRole(user("mu_owner"), "ws_missing", memberId, "admin", 0), "not_found", 404)
    expect(await revisionOf(ws)).toBe(0)
    expect(await revisionOf(other)).toBe(0)
  })

  test("setting the role a member already has changes nothing", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    const summary = await changeRole(user("mu_owner"), ws, memberId, "member", 0)

    expect(summary.authorizationRevision).toBe(0)
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "membership.role_changed"})).toBe(0)
  })
})

describe("removeMember", () => {
  test("removing a member ends the row, revokes their credentials, and rejoin creates a new membershipId", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "developer")
    const ownerId = await membershipIdOf(ws, "mu_owner")
    const memberKeys = [await seedCredential(ws, memberId), await seedCredential(ws, memberId)]
    const ownerKey = await seedCredential(ws, ownerId)
    const alreadyRevoked = await seedCredential(ws, memberId)
    const earlier = new Date("2026-01-01T00:00:00Z")
    await AccessCredentialModel.updateOne({credentialId: alreadyRevoked}, {$set: {revokedAt: earlier}})
    const elsewhere = await newWorkspace(user("mu_x"), "Elsewhere")
    const unrelatedKey = await seedCredential(elsewhere, null)

    const summary = await removeMember(user("mu_owner"), ws, memberId, 0)

    expect(summary.authorizationRevision).toBe(1)
    expect(await getActiveMembership(ws, "mu_member")).toBeNull()
    const ended = await WorkspaceMembershipModel.findOne({membershipId: memberId}).lean()
    expect(ended).toMatchObject({status: "ended", endedReason: "removed", role: "developer"})
    expect(ended!.endedAt).toBeInstanceOf(Date)
    // Ending closes the last role interval at endedAt; nothing is appended.
    expect(ended!.roleHistory).toHaveLength(1)

    for (const id of memberKeys) expect(await revokedAtOf(id)).toBeInstanceOf(Date)
    expect(await revokedAtOf(ownerKey)).toBeNull()
    expect(await revokedAtOf(unrelatedKey)).toBeNull()
    // A credential that was already revoked keeps its original revocation time.
    expect(await revokedAtOf(alreadyRevoked)).toEqual(earlier)
    const revokedAtByKey = async () =>
      Object.fromEntries(
        (await AccessCredentialModel.find({credentialId: {$in: [...memberKeys, alreadyRevoked]}}).lean()).map(row => [
          row.credentialId,
          row.revokedAt,
        ]),
      )
    const revokedAtBeforeRejoin = await revokedAtByKey()

    const events = await listWorkspaceAudit(ws, {limit: 10})
    expect(events[0]).toMatchObject({
      action: "membership.removed",
      actor: {kind: "user", mentraUserId: "mu_owner"},
      target: {membershipId: memberId, mentraUserId: "mu_member", email: "mu_member@example.test"},
      before: {role: "developer", status: "active"},
      after: {status: "ended", endedReason: "removed"},
    })
    expect([...events[0]!.after.revokedCredentialIds].sort()).toEqual([...memberKeys].sort())

    // Rejoin: a new generation under a new membershipId; the old row stays as history.
    const rejoinId = await addMember(ws, "mu_member", "member")
    expect(rejoinId).not.toBe(memberId)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws, mentraUserId: "mu_member"})).toBe(2)
    expect((await getActiveMembership(ws, "mu_member"))!.membershipId).toBe(rejoinId)
    expect((await WorkspaceMembershipModel.findOne({membershipId: memberId}).lean())!.status).toBe("ended")
    // Rejoining must not bring the old keys back: they stay revoked, at the same instant as before.
    const revokedAtAfterRejoin = await revokedAtByKey()
    expect(revokedAtAfterRejoin).toEqual(revokedAtBeforeRejoin)
    for (const id of [...memberKeys, alreadyRevoked]) expect(revokedAtAfterRejoin[id]).toBeInstanceOf(Date)
    expect(await AccessCredentialModel.countDocuments({workspaceId: ws, revokedAt: null})).toBe(1) // the owner's key
  })

  test("the last owner cannot be removed, and removing a privileged member is owner-only", async () => {
    const ws = await newWorkspace()
    const ownerId = await membershipIdOf(ws, "mu_owner")
    const adminId = await addMember(ws, "mu_admin", "admin")
    await addMember(ws, "mu_admin2", "admin")
    const developerId = await addMember(ws, "mu_dev", "developer")

    await expectError(() => removeMember(user("mu_owner"), ws, ownerId, 0), "last_owner", 409)
    await expectError(() => removeMember(orgAdmin, ws, ownerId, 0), "last_owner", 409)
    await expectError(() => removeMember(system, ws, ownerId, 0), "last_owner", 409)
    // An admin may remove a developer but not another admin.
    await expectError(() => removeMember(user("mu_admin2"), ws, adminId, 0), "forbidden", 403)
    await removeMember(user("mu_admin2"), ws, developerId, 0)
    expect(await getActiveMembership(ws, "mu_dev")).toBeNull()
    // Services cannot mutate memberships.
    await expectError(() => removeMember(service, ws, adminId, 1), "forbidden", 403)
    await removeMember(user("mu_owner"), ws, adminId, 1)
    expect(await getActiveMembership(ws, "mu_admin")).toBeNull()
    expect(await revisionOf(ws)).toBe(2)
    expect(await countActiveOwners(ws)).toBe(1)
  })

  test("a second owner can be removed while another owner remains", async () => {
    const ws = await newWorkspace()
    const owner2Id = await addMember(ws, "mu_owner2", "owner")

    await removeMember(user("mu_owner"), ws, owner2Id, 0)

    expect(await countActiveOwners(ws)).toBe(1)
    expect((await getActiveMembership(ws, "mu_owner"))!.role).toBe("owner")
  })

  test("a stale revision or an already-ended membership does not remove anything", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    await expectError(() => removeMember(user("mu_owner"), ws, memberId, 3), "membership_changed", 409)
    expect(await getActiveMembership(ws, "mu_member")).not.toBeNull()
    await removeMember(user("mu_owner"), ws, memberId, 0)
    await expectError(() => removeMember(user("mu_owner"), ws, memberId, 1), "not_found", 404)
    expect(await revisionOf(ws)).toBe(1)
  })
})

describe("leaveWorkspace", () => {
  test("a member leaves (endedReason left) and their credentials are revoked", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "developer")
    const key = await seedCredential(ws, memberId)

    await leaveWorkspace(user("mu_member"), ws)

    expect(await getActiveMembership(ws, "mu_member")).toBeNull()
    expect(await WorkspaceMembershipModel.findOne({membershipId: memberId}).lean()).toMatchObject({
      status: "ended",
      endedReason: "left",
    })
    expect(await revokedAtOf(key)).toBeInstanceOf(Date)
    expect(await revisionOf(ws)).toBe(1)
    expect((await listWorkspaceAudit(ws, {limit: 1}))[0]).toMatchObject({
      action: "membership.left",
      actor: {kind: "user", mentraUserId: "mu_member"},
      target: {membershipId: memberId, mentraUserId: "mu_member", email: "mu_member@example.test"},
      after: {status: "ended", endedReason: "left", revokedCredentialIds: [key]},
    })
    expect(await listWorkspacesForUser("mu_member")).toEqual([])
  })

  test("the last owner cannot leave; a non-member has nothing to leave", async () => {
    const ws = await newWorkspace()

    await expectError(() => leaveWorkspace(user("mu_owner"), ws), "last_owner", 409)
    await expectError(() => leaveWorkspace(user("mu_stranger"), ws), "not_found", 404)
    await expectError(() => leaveWorkspace(user(""), ws), "not_found", 404)
    await expectError(() => leaveWorkspace(user("mu_owner"), "ws_missing"), "not_found", 404)
    expect(await countActiveOwners(ws)).toBe(1)
    expect(await revisionOf(ws)).toBe(0)

    await addMember(ws, "mu_owner2", "owner")
    await leaveWorkspace(user("mu_owner"), ws)
    expect(await countActiveOwners(ws)).toBe(1)
    // The remaining owner is now the last one.
    await expectError(() => leaveWorkspace(user("mu_owner2"), ws), "last_owner", 409)
  })

  test("both owners leaving at once: exactly one leaves", async () => {
    for (let round = 0; round < 5; round++) {
      const a = user(`mu_la${round}`)
      const b = user(`mu_lb${round}`)
      const ws = await newWorkspace(a, `Leave ${round}`)
      await addMember(ws, b.mentraUserId, "owner")

      const results = await Promise.allSettled([leaveWorkspace(a, ws), leaveWorkspace(b, ws)])

      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
      const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult
      expect(rejected.reason).toBeInstanceOf(WorkspaceError)
      expect({code: rejected.reason.code, status: rejected.reason.status}).toEqual({code: "last_owner", status: 409})
      expect(await countActiveOwners(ws)).toBe(1)
      expect(await revisionOf(ws)).toBe(1)
      expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "membership.left"})).toBe(1)
    }
  })

  test("an owner leaving while another owner demotes them: exactly one owner remains", async () => {
    for (let round = 0; round < 5; round++) {
      const a = user(`mu_da${round}`)
      const b = user(`mu_db${round}`)
      const ws = await newWorkspace(a, `Mixed ${round}`)
      const mA = await membershipIdOf(ws, a.mentraUserId)
      await addMember(ws, b.mentraUserId, "owner")
      const r = await revisionOf(ws)

      // b leaves while b demotes a: whichever commits first, the other must not leave the workspace ownerless.
      const results = await Promise.allSettled([leaveWorkspace(b, ws), changeRole(b, ws, mA, "member", r)])

      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
      const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult
      expect(rejected.reason).toBeInstanceOf(WorkspaceError)
      expect(["last_owner", "membership_changed"]).toContain(rejected.reason.code)
      expect(await countActiveOwners(ws)).toBe(1)
      expect(await revisionOf(ws)).toBe(r + 1)
    }
  })
})

/** Core users rows, as signing in creates them: ownership recovery names an existing account. */
async function accounts(...mentraUserIds: string[]) {
  await UserModel.insertMany(
    mentraUserIds.map(mentraUserId => ({mentraUserId, tenantId: "mentra", tenantUserId: `sb-${mentraUserId}`})),
  )
}

describe("recoverOwnership", () => {
  test("organization admin recovers ownership of a workspace whose owners all left", async () => {
    await accounts("mu_new_owner")
    const ws = await newWorkspace()
    await addMember(ws, "mu_owner2", "owner")
    await leaveWorkspace(user("mu_owner"), ws)
    await WorkspaceMembershipModel.updateOne(
      {workspaceId: ws, mentraUserId: "mu_owner2"},
      {$set: {status: "ended", endedReason: "left", endedAt: new Date()}},
    )
    expect(await countActiveOwners(ws)).toBe(0)
    const before = await revisionOf(ws)

    const summary = await recoverOwnership(orgAdmin, ws, "mu_new_owner")

    expect(summary.authorizationRevision).toBe(before + 1)
    expect(await countActiveOwners(ws)).toBe(1)
    const membership = await getActiveMembership(ws, "mu_new_owner")
    expect(membership).toMatchObject({role: "owner", status: "active"})
    expect(membership!.membershipId).toMatch(/^wm_/)
    // A new membership starts its history with the owner role, at the revision recovery produced.
    expect(membership!.roleHistory as unknown).toEqual([
      {role: "owner", from: membership!.startedAt, authorizationRevision: before + 1},
    ])
    expect((await listWorkspacesForUser("mu_new_owner"))[0]!.membership.role).toBe("owner")
    expect((await listWorkspaceAudit(ws, {limit: 1}))[0]).toMatchObject({
      action: "membership.ownership_recovered",
      actor: {kind: "user", mentraUserId: "mu_org_admin"},
      // Named by id only, a new membership has no address to show.
      target: {membershipId: membership!.membershipId, mentraUserId: "mu_new_owner", email: null},
      before: {role: null},
      after: {role: "owner"},
    })
  })

  test("an existing member is promoted to owner in place, with the promotion appended to their history", async () => {
    await accounts("mu_member")
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    await recoverOwnership(system, ws, "  mu_member ")

    const membership = await getActiveMembership(ws, "mu_member")
    expect(membership).toMatchObject({membershipId: memberId, role: "owner"})
    expect(membership!.roleHistory.map(entry => [entry.role, entry.authorizationRevision])).toEqual([
      ["member", 0],
      ["owner", 1],
    ])
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws, mentraUserId: "mu_member"})).toBe(1)
    expect((await listWorkspaceAudit(ws, {limit: 1}))[0]).toMatchObject({
      action: "membership.ownership_recovered",
      actor: {kind: "system"},
      // An existing membership keeps, and the event names, the address it records.
      target: {membershipId: memberId, mentraUserId: "mu_member", email: "mu_member@example.test"},
      before: {role: "member"},
      after: {role: "owner"},
    })
  })

  test("someone who is already an owner is left alone", async () => {
    await accounts("mu_owner")
    const ws = await newWorkspace()

    const summary = await recoverOwnership(orgAdmin, ws, "mu_owner")

    expect(summary.authorizationRevision).toBe(0)
    expect((await getActiveMembership(ws, "mu_owner"))!.roleHistory).toHaveLength(1)
    expect(await WorkspaceAuditEventModel.countDocuments({action: "membership.ownership_recovered"})).toBe(0)
  })

  test("a person whose earlier membership ended gets a new generation, not the old row back", async () => {
    await accounts("mu_back")
    const ws = await newWorkspace()
    const oldId = await addMember(ws, "mu_back", "admin")
    await removeMember(user("mu_owner"), ws, oldId, 0)

    await recoverOwnership(orgAdmin, ws, "mu_back")

    const current = await getActiveMembership(ws, "mu_back")
    expect(current!.membershipId).not.toBe(oldId)
    expect(current!.role).toBe("owner")
    expect(await WorkspaceMembershipModel.findOne({membershipId: oldId}).lean()).toMatchObject({
      status: "ended",
      role: "admin",
      endedReason: "removed",
    })
  })

  test("concurrent recoveries for one person create one membership", async () => {
    await accounts("mu_target")
    const ws = await newWorkspace()

    const results = await Promise.allSettled([
      recoverOwnership(orgAdmin, ws, "mu_target"),
      recoverOwnership(system, ws, "mu_target"),
      recoverOwnership(orgAdmin, ws, "mu_target"),
    ])

    expect(results.every(result => result.status === "fulfilled")).toBe(true)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws, mentraUserId: "mu_target"})).toBe(1)
    expect(await countActiveOwners(ws)).toBe(2)
    expect(await revisionOf(ws)).toBe(1)
    expect(
      await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "membership.ownership_recovered"}),
    ).toBe(1)
  })

  test("only organization admins and the system may recover ownership", async () => {
    const ws = await newWorkspace()
    await addMember(ws, "mu_admin", "admin")

    await expectError(() => recoverOwnership(user("mu_owner"), ws, "mu_x"), "forbidden", 403)
    await expectError(() => recoverOwnership(user("mu_admin"), ws, "mu_x"), "forbidden", 403)
    await expectError(() => recoverOwnership(service, ws, "mu_x"), "forbidden", 403)
    await expectError(() => recoverOwnership(orgAdmin, ws, "  "), "invalid_request", 400)
    await expectError(() => recoverOwnership(orgAdmin, "ws_missing", "mu_x"), "not_found", 404)
    expect(await getActiveMembership(ws, "mu_x")).toBeNull()
    expect(await revisionOf(ws)).toBe(0)
  })

  test("an id that names no account, or a deleted account's tombstone, is user_not_found and changes nothing", async () => {
    const ws = await newWorkspace()
    await accounts("mu_deleted")
    // Account deletion keeps the users row as a tombstone.
    await UserModel.updateOne({mentraUserId: "mu_deleted"}, {$set: {supportTelemetryDeletedAt: new Date()}})
    const before = await revisionOf(ws)

    for (const target of ["mu_nobody", "mu_deleted"]) {
      await expectError(() => recoverOwnership(orgAdmin, ws, target), "user_not_found", 404)
      await expectError(() => recoverOwnership(system, ws, target), "user_not_found", 404)
      expect(await getActiveMembership(ws, target)).toBeNull()
    }
    expect(await revisionOf(ws)).toBe(before)
    expect(await WorkspaceAuditEventModel.countDocuments({action: "membership.ownership_recovered"})).toBe(0)
  })
})

describe("deleteWorkspace", () => {
  test("delete refuses a confirmName that does not match, and deletes on the exact name", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")

    for (const wrong of ["acme", " Acme", "Acme ", ""]) {
      await expectError(() => deleteWorkspace(user("mu_owner"), ws, {confirmName: wrong}), "invalid_request", 400)
    }
    expect((await getWorkspace(ws))!.status).toBe("active")
    expect(await getActiveMembership(ws, "mu_owner")).not.toBeNull()
    expect(await revisionOf(ws)).toBe(0)

    await deleteWorkspace(user("mu_owner"), ws, {confirmName: "Acme"})
    expect((await getWorkspace(ws))!.status).toBe("deleted")
  })

  test("only an owner or an organization admin may delete", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    await addMember(ws, "mu_admin", "admin")
    const opts = {confirmName: "Acme"}

    await expectError(() => deleteWorkspace(user("mu_admin"), ws, opts), "forbidden", 403)
    await expectError(() => deleteWorkspace(user("mu_stranger"), ws, opts), "forbidden", 403)
    await expectError(() => deleteWorkspace(service, ws, opts), "forbidden", 403)
    await expectError(() => deleteWorkspace(user("mu_owner"), "ws_missing", opts), "not_found", 404)
    expect((await getWorkspace(ws))!.status).toBe("active")

    await deleteWorkspace(orgAdmin, ws, opts)
    expect((await getWorkspace(ws))!.status).toBe("deleted")
  })

  test("deleting ends every membership, revokes every credential and pending invitation, and audits", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    const memberId = await addMember(ws, "mu_member", "member")
    const adminId = await addMember(ws, "mu_admin", "admin")
    const leftAt = new Date("2026-01-01T00:00:00Z")
    const formerId = await addMember(ws, "mu_former", "developer", {
      status: "ended",
      endedReason: "left",
      endedAt: leftAt,
    })
    const ownerId = await membershipIdOf(ws, "mu_owner")
    const creds = [
      await seedCredential(ws, ownerId),
      await seedCredential(ws, memberId),
      await seedCredential(ws, null),
    ]
    const earlier = new Date("2026-02-01T00:00:00Z")
    const alreadyRevoked = await seedCredential(ws, memberId, {revokedAt: earlier})
    const elsewhere = await newWorkspace(user("mu_x"), "Elsewhere")
    const unrelatedKey = await seedCredential(elsewhere, null)
    const operatorKey = await seedCredential(null, null, {prefix: "mak", credentialKind: "organization"})
    const invite = (invitationId: string, email: string, status: string, workspaceId = ws) =>
      WorkspaceInvitationModel.create({
        invitationId,
        workspaceId,
        email,
        role: "member",
        tokenHash: "b".repeat(64),
        status,
        invitedByAuthority: "system",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
    await invite("winv_pending", "p@example.test", "pending")
    await invite("winv_pending2", "q@example.test", "pending")
    await invite("winv_accepted", "a@example.test", "accepted")
    await invite("winv_revoked", "r@example.test", "revoked")
    await invite("winv_elsewhere", "p@example.test", "pending", elsewhere)
    const before = await revisionOf(ws)

    await deleteWorkspace(user("mu_owner"), ws, {confirmName: "Acme"})

    const deleted = await WorkspaceModel.findOne({workspaceId: ws}).lean()
    expect(deleted).toMatchObject({status: "deleted", name: "Acme", authorizationRevision: before + 1})
    expect(deleted!.deletedAt).toBeInstanceOf(Date)
    expect(await countActiveOwners(ws)).toBe(0)
    expect(await listMembers(ws)).toEqual([])

    // Every active membership ended with workspace_deleted; the one that had already ended keeps its reason and time.
    const rows = await WorkspaceMembershipModel.find({workspaceId: ws}).lean()
    expect(rows).toHaveLength(4)
    const active = rows.filter(row => row.membershipId !== formerId)
    expect(active.map(row => row.membershipId).sort()).toEqual([memberId, adminId, ownerId].sort())
    for (const row of active) {
      expect(row).toMatchObject({status: "ended", endedReason: "workspace_deleted"})
      expect(row.endedAt).toEqual(deleted!.deletedAt)
    }
    expect(rows.find(row => row.membershipId === formerId)).toMatchObject({
      status: "ended",
      endedReason: "left",
      endedAt: leftAt,
    })

    for (const id of creds) expect(await revokedAtOf(id)).toEqual(deleted!.deletedAt ?? null)
    expect(await revokedAtOf(alreadyRevoked)).toEqual(earlier)
    expect(await revokedAtOf(unrelatedKey)).toBeNull()
    expect(await revokedAtOf(operatorKey)).toBeNull()

    const statusOf = async (invitationId: string) =>
      (await WorkspaceInvitationModel.findOne({invitationId}).lean())!.status
    expect(await statusOf("winv_pending")).toBe("revoked")
    expect(await statusOf("winv_pending2")).toBe("revoked")
    expect(await statusOf("winv_accepted")).toBe("accepted")
    expect(await statusOf("winv_revoked")).toBe("revoked")
    expect(await statusOf("winv_elsewhere")).toBe("pending")
    expect((await getWorkspace(elsewhere))!.status).toBe("active")
    expect(await getActiveMembership(elsewhere, "mu_x")).not.toBeNull()

    expect((await listWorkspaceAudit(ws, {limit: 1}))[0]).toMatchObject({
      action: "workspace.deleted",
      actor: {kind: "user", mentraUserId: "mu_owner"},
      target: {workspaceId: ws},
      before: {name: "Acme", status: "active"},
      after: {status: "deleted"},
    })
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "workspace.deleted"})).toBe(1)
    expect(await listWorkspacesForUser("mu_owner")).toEqual([])
    expect(await listWorkspacesForUser("mu_member")).toEqual([])
    expect(await listWorkspacesForUser("mu_admin")).toEqual([])
  })

  test("a deleted workspace refuses every further change (410 workspace_deleted)", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    const memberId = await addMember(ws, "mu_member", "member")
    await deleteWorkspace(system, ws, {confirmName: "Acme"})
    const r = await revisionOf(ws)

    await expectError(() => changeRole(orgAdmin, ws, memberId, "admin", r), "workspace_deleted", 410)
    await expectError(() => removeMember(orgAdmin, ws, memberId, r), "workspace_deleted", 410)
    await expectError(() => renameWorkspace(orgAdmin, ws, "New", r), "workspace_deleted", 410)
    await expectError(() => recoverOwnership(orgAdmin, ws, "mu_x"), "workspace_deleted", 410)
    await expectError(() => leaveWorkspace(user("mu_member"), ws), "workspace_deleted", 410)
    await expectError(() => deleteWorkspace(orgAdmin, ws, {confirmName: "Acme"}), "workspace_deleted", 410)
    expect(await revisionOf(ws)).toBe(r)
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws, status: "active"})).toBe(0)
  })
})

describe("deletion holds", () => {
  const OWNS = "owns_miniapps"
  const storeHold = (count?: number) => ({service: "store", reason: OWNS, ...(count === undefined ? {} : {count})})
  const holdEvents = (ws: string) =>
    WorkspaceAuditEventModel.find({workspaceId: ws, action: /^workspace\.deletion_hold_/}).sort({seq: 1}).lean()
  const asOf = nextHoldAsOf
  const applied = (...holds: Array<{service: string; reason: string; count?: number}>) => ({holds, ignored: false})
  const ignored = (...holds: Array<{service: string; reason: string; count?: number}>) => ({holds, ignored: true})
  /** Instants an hour ago, `seconds` apart: for tests that send calls out of order. */
  const clock = () => {
    const base = Date.now() - 60 * 60_000
    return (seconds: number) => new Date(base + seconds * 1000).toISOString()
  }
  const workspaceRow = async (ws: string) => WorkspaceModel.findOne({workspaceId: ws}).lean()

  test("a service sets its hold, replaces it, and clears it; each change is audited as the service", async () => {
    const ws = await newWorkspace()
    const revision = await revisionOf(ws)

    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: asOf()})).toEqual(applied(storeHold(3)))
    expect(await listDeletionHolds(ws)).toEqual([storeHold(3)])
    // Setting again replaces the service's hold: still one, with the new count.
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 2, asOf: asOf()})).toEqual(applied(storeHold(2)))
    // A count is optional.
    expect(await setDeletionHold("store", ws, {reason: OWNS, asOf: asOf()})).toEqual(applied(storeHold()))
    expect(await clearDeletionHold("store", ws, {asOf: asOf()})).toEqual(applied())
    expect(await listDeletionHolds(ws)).toEqual([])

    expect((await holdEvents(ws)).map(event => [event.action, event.actor, event.target, event.before, event.after])).toEqual([
      ["workspace.deletion_hold_set", {kind: "service", service: "store"}, {workspaceId: ws, service: "store"}, null, {reason: OWNS, count: 3}],
      ["workspace.deletion_hold_set", {kind: "service", service: "store"}, {workspaceId: ws, service: "store"}, {reason: OWNS, count: 3}, {reason: OWNS, count: 2}],
      ["workspace.deletion_hold_set", {kind: "service", service: "store"}, {workspaceId: ws, service: "store"}, {reason: OWNS, count: 2}, {reason: OWNS, count: null}],
      ["workspace.deletion_hold_cleared", {kind: "service", service: "store"}, {workspaceId: ws, service: "store"}, {reason: OWNS, count: null}, null],
    ])
    // A hold changes nothing anyone may do, so it leaves the authorization revision alone.
    expect(await revisionOf(ws)).toBe(revision)
  })

  test("setting the hold a service already has, or clearing one it does not have, changes and records nothing", async () => {
    const ws = await newWorkspace()
    expect(await clearDeletionHold("store", ws, {asOf: asOf()})).toEqual(applied())
    await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: asOf()})
    const written = (await workspaceRow(ws))!.updatedAt

    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: asOf()})).toEqual(applied(storeHold(3)))
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: asOf(), ignored: true} as never)).toEqual(applied(storeHold(3)))
    expect(await clearDeletionHold("fleet", ws, {asOf: asOf()})).toEqual(applied(storeHold(3)))

    expect((await holdEvents(ws)).map(event => event.action)).toEqual(["workspace.deletion_hold_set"])
    // Only the newer asOf is kept: the workspace itself has not changed.
    expect((await workspaceRow(ws))!.updatedAt).toEqual(written)
  })

  test("a set or clear older than the newest one applied is ignored: Core answers its holds and writes and records nothing", async () => {
    const ws = await newWorkspace()
    const at = clock()
    await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: at(10)})
    const before = await workspaceRow(ws)

    // A call the Store gave up on, applied late: it must not undo the newer hold.
    expect(await clearDeletionHold("store", ws, {asOf: at(5)})).toEqual(ignored(storeHold(3)))
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 7, asOf: at(9)})).toEqual(ignored(storeHold(3)))
    expect(await workspaceRow(ws)).toEqual(before)

    // A clear is remembered too: a set computed before it cannot bring the hold back.
    expect(await clearDeletionHold("store", ws, {asOf: at(20)})).toEqual(applied())
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: at(15)})).toEqual(ignored())
    expect(await listDeletionHolds(ws)).toEqual([])

    expect((await holdEvents(ws)).map(event => [event.action, event.after])).toEqual([
      ["workspace.deletion_hold_set", {reason: OWNS, count: 3}],
      ["workspace.deletion_hold_cleared", null],
    ])
  })

  test("a newer set or clear is applied, and its asOf kept even when the hold does not change", async () => {
    const ws = await newWorkspace()
    const at = clock()
    await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: at(10)})
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: at(30)})).toEqual(applied(storeHold(3)))
    // So a late call from between the two is stale.
    expect(await clearDeletionHold("store", ws, {asOf: at(20)})).toEqual(ignored(storeHold(3)))

    expect(await clearDeletionHold("store", ws, {asOf: at(40)})).toEqual(applied())
    expect(await clearDeletionHold("store", ws, {asOf: at(60)})).toEqual(applied())
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 2, asOf: at(50)})).toEqual(ignored())

    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 2, asOf: at(70)})).toEqual(applied(storeHold(2)))
    expect((await holdEvents(ws)).map(event => event.action)).toEqual([
      "workspace.deletion_hold_set",
      "workspace.deletion_hold_cleared",
      "workspace.deletion_hold_set",
    ])
  })

  test("the same call again, with the same asOf, is answered as applied; another hold with that asOf is ignored", async () => {
    const ws = await newWorkspace()
    const at = clock()
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: at(10)})).toEqual(applied(storeHold(3)))
    // A retry of a call whose answer was lost.
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: at(10)})).toEqual(applied(storeHold(3)))
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 4, asOf: at(10)})).toEqual(ignored(storeHold(3)))
    expect(await setDeletionHold("store", ws, {reason: OWNS, asOf: at(10)})).toEqual(ignored(storeHold(3)))
    expect(await clearDeletionHold("store", ws, {asOf: at(10)})).toEqual(ignored(storeHold(3)))

    expect(await clearDeletionHold("store", ws, {asOf: at(20)})).toEqual(applied())
    expect(await clearDeletionHold("store", ws, {asOf: at(20)})).toEqual(applied())
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: at(20)})).toEqual(ignored())

    expect((await holdEvents(ws)).map(event => event.action)).toEqual([
      "workspace.deletion_hold_set",
      "workspace.deletion_hold_cleared",
    ])
  })

  test("each service's asOf is its own", async () => {
    const ws = await newWorkspace()
    const at = clock()
    await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: at(100)})
    expect(await setDeletionHold("fleet", ws, {reason: "manages_devices", asOf: at(50)})).toEqual(
      applied({service: "fleet", reason: "manages_devices"}, storeHold(1)),
    )
    expect(await clearDeletionHold("fleet", ws, {asOf: at(60)})).toEqual(applied(storeHold(1)))
    expect(await clearDeletionHold("store", ws, {asOf: at(70)})).toEqual(ignored(storeHold(1)))
  })

  test("a hold set before Core kept asOf is replaced by the first call that carries one", async () => {
    const ws = await newWorkspace()
    await WorkspaceModel.updateOne({workspaceId: ws}, {$set: {deletionHolds: [{service: "store", reason: OWNS, count: 4}]}})
    expect(await clearDeletionHold("store", ws, {asOf: clock()(0)})).toEqual(applied())
  })

  test("a missing or malformed asOf, or one more than five minutes ahead of Core's clock, is 400 invalid_request", async () => {
    const ws = await newWorkspace()
    const minutesAhead = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()
    const bad: unknown[] = [
      undefined,
      null,
      Date.now(),
      "",
      "yesterday",
      "2026-10-14",
      "2026-10-14T12:00",
      "2026-10-14T12:00:00",
      "2026-10-14T12:00:00+00:00",
      "2026-10-14T14:00:00+02:00",
      "2026-10-14T12:00:00.0001Z",
      "2026-02-30T12:00:00Z",
      "2026-10-14T24:00:00Z",
      "2026-12-31T23:59:60Z",
      "+012026-10-14T12:00:00.000Z",
      minutesAhead(5.5),
      minutesAhead(60),
    ]
    for (const value of bad) {
      const set = await thrown(() => setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: value}))
      expect({value, code: set.code, status: set.status}).toEqual({value, code: "invalid_request", status: 400})
      const clear = await thrown(() => clearDeletionHold("store", ws, {asOf: value}))
      expect({value, code: clear.code, status: clear.status}).toEqual({value, code: "invalid_request", status: 400})
    }
    expect(await holdEvents(ws)).toEqual([])
    expect((await workspaceRow(ws))!.deletionHoldAsOf).toBeUndefined()

    // A clock a little ahead of Core's is fine, and so is a fraction of fewer than three digits.
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: minutesAhead(4)})).toEqual(applied(storeHold(1)))
    expect(await clearDeletionHold("store", ws, {asOf: minutesAhead(4.5).replace(/\.\d{3}Z$/, ".5Z")})).toEqual(applied())
  })

  test("each service has its own hold, listed by service, and clears only its own", async () => {
    const ws = await newWorkspace()
    await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: asOf()})
    expect(await setDeletionHold("fleet", ws, {reason: "manages_devices", count: 4, asOf: asOf()})).toEqual(
      applied({service: "fleet", reason: "manages_devices", count: 4}, storeHold(1)),
    )
    expect(await clearDeletionHold("fleet", ws, {asOf: asOf()})).toEqual(applied(storeHold(1)))
    expect(await listDeletionHolds(ws)).toEqual([storeHold(1)])
  })

  test("a malformed reason or count is 400 invalid_request, and nothing is written", async () => {
    const ws = await newWorkspace()
    const bad: Array<{reason?: unknown; count?: unknown}> = [
      {},
      {reason: ""},
      {reason: "Owns Miniapps"},
      {reason: "owns-miniapps"},
      {reason: "x".repeat(65)},
      {reason: 5},
      {reason: OWNS, count: 0},
      {reason: OWNS, count: -1},
      {reason: OWNS, count: 1.5},
      {reason: OWNS, count: "3"},
      {reason: OWNS, count: Number.MAX_SAFE_INTEGER + 1},
    ]
    for (const input of bad) {
      const err = await thrown(() => setDeletionHold("store", ws, {...input, asOf: asOf()} as {reason: unknown; asOf: unknown}))
      expect({input, code: err.code, status: err.status}).toEqual({input, code: "invalid_request", status: 400})
    }
    expect((await workspaceRow(ws))!.deletionHoldAsOf).toBeUndefined()
    // A null count is no count.
    expect(await setDeletionHold("store", ws, {reason: OWNS, count: null, asOf: asOf()})).toEqual(applied(storeHold()))
    expect((await holdEvents(ws)).map(event => event.action)).toEqual(["workspace.deletion_hold_set"])
    await expectError(() => setDeletionHold("", ws, {reason: OWNS, asOf: asOf()}), "invalid_request", 400)
    await expectError(() => clearDeletionHold(" ", ws, {asOf: asOf()}), "invalid_request", 400)
  })

  test("an unknown workspace is not_found; a deleted one takes no hold (410) and has none to clear", async () => {
    await expectError(() => setDeletionHold("store", "ws_missing", {reason: OWNS, asOf: asOf()}), "not_found", 404)
    await expectError(() => clearDeletionHold("store", "ws_missing", {asOf: asOf()}), "not_found", 404)
    await expectError(() => listDeletionHolds("ws_missing"), "not_found", 404)
    await expectError(() => setDeletionHold("store", "", {reason: OWNS, asOf: asOf()}), "not_found", 404)

    const ws = await newWorkspace()
    await deleteWorkspace(user("mu_owner"), ws, {confirmName: "Acme"})
    await expectError(() => setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: asOf()}), "workspace_deleted", 410)
    expect(await clearDeletionHold("store", ws, {asOf: asOf()})).toEqual(applied())
    expect(await holdEvents(ws)).toEqual([])
  })

  test("a held workspace cannot be deleted by anyone: 409 workspace_has_holds, saying why and listing the holds", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    const memberId = await addMember(ws, "mu_member", "member")
    const key = await seedCredential(ws, memberId)
    await setDeletionHold("store", ws, {reason: OWNS, count: 3, asOf: asOf()})
    const revision = await revisionOf(ws)

    for (const actor of [user("mu_owner"), orgAdmin, system]) {
      const err = await thrown(() => deleteWorkspace(actor, ws, {confirmName: "Acme"}))
      expect(err).toBeInstanceOf(WorkspaceError)
      expect({code: err.code, status: err.status}).toEqual({code: "workspace_has_holds", status: 409})
      expect(err.message).toBe("This workspace still owns 3 miniapps. Delete them in the Developer Console first.")
      expect(err.details).toEqual({holds: [storeHold(3)]})
    }
    // Nothing changed.
    expect((await getWorkspace(ws))!.status).toBe("active")
    expect(await revisionOf(ws)).toBe(revision)
    expect(await getActiveMembership(ws, "mu_member")).not.toBeNull()
    expect(await revokedAtOf(key)).toBeNull()
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "workspace.deleted"})).toBe(0)

    // Once the service clears its hold, the delete goes through.
    await clearDeletionHold("store", ws, {asOf: asOf()})
    await deleteWorkspace(user("mu_owner"), ws, {confirmName: "Acme"})
    expect((await getWorkspace(ws))!.status).toBe("deleted")
  })

  test("who may delete is checked first, then the holds, then the typed name", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    await addMember(ws, "mu_admin", "admin")
    await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: asOf()})

    // Someone who may not delete learns nothing about the holds.
    await expectError(() => deleteWorkspace(user("mu_admin"), ws, {confirmName: "Acme"}), "forbidden", 403)
    await expectError(() => deleteWorkspace(service, ws, {confirmName: "Acme"}), "forbidden", 403)
    // An owner is told about the hold whatever they typed: getting the name right would not help.
    await expectError(() => deleteWorkspace(user("mu_owner"), ws, {confirmName: "wrong"}), "workspace_has_holds", 409)
  })

  test("a hold and a delete at the same time: exactly one wins, and a deleted workspace never holds anything", async () => {
    for (let round = 0; round < 6; round++) {
      // One workspace per person: a round whose hold wins leaves its workspace, so each round has its own owner.
      const ws = await newWorkspace(user(`mu_owner_${round}`), "Acme")
      const [deleted, held] = await Promise.allSettled([
        deleteWorkspace(user(`mu_owner_${round}`), ws, {confirmName: "Acme"}),
        setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: asOf()}),
      ])
      const status = (await getWorkspace(ws))!.status
      const holds = (await workspaceRow(ws))!.deletionHolds ?? []
      if (status === "deleted") {
        expect(deleted.status).toBe("fulfilled")
        expect(held.status).toBe("rejected")
        expect((held as PromiseRejectedResult).reason.code).toBe("workspace_deleted")
        expect(holds).toEqual([])
      } else {
        expect(held.status).toBe("fulfilled")
        expect(deleted.status).toBe("rejected")
        expect((deleted as PromiseRejectedResult).reason.code).toBe("workspace_has_holds")
        expect(holds).toHaveLength(1)
      }
    }
  })

  test("a delete and a newer copy of the hold the workspace already has: the delete still waits for the hold", async () => {
    for (let round = 0; round < 4; round++) {
      const ws = await newWorkspace(user(`mu_owner_${round}`), "Acme")
      await setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: asOf()})
      const [deleted, held] = await Promise.allSettled([
        deleteWorkspace(user(`mu_owner_${round}`), ws, {confirmName: "Acme"}),
        setDeletionHold("store", ws, {reason: OWNS, count: 1, asOf: asOf()}),
      ])
      expect(deleted.status).toBe("rejected")
      expect((deleted as PromiseRejectedResult).reason.code).toBe("workspace_has_holds")
      expect(held).toEqual({status: "fulfilled", value: applied(storeHold(1))})
    }
  })

  test("holds leave everything but deletion alone: rename, roles, removal, leaving and recovery work as before", async () => {
    await accounts("mu_member")
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    const memberId = await addMember(ws, "mu_member", "member")
    await addMember(ws, "mu_leaver", "developer")
    const removedId = await addMember(ws, "mu_removed", "member")
    await setDeletionHold("store", ws, {reason: OWNS, count: 2, asOf: asOf()})

    await renameWorkspace(user("mu_owner"), ws, "Acme Two", await revisionOf(ws))
    await changeRole(user("mu_owner"), ws, memberId, "admin", await revisionOf(ws))
    await removeMember(user("mu_owner"), ws, removedId, await revisionOf(ws))
    await leaveWorkspace(user("mu_leaver"), ws)
    await recoverOwnership(orgAdmin, ws, "mu_member")

    expect((await getWorkspace(ws))!.name).toBe("Acme Two")
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("owner")
    expect(await getActiveMembership(ws, "mu_removed")).toBeNull()
    expect(await getActiveMembership(ws, "mu_leaver")).toBeNull()
    expect(await listDeletionHolds(ws)).toEqual([storeHold(2)])
  })
})

describe("renameWorkspace", () => {
  test("admins and owners rename; names are validated; revision is checked and bumped", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")
    await addMember(ws, "mu_admin", "admin")
    await addMember(ws, "mu_dev", "developer")

    const renamed = await renameWorkspace(user("mu_admin"), ws, "  Acme Two ", 0)
    expect(renamed).toMatchObject({name: "Acme Two", authorizationRevision: 1})
    expect((await listWorkspaceAudit(ws, {limit: 1}))[0]).toMatchObject({
      action: "workspace.renamed",
      before: {name: "Acme"},
      after: {name: "Acme Two"},
    })

    await expectError(() => renameWorkspace(user("mu_dev"), ws, "Nope", 1), "forbidden", 403)
    await expectError(() => renameWorkspace(user("mu_stranger"), ws, "Nope", 1), "forbidden", 403)
    await expectError(() => renameWorkspace(service, ws, "Nope", 1), "forbidden", 403)
    await expectError(() => renameWorkspace(user("mu_owner"), ws, "Nope", 0), "membership_changed", 409)
    await expectError(() => renameWorkspace(user("mu_owner"), ws, "   ", 1), "invalid_request", 400)
    await expectError(() => renameWorkspace(user("mu_owner"), ws, "x".repeat(81), 1), "invalid_request", 400)
    await expectError(() => renameWorkspace(user("mu_owner"), "ws_missing", "Nope", 1), "not_found", 404)
    expect((await getWorkspace(ws))!.name).toBe("Acme Two")

    expect((await renameWorkspace(orgAdmin, ws, "Acme Three", 1)).name).toBe("Acme Three")
  })

  test("renaming to the current name changes nothing", async () => {
    const ws = await newWorkspace(user("mu_owner"), "Acme")

    const summary = await renameWorkspace(user("mu_owner"), ws, " Acme ", 0)

    expect(summary).toMatchObject({name: "Acme", authorizationRevision: 0})
    expect(await WorkspaceAuditEventModel.countDocuments({workspaceId: ws, action: "workspace.renamed"})).toBe(0)
  })
})

describe("queries", () => {
  test("listWorkspacesForUser uses only active memberships of non-deleted workspaces", async () => {
    await newWorkspace(user("mu_owner"), "First")
    const second = await newWorkspace(user("mu_other"), "Second")
    const third = await newWorkspace(user("mu_other_third"), "Third")
    const gone = await newWorkspace(user("mu_other_gone"), "Gone")
    await addMember(second, "mu_me", "developer")
    await addMember(third, "mu_me", "member", {status: "ended", endedReason: "removed", endedAt: new Date()})
    await addMember(gone, "mu_me", "admin")
    await deleteWorkspace(user("mu_other_gone"), gone, {confirmName: "Gone"})

    const listed = await listWorkspacesForUser("mu_me")

    expect(listed.map(item => item.workspaceId)).toEqual([second])
    expect(listed[0]).toMatchObject({
      name: "Second",
      status: "active",
      authorizationRevision: 0,
      membership: {role: "developer"},
    })
    expect(listed[0]!.capabilities).toContain("miniapps.publish")
    expect(listed[0]!.capabilities).not.toContain("workspace.members.manage")
    expect(await listWorkspacesForUser("mu_nobody")).toEqual([])
    // A missing id never becomes a match-anything filter.
    expect(await listWorkspacesForUser("")).toEqual([])
    expect(await listWorkspacesForUser("   ")).toEqual([])
  })

  test("listWorkspacesForUser lists a person's workspaces oldest first with each one's role", async () => {
    const first = await newWorkspace(user("mu_me"), "Mine")
    const second = await newWorkspace(user("mu_other"), "Theirs")
    await addMember(second, "mu_me", "admin")

    const listed = await listWorkspacesForUser("mu_me")

    expect(listed.map(item => [item.workspaceId, item.membership.role])).toEqual([
      [first, "owner"],
      [second, "admin"],
    ])
  })

  test("getWorkspace and getActiveMembership return null for unknown or inactive things", async () => {
    const ws = await newWorkspace()
    expect(await getWorkspace("ws_missing")).toBeNull()
    expect(await getWorkspace(ws)).toEqual({workspaceId: ws, name: "Acme", status: "active", authorizationRevision: 0})
    expect(await getActiveMembership(ws, "mu_stranger")).toBeNull()
    expect(await getActiveMembership(ws, "")).toBeNull()
    expect(await getActiveMembership("ws_missing", "mu_owner")).toBeNull()
    await removeMember(user("mu_owner"), ws, await addMember(ws, "mu_gone", "member"), 0)
    expect(await getActiveMembership(ws, "mu_gone")).toBeNull()
  })

  test("listMembers returns active memberships, oldest first", async () => {
    const ws = await newWorkspace()
    await addMember(ws, "mu_member", "member")
    await addMember(ws, "mu_old", "member", {status: "ended", endedReason: "left", endedAt: new Date()})
    await addMember(ws, "mu_dev", "developer")

    const members = await listMembers(ws)

    expect(members).toHaveLength(3)
    expect(members.every(member => member.status === "active")).toBe(true)
    expect(members.map(member => member.mentraUserId)).toEqual(["mu_owner", "mu_member", "mu_dev"])
    expect(await listMembers("ws_missing")).toEqual([])
  })

  test("listAllWorkspaces pages newest first by workspaceId cursor and includes deleted ones", async () => {
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push(await newWorkspace(user(`mu_o${i}`), `W${i}`))
    await deleteWorkspace(system, ids[1]!, {confirmName: "W1"})

    const page1 = await listAllWorkspaces({limit: 2})
    expect(page1.map(item => item.workspaceId)).toEqual([ids[4], ids[3]])
    const page2 = await listAllWorkspaces({limit: 2, before: page1[1]!.workspaceId})
    expect(page2.map(item => item.workspaceId)).toEqual([ids[2], ids[1]])
    expect(page2[1]!.status).toBe("deleted")
    const page3 = await listAllWorkspaces({limit: 2, before: page2[1]!.workspaceId})
    expect(page3.map(item => item.workspaceId)).toEqual([ids[0]])
    expect(await listAllWorkspaces({limit: 2, before: ids[0]})).toEqual([])
    await expectError(() => listAllWorkspaces({limit: 2, before: "ws_missing"}), "invalid_request", 400)
    // The page size is clamped: zero still returns one.
    expect(await listAllWorkspaces({limit: 0})).toHaveLength(1)
  })
})

describe("audit", () => {
  test("recordWorkspaceEvent issues strictly increasing ids even inside one millisecond", async () => {
    const ids = await withTransaction(async session => {
      const issued: string[] = []
      for (let i = 0; i < 50; i++) {
        issued.push(
          await recordWorkspaceEvent(session, {
            workspaceId: "ws_ids",
            action: "test.event",
            actor: {kind: "system"},
            target: {i},
            requestId: null,
          }),
        )
      }
      return issued
    })

    expect(ids).toHaveLength(50)
    expect(ids.every(id => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))).toBe(true)
    expect([...ids].sort()).toEqual(ids)
    expect(new Set(ids).size).toBe(50)
    const stored = await WorkspaceAuditEventModel.find({workspaceId: "ws_ids"}).sort({eventId: 1}).lean()
    expect(stored.map(row => row.eventId)).toEqual(ids)
    expect(stored.map(row => (row.target as {i: number}).i)).toEqual(Array.from({length: 50}, (_, i) => i))
    expect(stored[0]!.occurredAt).toBeInstanceOf(Date)
  })

  test("each event records the id of the request that caused it, unless the caller names one", async () => {
    const record = (requestId?: string | null) =>
      withTransaction(session =>
        recordWorkspaceEvent(session, {
          workspaceId: "ws_req",
          action: "test.request",
          actor: {kind: "system"},
          target: {},
          ...(requestId === undefined ? {} : {requestId}),
        }),
      )
    const outside = await record()
    const inside = await runWithRequestId("req_ctx", () => record())
    const explicit = await runWithRequestId("req_ctx", () => record("req_explicit"))
    const ws = await runWithRequestId("req_create", () => newWorkspace())
    await runWithRequestId("req_rename", () => renameWorkspace(user("mu_owner"), ws, "Acme Two", 0))

    const requestIdOf = async (eventId: string) => (await WorkspaceAuditEventModel.findOne({eventId}).lean())!.requestId
    expect(await requestIdOf(outside)).toBeNull()
    expect(await requestIdOf(inside)).toBe("req_ctx")
    expect(await requestIdOf(explicit)).toBe("req_explicit")
    expect((await listWorkspaceAudit(ws, {limit: 10})).map(event => [event.action, event.requestId])).toEqual([
      ["workspace.renamed", "req_rename"],
      ["workspace.created", "req_create"],
    ])
  })

  test("a rolled-back mutation leaves no audit event behind", async () => {
    const ws = await newWorkspace()
    const ownerId = await membershipIdOf(ws, "mu_owner")
    const events = await WorkspaceAuditEventModel.countDocuments({})

    await thrown(() => changeRole(user("mu_owner"), ws, ownerId, "admin", 0))
    await thrown(() =>
      withTransaction(async session => {
        await recordWorkspaceEvent(session, {
          workspaceId: ws,
          action: "test.rolled_back",
          actor: {kind: "system"},
          target: {},
        })
        throw new Error("abort")
      }),
    )

    expect(await WorkspaceAuditEventModel.countDocuments({})).toBe(events)
  })

  test("redactSecrets removes credential-looking keys at any depth and keeps everything else", () => {
    const when = new Date("2026-03-01T00:00:00Z")
    const snapshot = {
      invitationId: "winv_1",
      tokenHash: "deadbeefdeadbeef",
      token: "tok-value",
      clientSecret: "s3cr3t-value",
      PASSWORD: "hunter2",
      nested: {secret: "s3cr3t-value", note: "kept", deeper: {refreshToken: "rt", hashAlgorithm: "sha256", at: when}},
      list: [{token: "tok-value", id: "keep"}, "plain", 3, null],
      revokedCredentialIds: ["01ABC"],
      role: "admin",
      count: 0,
      flag: false,
      missing: null,
    }

    expect(redactSecrets(snapshot)).toEqual({
      invitationId: "winv_1",
      nested: {note: "kept", deeper: {at: when}},
      list: [{id: "keep"}, "plain", 3, null],
      revokedCredentialIds: ["01ABC"],
      role: "admin",
      count: 0,
      flag: false,
      missing: null,
    })
    // Dates survive as Dates, and non-objects pass through.
    expect((redactSecrets({at: when}) as {at: unknown}).at).toBeInstanceOf(Date)
    for (const value of [null, undefined, "text", 7, true]) expect(redactSecrets(value)).toBe(value)
    expect(redactSecrets([{hash: "x"}, {name: "n"}])).toEqual([{}, {name: "n"}])
    // The input is not modified.
    expect(snapshot.tokenHash).toBe("deadbeefdeadbeef")
    expect(snapshot.nested.secret).toBe("s3cr3t-value")
  })

  test("an event carrying secret material comes out redacted through redactSecrets", async () => {
    const ws = await newWorkspace()
    await runWithRequestId("req_1", () =>
      withTransaction(session =>
        recordWorkspaceEvent(session, {
          workspaceId: ws,
          action: "invitation.created",
          actor: {kind: "user", mentraUserId: "mu_owner", email: "mu_owner@example.test"},
          target: {
            invitationId: "winv_1",
            tokenHash: "deadbeefdeadbeef",
            nested: {secret: "s3cr3t-value", note: "kept"},
            list: [{token: "tok-value", id: "keep"}],
          },
          before: {tokenHash: "deadbeefdeadbeef"},
          after: {secret: "s3cr3t-value", role: "member"},
        }),
      ),
    )

    const [event] = await listWorkspaceAudit(ws, {limit: 1})
    expect(event).toMatchObject({action: "invitation.created", requestId: "req_1"})
    const shown = {
      target: redactSecrets(event!.target),
      before: redactSecrets(event!.before),
      after: redactSecrets(event!.after),
    }
    expect(shown).toEqual({
      target: {invitationId: "winv_1", nested: {note: "kept"}, list: [{id: "keep"}]},
      before: {},
      after: {role: "member"},
    })
    const serialized = JSON.stringify(shown)
    for (const secret of ["deadbeef", "s3cr3t", "tok-value", "tokenHash"]) expect(serialized).not.toContain(secret)
  })

  test("the service's own events never carry a credential-looking key", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")
    await seedCredential(ws, memberId)
    await changeRole(user("mu_owner"), ws, memberId, "developer", 0)
    await renameWorkspace(user("mu_owner"), ws, "Acme Two", 1)
    await removeMember(user("mu_owner"), ws, memberId, 2)
    await accounts("mu_recovered")
    await recoverOwnership(orgAdmin, ws, "mu_recovered")
    const leaverId = await addMember(ws, "mu_leaver", "developer")
    await seedCredential(ws, leaverId)
    await leaveWorkspace(user("mu_leaver"), ws)
    await deleteWorkspace(orgAdmin, ws, {confirmName: "Acme Two"})

    const events = await WorkspaceAuditEventModel.find({workspaceId: ws}).sort({eventId: 1}).lean()
    expect(events.map(event => event.action)).toEqual([
      "workspace.created",
      "membership.role_changed",
      "workspace.renamed",
      "membership.removed",
      "membership.ownership_recovered",
      "membership.left",
      "workspace.deleted",
    ])
    for (const event of events) {
      for (const snapshot of [event.target, event.before, event.after]) {
        expect(redactSecrets(snapshot ?? null)).toEqual(snapshot ?? null)
      }
    }
  })

  test("listWorkspaceAudit returns one workspace's events newest first and pages by the before cursor", async () => {
    const ws = await newWorkspace()
    const other = await newWorkspace(user("mu_other"), "Other")
    const memberId = await addMember(ws, "mu_member", "member")
    await changeRole(user("mu_owner"), ws, memberId, "developer", 0)
    await renameWorkspace(user("mu_owner"), ws, "Acme Two", 1)
    // An organization-level event belongs to no workspace's page.
    await withTransaction(session =>
      recordWorkspaceEvent(session, {
        workspaceId: null,
        action: "credential.revoked",
        actor: {kind: "service", service: "store"},
        target: {credentialId: "01ABC"},
      }),
    )

    const page1 = await listWorkspaceAudit(ws, {limit: 2})
    expect(page1.map(event => event.action)).toEqual(["workspace.renamed", "membership.role_changed"])
    const page2 = await listWorkspaceAudit(ws, {limit: 2, before: page1[1]!.eventId})
    expect(page2.map(event => event.action)).toEqual(["workspace.created"])
    expect(await listWorkspaceAudit(ws, {limit: 2, before: page2[0]!.eventId})).toEqual([])
    expect(page1.every(event => event.workspaceId === ws)).toBe(true)
    expect(page1[0]).not.toHaveProperty("_id")
    expect(page1[0]).not.toHaveProperty("__v")
    expect((await listWorkspaceAudit(other, {limit: 10})).map(event => event.action)).toEqual(["workspace.created"])
    expect(await listWorkspaceAudit("ws_missing", {limit: 10})).toEqual([])
  })

  test("listWorkspaceAudit walks a long trail page by page, newest first, skipping and repeating nothing", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")
    const roles = ["developer", "member", "developer", "member", "developer", "member"] as const
    for (const [i, role] of roles.entries()) await changeRole(user("mu_owner"), ws, memberId, role, i)
    const all = await WorkspaceAuditEventModel.find({workspaceId: ws}).sort({eventId: -1}).lean()
    expect(all).toHaveLength(roles.length + 1)

    const collected: string[] = []
    let before: string | undefined
    let pages = 0
    for (;;) {
      const page = await listWorkspaceAudit(ws, {limit: 3, ...(before ? {before} : {})})
      if (page.length === 0) break
      pages++
      expect(page.length).toBeLessThanOrEqual(3)
      collected.push(...page.map(event => event.eventId))
      before = page.at(-1)!.eventId
    }

    expect(pages).toBe(3) // 3 + 3 + 1
    expect(collected).toEqual(all.map(event => event.eventId))
    expect([...collected].sort().reverse()).toEqual(collected)
    expect(new Set(collected).size).toBe(collected.length)
    // The page size is clamped to at least one.
    expect(await listWorkspaceAudit(ws, {limit: 0})).toHaveLength(1)
    expect(await listWorkspaceAudit(ws, {limit: -4})).toHaveLength(1)
  })

  test("clampPageSize keeps page sizes between 1 and 500", () => {
    expect(clampPageSize(1)).toBe(1)
    expect(clampPageSize(50)).toBe(50)
    expect(clampPageSize(2.9)).toBe(2)
    expect(clampPageSize(500)).toBe(500)
    expect(clampPageSize(501)).toBe(500)
    expect(clampPageSize(1e9)).toBe(500)
    const notNumbers = ["abc", undefined] as unknown as number[]
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, ...notNumbers]) expect(clampPageSize(bad)).toBe(1)
  })
})

describe("an operator key as the actor", () => {
  /** An operator key actor holding `capabilities`, created by the Organization Admin `alex@example.test`. */
  function key(capabilities: Array<"organization.workspaces.administer" | "organization.credentials.manage">): Actor {
    return {
      kind: "operatorKey",
      credentialId: "01KEYKEYKEYKEYKEYKEYKEYKEY",
      name: "Sales tooling",
      createdByEmail: "alex@example.test",
      organizationCapabilities: capabilities,
    }
  }
  const administers = key(["organization.workspaces.administer"])
  const managesKeysOnly = key(["organization.credentials.manage"])

  test("acts as an Owner with organization.workspaces.administer, and as nobody without it", async () => {
    const ws = await newWorkspace()
    const memberId = await addMember(ws, "mu_member", "member")

    await expectError(() => renameWorkspace(managesKeysOnly, ws, "Nope", 0), "forbidden", 403)
    await expectError(() => changeRole(managesKeysOnly, ws, memberId, "admin", 0), "forbidden", 403)

    const renamed = await renameWorkspace(administers, ws, "Acme Two", 0)
    // Owner-only: a Member straight to Owner.
    await changeRole(administers, ws, memberId, "owner", renamed.authorizationRevision)
    expect((await getActiveMembership(ws, "mu_member"))!.role).toBe("owner")
    // The key is never a member.
    expect(await WorkspaceMembershipModel.countDocuments({workspaceId: ws, status: "active"})).toBe(2)
  })

  test("the audit log records the key's id and name, and the address of the person who created it", async () => {
    const ws = await newWorkspace()
    await renameWorkspace(administers, ws, "Acme Two", 0)
    const [event] = await listWorkspaceAudit(ws, {limit: 1})
    expect(event).toMatchObject({action: "workspace.renamed"})
    expect(event!.actor).toEqual({
      kind: "credential",
      credentialId: "01KEYKEYKEYKEYKEYKEYKEYKEY",
      credentialName: "Sales tooling",
      email: "alex@example.test",
    })
  })

  test("recovers ownership only with organization.workspaces.administer", async () => {
    await accounts("mu_heir")
    const ws = await newWorkspace()
    await expectError(() => recoverOwnership(managesKeysOnly, ws, "mu_heir"), "forbidden", 403)
    await recoverOwnership(administers, ws, "mu_heir")
    expect((await getActiveMembership(ws, "mu_heir"))!.role).toBe("owner")
  })

  test("creates a workspace for a person, who is its first Owner, only with organization.workspaces.administer", async () => {
    await accounts("mu_reseller")
    for (const refused of [managesKeysOnly, service, user("mu_owner")]) {
      await expectError(
        () => createWorkspaceForOwner(refused, {name: "Northwind", owner: {mentraUserId: "mu_reseller"}}),
        "forbidden",
        403,
      )
    }
    await expectError(
      () => createWorkspaceForOwner(administers, {name: "Northwind", owner: {mentraUserId: "mu_nobody"}}),
      "user_not_found",
      404,
    )
    expect(await WorkspaceModel.countDocuments({})).toBe(0)

    const created = await createWorkspaceForOwner(administers, {
      name: "Northwind",
      owner: {mentraUserId: "mu_reseller", email: "Owner@Reseller.test "},
    })
    expect(created).toMatchObject({name: "Northwind", status: "active", authorizationRevision: 0})
    expect(created.owner).toMatchObject({mentraUserId: "mu_reseller", email: "Owner@Reseller.test"})
    expect((await listWorkspacesForUser("mu_reseller")).map(item => [item.name, item.membership.role])).toEqual([
      ["Northwind", "owner"],
    ])
    // The system and an Organization Admin may too.
    for (const actor of [system, orgAdmin]) {
      expect((await createWorkspaceForOwner(actor, {name: "Another", owner: {mentraUserId: "mu_reseller"}})).name).toBe(
        "Another",
      )
    }
  })
})
