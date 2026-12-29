/**
 * @fileoverview Keeping a company person who was removed, or who left, out of the workspace their company sign-in
 * adds them to.
 *
 * Company sign-in makes anyone from a connected directory a member of its workspace when they sign in
 * (`connection.service.ts`). So when an Owner or Admin removes such a person, Core records it
 * (`company_sign_in_removals`, keyed by `(entra:<tid>, oid)` and the workspace), and their next sign-in, on the
 * phone or a website, signs them in without adding them back. They land with no workspace, and the Mentra App
 * and the Portal tell them they were removed from it (`removalsOf`).
 *
 * Who counts: a removed member whose account is from a directory linked to the workspace, however they first
 * joined (by company sign-in or by an invitation), since company sign-in is what would add them back. Removing
 * anyone else (a Mentra account, or someone from another directory) records nothing: nothing adds them back.
 *
 * Someone who leaves by themselves is kept out the same way (`left`): their phone renews its sign-in every hour, which
 * would add them back within it. They're told they left, not that they were removed.
 *
 * The record goes when the person is back: they accept an invitation to the workspace, an Organization Admin
 * makes them its Owner (`clearRemoval`, in the transaction that adds the membership), or an Owner or Admin
 * allows them back from the Members page (`allowBack`), after which their next company sign-in adds them as
 * before. A person with no verified email can't accept an invitation, so for them Allow back is the way back.
 *
 * Deleting the person's Mentra data keeps their removals: they are the workspace's, and the account the person gets
 * if they sign in again takes them over (`reownRemovals`).
 *
 * Keeping someone out of Mentra entirely is the company's: they unassign or disable the person in Microsoft
 * Entra, and Microsoft stops signing them in.
 */

import type {RemovedMemberView} from "@mentra/workspace-contract"
import type {ClientSession} from "mongoose"
import {ulid} from "ulid"

import {withTransaction} from "../../connections/mongo.connection"
import {CompanyConnectionModel} from "../../models/company-connection.model"
import {CompanySignInRemovalModel, type CompanySignInRemovalRow} from "../../models/company-sign-in-removal.model"
import {UserModel} from "../../models/user.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {memberNames} from "../workspaces/member-names.service"
import {fail} from "../workspaces/workspace-error"
import {auditActor, requireMembershipManager, touchWorkspace, type Actor} from "../workspaces/workspace.service"
import {directoryOfTenant, microsoftTenantId} from "./tokens"

/** `membership.removed`'s `after` field saying the removal keeps the person from being added back. */
export const REMOVAL_BLOCKS_COMPANY_SIGN_IN = "companySignInBlocked"

/** The person's identity, when their account is from a Microsoft directory linked to `workspaceId`; else null. */
async function companyIdentityIn(
  session: ClientSession | null,
  workspaceId: string,
  mentraUserId: string | null | undefined,
): Promise<{tenantId: string; tenantUserId: string} | null> {
  if (typeof mentraUserId !== "string" || !mentraUserId) return null
  const user = await UserModel.findOne({mentraUserId}, {tenantId: 1, tenantUserId: 1}).session(session).lean()
  const tid = user ? directoryOfTenant(user.tenantId) : null
  if (!user || !tid) return null
  // Linked now or before (a directory that withdrew its approval adds its people again once it reconnects).
  const linked = await CompanyConnectionModel.exists({tid, workspaceId}).session(session)
  return linked ? {tenantId: user.tenantId, tenantUserId: user.tenantUserId} : null
}

/**
 * Record, in the transaction that ends the membership, that its person was removed from `workspaceId`, or `left` it,
 * when company sign-in would add them back (see the file header). Returns whether it did.
 */
export async function recordRemoval(
  session: ClientSession,
  args: {workspaceId: string; membershipId: string; mentraUserId: string | null | undefined; at: Date; left?: boolean},
): Promise<boolean> {
  const identity = await companyIdentityIn(session, args.workspaceId, args.mentraUserId)
  if (!identity) return false
  await CompanySignInRemovalModel.updateOne(
    {...identity, workspaceId: args.workspaceId},
    {
      $set: {mentraUserId: args.mentraUserId, membershipId: args.membershipId, removedAt: args.at, left: args.left === true},
      $setOnInsert: {removalId: `csr_${ulid()}`},
    },
    {upsert: true, session},
  )
  return true
}

/** Whether `(tenantId, tenantUserId)` was removed from `workspaceId` and not let back since, in `session` if given. */
export async function wasRemoved(
  tenantId: string,
  tenantUserId: string,
  workspaceId: string,
  session?: ClientSession,
): Promise<boolean> {
  return (await CompanySignInRemovalModel.exists({tenantId, tenantUserId, workspaceId}).session(session ?? null)) !== null
}

/** The person is back in `workspaceId` (an invitation accepted, ownership recovered): their removal goes. */
export async function clearRemoval(session: ClientSession, workspaceId: string, mentraUserId: string): Promise<void> {
  await CompanySignInRemovalModel.deleteMany({workspaceId, mentraUserId}, {session})
}

/**
 * The person's removals belong to the account they sign in with now. A removal is the workspace's decision about the
 * person, keyed by their identity in the directory, so it outlives the deletion of their Mentra data: the account
 * they get when they sign in again (`finishAccountDeletion`) takes the rows over, and stays out of those workspaces.
 */
export async function reownRemovals(tenantId: string, tenantUserId: string, mentraUserId: string): Promise<void> {
  await CompanySignInRemovalModel.updateMany({tenantId, tenantUserId, mentraUserId: {$ne: mentraUserId}}, {$set: {mentraUserId}})
}

/**
 * The workspaces the person was removed from, or left, and wasn't let back into, newest first, for telling them so:
 * "You were removed from <workspace>. Ask an admin to invite you back." Deleted workspaces are left out.
 */
export async function removalsOf(mentraUserId: string): Promise<Array<{workspaceId: string; name: string; removedAt: string; left: boolean}>> {
  const rows = await CompanySignInRemovalModel.find({mentraUserId}).sort({removedAt: -1}).lean<CompanySignInRemovalRow[]>()
  if (rows.length === 0) return []
  const workspaces = await WorkspaceModel.find({workspaceId: {$in: rows.map(row => row.workspaceId)}, status: "active"}, {workspaceId: 1, name: 1}).lean()
  const names = new Map(workspaces.map(workspace => [workspace.workspaceId, workspace.name]))
  return rows.flatMap(row => {
    const name = names.get(row.workspaceId)
    return name === undefined ? [] : [{workspaceId: row.workspaceId, name, removedAt: row.removedAt.toISOString(), left: row.left === true}]
  })
}

/** The workspace's company people who were removed or left, newest first, each named as the Members list named them. */
export async function listRemovedMembers(workspaceId: string): Promise<RemovedMemberView[]> {
  const rows = await CompanySignInRemovalModel.find({workspaceId}).sort({removedAt: -1}).lean<CompanySignInRemovalRow[]>()
  if (rows.length === 0) return []
  const memberships = await WorkspaceMembershipModel.find({membershipId: {$in: rows.map(row => row.membershipId)}}, {membershipId: 1, email: 1}).lean()
  const emails = new Map(memberships.map(membership => [membership.membershipId, membership.email ?? null]))
  const names = await memberNames(rows.map(row => row.mentraUserId))
  return rows.map(row => ({
    removalId: row.removalId,
    mentraUserId: row.mentraUserId,
    email: emails.get(row.membershipId) ?? null,
    name: names.get(row.mentraUserId) ?? null,
    removedAt: row.removedAt.toISOString(),
    left: row.left === true,
  }))
}

/**
 * Allow a removed company person back: their removal goes, and their next company sign-in adds them as a member
 * again. An Owner's or Admin's (`requireMembershipManager`), recorded as `company_sign_in.allowed_back`.
 */
export async function allowBack(actor: Actor, workspaceId: string, removalId: string): Promise<void> {
  await withTransaction(async session => {
    await requireMembershipManager(session, actor, workspaceId)
    const removal = await CompanySignInRemovalModel.findOne({removalId, workspaceId}).session(session).lean<CompanySignInRemovalRow>()
    if (!removal) fail("not_found", "this person isn't on the removed list")
    // Conflicts with a concurrent change to the workspace, its deletion included.
    await touchWorkspace(session, workspaceId)
    await CompanySignInRemovalModel.deleteOne({removalId}, {session})
    const membership = await WorkspaceMembershipModel.findOne({membershipId: removal.membershipId}, {email: 1}).session(session).lean()
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "company_sign_in.allowed_back",
      actor: auditActor(actor),
      target: {membershipId: removal.membershipId, mentraUserId: removal.mentraUserId, email: membership?.email ?? null},
      before: {removedAt: removal.removedAt.toISOString()},
      after: {},
    })
  })
}

/**
 * The members of `workspaceId` whose accounts are from a directory linked to it: the people company sign-in adds,
 * whom removing keeps out. For `MemberView.companySignIn`.
 */
export async function companySignInMembers(workspaceId: string, mentraUserIds: Array<string | null | undefined>): Promise<Set<string>> {
  const ids = mentraUserIds.filter((id): id is string => typeof id === "string" && id.length > 0)
  if (ids.length === 0) return new Set()
  const tenants = (await CompanyConnectionModel.find({workspaceId}, {tid: 1}).lean()).map(connection => microsoftTenantId(connection.tid))
  if (tenants.length === 0) return new Set()
  const users = await UserModel.find({mentraUserId: {$in: ids}, tenantId: {$in: tenants}}, {mentraUserId: 1}).lean()
  return new Set(users.map(user => user.mentraUserId))
}
