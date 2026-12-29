/**
 * @fileoverview Connected Microsoft directories, and what a sign-in from one
 * does.
 *
 * A person from directory `tid` signs in (the phone's exchange, or a website
 * through Core's sign-in server) only while `tid` is connected. Core then:
 *   1. finds or creates the account `(entra:<tid>, oid)`. After the person
 *      deleted their Mentra data, only a sign-in they made since creates one,
 *      never a phone's silent renewal (`company-account-deletion.service.ts`);
 *   2. records the sign-in (`signin_identities`: email, whether it is verified,
 *      name, source), as the sign-in server does for every source;
 *   3. makes them a member of the directory's workspace, if they aren't one
 *      already. Their empty automatic workspace, if they had one, gives way.
 *      Someone an Owner or Admin removed from that workspace isn't added back
 *      (`removal.service.ts`): they sign in, with no workspace, until they
 *      accept an invitation or are allowed back.
 *
 * There is no list of people: whoever the company's Microsoft lets sign in to
 * Mentra (all employees, or those it assigned when "Assignment required" is on)
 * is a member. Someone who leaves the company loses their Microsoft sign-in,
 * and with it the workspace within the hour (company sessions are not renewed
 * without a fresh Microsoft token, `session.service.ts`).
 */

import {createLogger} from "@mentra/cloud-shared"
import type {ClientSession} from "mongoose"
import {ulid} from "ulid"

import {withTransaction} from "../../connections/mongo.connection"
import {CompanyConnectionModel, type CompanyConnectionRow} from "../../models/company-connection.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {SigninIdentityModel} from "../../models/signin-identity.model"
import {UserModel} from "../../models/user.model"
import {recordSignIn} from "../oidc/interactions"
import {findOrCreateUser, getUserByKey, isDeletedAccount, isDeletedAccountId} from "../user.service"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {yieldAutomaticWorkspace} from "../workspaces/automatic-workspace.service"
import {bumpRevision, roleEntry, type Actor} from "../workspaces/workspace.service"
import {signedInBeforeDeletion} from "./company-account-deletion.service"
import {reownRemovals, wasRemoved} from "./removal.service"
import {displayAddress, MICROSOFT_SOURCE_ID, microsoftTenantId, type MicrosoftPerson} from "./tokens"

const logger = createLogger("core").child({service: "company-connections"})

/** The directory's connection, when it is connected; null otherwise. */
export async function connectedDirectory(tid: string): Promise<CompanyConnectionRow | null> {
  return CompanyConnectionModel.findOne({tid, status: "connected"}).lean<CompanyConnectionRow>()
}

/** The directories connected to a workspace. */
export async function connectionsOfWorkspace(workspaceId: string): Promise<CompanyConnectionRow[]> {
  return CompanyConnectionModel.find({workspaceId, status: "connected"}).sort({connectedAt: 1}).lean<CompanyConnectionRow[]>()
}

/** A directory that hasn't connected Mentra (or has disconnected): its people cannot sign in with Microsoft. */
export class DirectoryNotConnected extends Error {
  override name = "DirectoryNotConnected"
  constructor(readonly tid: string) {
    super("this organization hasn't set up Mentra yet")
  }
}

/** The account is deleted, or the person deleted it after the sign-in this token is from: it never signs in again. */
export class DeletedAccount extends Error {
  override name = "DeletedAccount"
}

/**
 * A Microsoft sign-in, after its token was checked: refuses a directory that isn't connected, then finds or creates
 * the person, records the sign-in and places them in the directory's workspace, unless they were removed from it.
 * Returns their mentraUserId, and the workspace they are in by it (null for someone removed from it).
 *
 * A phone's token may be a silent renewal, which looks the same as a sign-in except for its `auth_time`. A website's
 * sign-in is always one the person makes, and says so with `atWebsite`.
 */
export async function signInFromDirectory(
  person: MicrosoftPerson,
  {authTime = new Date(), atWebsite = false}: {authTime?: Date; atWebsite?: boolean} = {},
): Promise<{mentraUserId: string; workspaceId: string | null}> {
  const connection = await connectedDirectory(person.tid)
  if (!connection) throw new DirectoryNotConnected(person.tid)
  const tenantId = microsoftTenantId(person.tid)
  const existing = await getUserByKey({tenantId, tenantUserId: person.oid})
  if (!existing && !atWebsite && (await signedInBeforeDeletion(tenantId, person.oid, person.authTime))) {
    throw new DeletedAccount("the person deleted this account after they signed in: they have to sign in again")
  }
  // The account read above, not looked up again: one deleted in between would be made anew without the check.
  const user = existing ?? (await findOrCreateUser({tenantId, tenantUserId: person.oid}))
  if (isDeletedAccount(user)) throw new DeletedAccount("account is deleted")
  // A person who deleted their Mentra data has a new account now: what kept them out of a workspace still does.
  await reownRemovals(tenantId, person.oid, user.mentraUserId)
  await recordSignIn({
    mentraUserId: user.mentraUserId,
    tenantId,
    sourceId: MICROSOFT_SOURCE_ID,
    subject: person.oid,
    email: person.email ?? null,
    emailVerified: person.emailVerified,
    name: person.name ?? null,
    signInName: person.username,
    authTime,
  })
  // A deletion that landed since the account was read cleared this record before it was written: it goes again.
  if (await isDeletedAccountId(user.mentraUserId)) {
    await SigninIdentityModel.deleteOne({mentraUserId: user.mentraUserId})
    throw new DeletedAccount("account is deleted")
  }
  const placed = await placeInWorkspace({
    workspaceId: connection.workspaceId,
    mentraUserId: user.mentraUserId,
    // Display only: the Members list shows the verified email, or the sign-in name of someone without one.
    email: displayAddress(person),
    role: "member",
    unlessRemoved: {tenantId, tenantUserId: person.oid},
  })
  if (placed === "removed") {
    logger.info({mentraUserId: user.mentraUserId, workspaceId: connection.workspaceId}, "removed from the directory's workspace: not added back")
    return {mentraUserId: user.mentraUserId, workspaceId: null}
  }
  return {mentraUserId: user.mentraUserId, workspaceId: connection.workspaceId}
}

/** What `placeInWorkspace` did: added a membership, found one already, or added none for a person removed. */
export type Placement = "added" | "member" | "removed"

/**
 * Make `mentraUserId` a member of `workspaceId` with `role` if they are not an active member already, in its own
 * transaction (or the caller's). An existing membership keeps its role.
 *
 * With `unlessRemoved`, a person an admin removed from the workspace (`company_sign_in_removals`) is not added. The
 * record is read in the same transaction as the membership, from one snapshot, so a removal racing the sign-in is
 * either seen here or ends the membership this transaction found; adding one bumps the workspace's revision, as a
 * removal does, so the two also conflict on the workspace and the later one retries.
 */
export async function placeInWorkspace(
  args: {
    workspaceId: string
    mentraUserId: string
    email: string | null
    role: "member" | "owner"
    unlessRemoved?: {tenantId: string; tenantUserId: string}
  },
  session?: ClientSession,
): Promise<Placement> {
  const run = async (s: ClientSession): Promise<Placement> => {
    const workspace = await WorkspaceModel.findOne({workspaceId: args.workspaceId, status: "active"}).session(s).lean()
    if (!workspace) {
      logger.warn({workspaceId: args.workspaceId}, "a connected directory's workspace is gone")
      throw new DirectoryNotConnected("")
    }
    const {unlessRemoved} = args
    if (unlessRemoved && (await wasRemoved(unlessRemoved.tenantId, unlessRemoved.tenantUserId, args.workspaceId, s))) return "removed"
    const existing = await WorkspaceMembershipModel.findOne({
      workspaceId: args.workspaceId,
      mentraUserId: args.mentraUserId,
      status: "active",
    })
      .select({membershipId: 1, role: 1})
      .session(s)
      .lean()
    if (existing) return "member"
    // A deletion that lands during the sign-in: this writes the account's row, as the deletion's tombstone does, so
    // the two conflict and whichever is later sees the other. A deleted account never gets a membership.
    const live = await UserModel.updateOne(
      {mentraUserId: args.mentraUserId, supportTelemetryDeletedAt: null},
      {$inc: {__v: 1}},
      {session: s},
    )
    if (live.matchedCount === 0) throw new DeletedAccount("account is deleted")
    const actor: Actor = {kind: "system"}
    await yieldAutomaticWorkspace(s, actor, args.mentraUserId, {except: args.workspaceId})
    const updated = await bumpRevision(s, args.workspaceId, undefined)
    const now = new Date()
    const membershipId = `wm_${ulid()}`
    const email = args.email?.trim().toLowerCase() || null
    await WorkspaceMembershipModel.create(
      [
        {
          membershipId,
          workspaceId: args.workspaceId,
          mentraUserId: args.mentraUserId,
          email,
          role: args.role,
          roleHistory: [roleEntry(args.role, now, updated.authorizationRevision)],
          status: "active",
          startedAt: now,
        },
      ],
      {session: s},
    )
    await recordWorkspaceEvent(s, {
      workspaceId: args.workspaceId,
      action: "membership.added",
      actor: {kind: "system"},
      target: {membershipId, mentraUserId: args.mentraUserId, email},
      before: {role: null},
      after: {role: args.role, via: "company_sign_in"},
    })
    return "added"
  }
  if (session) return run(session)
  return withTransaction(run)
}
