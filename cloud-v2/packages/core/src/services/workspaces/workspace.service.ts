/**
 * @fileoverview Workspace lifecycle, memberships and role transitions.
 *
 * A workspace is a group of people with permissions inside this organization.
 * Every mutation here runs in one transaction and follows the same shape:
 *
 *  1. load the workspace (missing: `not_found`; deleted: `workspace_deleted`);
 *  2. compare `authorizationRevision` with the caller's `expectedRevision`
 *     (mismatch: `membership_changed`);
 *  3. resolve the actor's role (Organization Admins, operator keys holding
 *     `organization.workspaces.administer` and the system act as `owner`;
 *     service actors and other keys have none);
 *  4. check the role-transition rules (`forbidden`) and the last-owner guard
 *     (`last_owner`);
 *  5. write the change, bump `authorizationRevision` and record the audit event.
 *
 * Concurrency: every mutation writes the workspace document (the revision
 * bump), so two overlapping mutations of one workspace conflict on it. The
 * loser's transaction is retried by `withTransaction` and re-validates against
 * the winner's result, which is how two owners demoting each other, or leaving,
 * at the same time end with exactly one owner.
 *
 * Memberships are never deleted: ending one keeps the row as history, and a
 * later re-join is a new row with a new `membershipId`. Ending one releases the
 * license seats it holds in the same transaction (`license.service`), so a
 * rejoined member has none. Every write that starts
 * a membership or changes its role appends the role to its `roleHistory` in the
 * same update, stamped with the workspace revision that write produced.
 *
 * Every membership event names the member in its target: `membershipId`,
 * `mentraUserId` and `email`, the display address the membership records (null
 * when it records none), so the audit log can say whose membership it was.
 */

import {
  blockedByRequiredMicrosoft,
  disconnectDirectoriesIn,
  endDirectorySessions,
  signedInWithWorkspaceDirectory,
} from "../microsoft/company-sign-in.service"
import {isDirectoryId} from "../microsoft/app"
import {directoryOfTenant} from "../microsoft/tokens"
import {clearRemoval, recordRemoval, REMOVAL_BLOCKS_COMPANY_SIGN_IN} from "../microsoft/removal.service"
import {
  canChangeRole,
  capabilitiesForRole,
  describeDeletionHolds,
  MEMBER_POLICY_CHANGED_ACTION,
  MEMBER_POLICY_KEYS,
  memberPolicyOf,
  roleAtLeast,
  WORKSPACE_ROLES,
  type OrganizationCapability,
  type OrganizationWorkspaceCreated,
  type OrganizationWorkspaceListItem,
  type PrincipalResponse,
  type WorkspaceMemberPolicy,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "@mentra/workspace-contract"
import type {ClientSession} from "mongoose"
import {ulid} from "ulid"
import {withTransaction} from "../../connections/mongo.connection"
import {AccessCredentialModel} from "../../models/access-credential.model"
import {CompanyConnectionModel} from "../../models/company-connection.model"
import {SigninIdentityModel} from "../../models/signin-identity.model"
import {UserModel} from "../../models/user.model"
import {WorkspaceInvitationModel} from "../../models/workspace-invitation.model"
import {
  WorkspaceMembershipModel,
  type WorkspaceMembershipEndedReason,
  type WorkspaceMembershipRow,
} from "../../models/workspace-membership.model"
import {legacyIdentityClaims} from "../../models/legacy-browser-identity.model"
import {WorkspaceModel, type WorkspaceRow} from "../../models/workspace.model"
import {endLicensesForOwner, releaseSeatsForMembership, seatReleaseReasonFor} from "../licenses/license.service"
import {clearAssignedPackages} from "./assigned-packages.service"
import {isDeletedAccountId} from "../user.service"
import {yieldAutomaticWorkspace} from "./automatic-workspace.service"
import {pickManaging} from "./managing-workspace.service"
import {deletionHoldsOf, replaceableWorkspaces, workspacesHoldingNothing} from "./workspace-holdings"
import {clampPageSize, recordWorkspaceEvent, type WorkspaceAuditEventInput} from "./audit.service"
import {workspaceCreationPolicy} from "./organization"
import {fail, WorkspaceError, type WorkspaceErrorCode} from "./workspace-error"

/** The longest a workspace name may be. */
export const WORKSPACE_NAME_MAX_LENGTH = 80

/**
 * Who is acting. For a user, `emailVerified` says whether the identity provider
 * verified `email`; anything that matches on the address (accepting an
 * invitation, the invitations addressed to them) requires it. `directoryId` is
 * the connected Microsoft directory the person signed in with, when their
 * account is `(entra:<tid>, oid)`: the directory vouches for who they are, so
 * where Core needs a person it can answer for rather than an address
 * (`identityVouched`: creating a workspace, inviting), it does as well as a
 * verified email. It never stands in for one where Core matches on the address.
 *
 * An operator key (`operatorKey`) acts for the organization with the
 * capabilities it holds now (`organizationCapabilities`): holding
 * `organization.workspaces.administer` it acts as an Owner in every workspace,
 * as an Organization Admin does. It is never a member of anything, and never
 * creates a credential. `name` and `createdByEmail` (the person who created the
 * key) are recorded with what it does, so the audit log names both.
 */
export type Actor =
  | {
      kind: "user"
      mentraUserId: string
      email: string | null
      emailVerified: boolean
      isOrganizationAdmin: boolean
      /** The person's connected Microsoft directory (`tid`), when they signed in with one; absent otherwise. */
      directoryId?: string | null
    }
  | {kind: "system"}
  | {kind: "service"; service: string; email: string | null}
  | {
      kind: "operatorKey"
      credentialId: string
      name: string
      createdByEmail: string | null
      organizationCapabilities: readonly OrganizationCapability[]
    }

export type MembershipRow = WorkspaceMembershipRow

/**
 * Whether Core can answer for who `actor` is without an address to match: their identity provider verified
 * their email, or they signed in with a connected company directory (`directoryId`), which identifies them by
 * `(entra:<tid>, oid)` whether or not Microsoft sends an email (an account without a mailbox has none).
 */
export function identityVouched(actor: Actor & {kind: "user"}): boolean {
  return actor.emailVerified === true || isDirectoryId(actor.directoryId)
}

export {WorkspaceError, type WorkspaceErrorCode}

// --- Reads -----------------------------------------------------------------

/** The workspace in any status (a deleted one reports `status: "deleted"`), or null. */
export async function getWorkspace(workspaceId: string): Promise<WorkspaceSummary | null> {
  const row = await WorkspaceModel.findOne({workspaceId}).lean()
  return row ? toSummary(row) : null
}

/**
 * The workspaces a person belongs to, oldest first. Deleted workspaces are left out. Each says whether it
 * is `replaceable`: the person's own automatic workspace, which they own, while it holds nothing
 * (`replaceableWorkspaces`). That is asked only about such workspaces, all of them at once, so a person
 * with none asks nothing more. A caller that does not use it passes `{replaceable: false}`: nothing is
 * asked, and the items carry no `replaceable`. Each also says whether it `managesDevice`
 * (`managing-workspace.service`), from the rows already read.
 */
export async function listWorkspacesForUser(
  mentraUserId: string,
  opts: {replaceable?: boolean} = {},
): Promise<PrincipalResponse["workspaces"]> {
  // A missing id must not become a `null` filter.
  if (!isId(mentraUserId)) return []
  const memberships = await WorkspaceMembershipModel.find({mentraUserId, status: "active"}).lean()
  if (memberships.length === 0) return []
  const byWorkspace = new Map(memberships.map(row => [row.workspaceId, row]))
  const listed = await WorkspaceModel.find({workspaceId: {$in: [...byWorkspace.keys()]}, status: "active"})
    .sort({_id: 1})
    .lean()
  // A workspace that requires its Microsoft sign-in refuses this account (`blockedByRequiredMicrosoft`), so it isn't offered.
  const refused = new Set<string>()
  for (const workspace of listed) {
    if (workspace.requireMicrosoftSignIn !== true || byWorkspace.get(workspace.workspaceId)!.role === "owner") continue
    if (!(await signedInWithWorkspaceDirectory(workspace.workspaceId, mentraUserId))) refused.add(workspace.workspaceId)
  }
  const workspaces = listed.filter(workspace => !refused.has(workspace.workspaceId))
  const ownAutomatic = workspaces
    .filter(workspace => workspace.automatic === true && byWorkspace.get(workspace.workspaceId)!.role === "owner")
    .map(workspace => workspace.workspaceId)
  const askReplaceable = opts.replaceable !== false
  const replaceable =
    askReplaceable && ownAutomatic.length > 0 ? await replaceableWorkspaces(mentraUserId, ownAutomatic) : new Set()
  const managing = pickManaging(
    mentraUserId,
    workspaces.map(workspace => ({membership: byWorkspace.get(workspace.workspaceId)!, workspace})),
  )?.workspace.workspaceId
  return workspaces.map(workspace => {
    const membership = byWorkspace.get(workspace.workspaceId)!
    const role = membership.role as WorkspaceRole
    return {
      ...toSummary(workspace),
      membership: {membershipId: membership.membershipId, role},
      capabilities: [...capabilitiesForRole(role)],
      ...(askReplaceable ? {replaceable: replaceable.has(workspace.workspaceId)} : {}),
      managesDevice: workspace.workspaceId === managing,
    }
  })
}

/**
 * Every workspace in the organization, deleted ones included (their summary
 * carries `status`), newest first. `before` is the `workspaceId` of the last
 * item of the previous page. Each says how many live Owners it has (`owners`,
 * `countActiveOwners`'s count; 0 for a deleted workspace, whose memberships ended), so an
 * administrator sees the one that has none: made for an Owner whose invitation is still pending
 * or has expired, or left by its last Owner's account being deleted.
 */
export async function listAllWorkspaces(opts: {
  limit: number
  before?: string
  /** Search text (trimmed; at most {@link WORKSPACE_SEARCH_MAX_LENGTH}): see {@link workspaceSearchFilter}. */
  query?: string
  /** With `query`, also match the workspaces whose members or pending invitations have an email containing it. */
  searchEmails?: boolean
}): Promise<OrganizationWorkspaceListItem[]> {
  const filter: Record<string, unknown> = {}
  const query = opts.query?.trim() ?? ""
  if (query) {
    const search = await workspaceSearchFilter(query, opts.searchEmails === true)
    if (!search) return []
    Object.assign(filter, search)
  }
  if (opts.before) {
    const cursor = await WorkspaceModel.findOne({workspaceId: opts.before}).select({_id: 1}).lean()
    if (!cursor) fail("invalid_request", "unknown pagination cursor")
    filter._id = {$lt: cursor._id}
  }
  const rows = await WorkspaceModel.find(filter).sort({_id: -1}).limit(clampPageSize(opts.limit)).lean()
  const owners = await countActiveOwnersOf(rows.map(row => row.workspaceId))
  return rows.map(row => ({...toSummary(row), owners: owners.get(row.workspaceId) ?? 0}))
}

/** The longest search text the organization's workspace list takes. */
export const WORKSPACE_SEARCH_MAX_LENGTH = 100

/**
 * The filter for the workspaces `query` finds, case-insensitively: those whose name contains it or whose id is it;
 * with `searchEmails`, also those with an active member or a pending invitation whose email contains it, so a
 * customer's workspace is found by its owner's address, invited or joined. Null when nothing can match.
 */
async function workspaceSearchFilter(query: string, searchEmails: boolean): Promise<Record<string, unknown> | null> {
  const contains = {$regex: query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i"}
  const either: Array<Record<string, unknown>> = [{name: contains}, {workspaceId: query}]
  if (searchEmails) {
    const [members, invited] = await Promise.all([
      WorkspaceMembershipModel.distinct("workspaceId", {status: "active", email: contains}),
      WorkspaceInvitationModel.distinct("workspaceId", {status: "pending", email: contains}),
    ])
    const ids = [...new Set([...members, ...invited].filter((id): id is string => typeof id === "string"))]
    if (ids.length > 0) either.push({workspaceId: {$in: ids}})
  }
  return {$or: either}
}

export async function getActiveMembership(workspaceId: string, mentraUserId: string): Promise<MembershipRow | null> {
  if (!isId(mentraUserId)) return null
  return WorkspaceMembershipModel.findOne({workspaceId, mentraUserId, status: "active"}).lean<MembershipRow>()
}

/** Active memberships, oldest first, imported ones still waiting for their person's first sign-in included. */
export async function listMembers(workspaceId: string): Promise<MembershipRow[]> {
  return WorkspaceMembershipModel.find({workspaceId, status: "active"})
    .sort({startedAt: 1, _id: 1})
    .lean<MembershipRow[]>()
}

/**
 * Which of `legacyUserIds` (the Store's former user ids that imported memberships wait under) a person
 * can still take up memberships for: their legacy identity is not claimed yet, or is claimed by an
 * account that is not deleted (it takes up what waits at its next sign-in). Without an identity, or
 * claimed by a deleted account, nobody ever will.
 */
export async function claimableLegacyUserIds(legacyUserIds: string[], session?: ClientSession): Promise<Set<string>> {
  const identities = await legacyIdentityClaims(legacyUserIds, session)
  const claimants = identities.flatMap(identity => (isId(identity.claimedBy) ? [identity.claimedBy] : []))
  const deleted = new Set(
    claimants.length
      ? (
          await UserModel.find({mentraUserId: {$in: claimants}, supportTelemetryDeletedAt: {$ne: null}})
            .select({_id: 0, mentraUserId: 1})
            .session(session ?? null)
            .lean<Array<{mentraUserId: string}>>()
        ).map(user => user.mentraUserId)
      : [],
  )
  return new Set(
    identities
      .filter(identity => !isId(identity.claimedBy) || !deleted.has(identity.claimedBy))
      .map(identity => identity.legacyUserId),
  )
}

/**
 * The workspace's active owners who can still act: a deleted account's owner membership never
 * counts (its deletion ends it, and Core finishes an interrupted deletion itself), and neither does one
 * from a Microsoft directory that isn't connected to a workspace, whose people can't sign in, so the
 * last-owner guard cannot rest on an owner nobody can sign in as. An imported owner membership still waiting
 * for its person counts while it can still be taken up (`claimableLegacyUserIds`); otherwise (no
 * identity was exported, the export removed it because the address is no longer verified, or the
 * account that claimed it is deleted) nobody ever will, so it does not count.
 */
export async function countActiveOwners(workspaceId: string, session?: ClientSession): Promise<number> {
  return (await countActiveOwnersOf([workspaceId], session)).get(workspaceId) ?? 0
}

/**
 * {@link countActiveOwners} for several workspaces at once: each id's count of live Owners, 0 for one that has none
 * (or that does not exist).
 */
export async function countActiveOwnersOf(
  workspaceIds: readonly string[],
  session?: ClientSession,
): Promise<Map<string, number>> {
  const counts = new Map(workspaceIds.map(workspaceId => [workspaceId, 0]))
  for (const owner of await activeOwnersOf(workspaceIds, session)) {
    counts.set(owner.workspaceId, (counts.get(owner.workspaceId) ?? 0) + 1)
  }
  return counts
}

/** An Owner {@link countActiveOwners} counts. */
export interface ActiveOwner {
  workspaceId: string
  membershipId: string
  /** The tenant they sign in with; null for an imported Owner who has never signed in. */
  tenantId: string | null
}

/** The Owners {@link countActiveOwnersOf} counts, in four reads at most whatever the number of workspaces. */
export async function activeOwnersOf(workspaceIds: readonly string[], session?: ClientSession): Promise<ActiveOwner[]> {
  if (workspaceIds.length === 0) return []
  const owners = await WorkspaceMembershipModel.find({workspaceId: {$in: [...workspaceIds]}, role: "owner", status: "active"})
    .select({_id: 0, workspaceId: 1, membershipId: 1, mentraUserId: 1, pendingWorkosUserId: 1})
    .session(session ?? null)
    .lean<Array<{workspaceId: string; membershipId: string; mentraUserId?: string | null; pendingWorkosUserId?: string | null}>>()
  const userIds = [...new Set(owners.flatMap(owner => (isId(owner.mentraUserId) ? [owner.mentraUserId] : [])))]
  const waitingFor = owners.flatMap(owner =>
    !isId(owner.mentraUserId) && isId(owner.pendingWorkosUserId) ? [owner.pendingWorkosUserId] : [],
  )
  const users = new Map(
    userIds.length
      ? (
          await UserModel.find({mentraUserId: {$in: userIds}})
            .select({_id: 0, mentraUserId: 1, tenantId: 1, supportTelemetryDeletedAt: 1})
            .session(session ?? null)
            .lean<Array<{mentraUserId: string; tenantId: string; supportTelemetryDeletedAt?: Date | null}>>()
        ).map(user => [user.mentraUserId, user])
      : [],
  )
  const directories = [...new Set([...users.values()].flatMap(user => directoryOfTenant(user.tenantId) ?? []))]
  const connected = new Set<string>(
    directories.length
      ? await CompanyConnectionModel.distinct("tid", {tid: {$in: directories}, status: "connected"}).session(session ?? null)
      : [],
  )
  const claimable = await claimableLegacyUserIds(waitingFor, session)
  return owners.flatMap<ActiveOwner>(({workspaceId, membershipId, mentraUserId, pendingWorkosUserId}) => {
    if (!isId(mentraUserId)) {
      return isId(pendingWorkosUserId) && claimable.has(pendingWorkosUserId) ? [{workspaceId, membershipId, tenantId: null}] : []
    }
    const user = users.get(mentraUserId)
    if (!user) return [{workspaceId, membershipId, tenantId: null}]
    if (user.supportTelemetryDeletedAt) return []
    const directory = directoryOfTenant(user.tenantId)
    return directory && !connected.has(directory) ? [] : [{workspaceId, membershipId, tenantId: user.tenantId}]
  })
}

// --- Lifecycle -------------------------------------------------------------

/**
 * Create a workspace; the creator becomes its owner. The creator's email must be
 * verified, or they signed in with a connected company directory (`identityVouched`;
 * `email_unverified` otherwise): a workspace's name goes out in its invitation
 * emails, so only someone the identity provider vouches for may make one.
 * A deleted account is no principal; should one reach here it is refused
 * (`account_deleted`).
 *
 * `CLOUD_CORE_WORKSPACE_CREATION` (`workspaceCreationPolicy`) is `open` (default)
 * or `organization-admins`.
 */
export async function createWorkspace(actor: Actor & {kind: "user"}, input: {name: string}): Promise<WorkspaceSummary> {
  // An actor with no usable id would own a workspace nobody can ever be matched to.
  if (actor?.kind !== "user" || !isId(actor.mentraUserId)) fail("forbidden", "a signed-in user is required")
  // An unverified email is refused before a bad name, and a bad name before the creation policy.
  // `assertMayCreateWorkspace` checks the email again; this one only keeps that order.
  if (!identityVouched(actor)) {
    fail("email_unverified", "verify your email address before creating a workspace")
  }
  const name = validateName(input?.name)
  assertMayCreateWorkspace(actor)
  return withTransaction(async session => {
    await refuseDeletedAccount(session, actor.mentraUserId)
    return (await insertWorkspace(session, actor, {name, automatic: false})).workspace
  })
}

/**
 * Who may create a workspace: a person whose email is verified or who signed in with a connected company
 * directory (`identityVouched`; `email_unverified` otherwise), and under
 * `CLOUD_CORE_WORKSPACE_CREATION=organization-admins` only an Organization Admin (`forbidden`).
 */
export function assertMayCreateWorkspace(actor: Actor & {kind: "user"}): void {
  if (!identityVouched(actor)) {
    fail("email_unverified", "verify your email address before creating a workspace")
  }
  if (workspaceCreationPolicy() === "organization-admins" && !actor.isOrganizationAdmin) {
    fail("forbidden", "only organization admins can create workspaces")
  }
}

/**
 * Insert a workspace with `actor` as its Owner, inside the caller's transaction, and record
 * `workspace.created`. `automatic` marks a person's automatic workspace (`automatic-workspace.service`), and
 * its event's `after` says so; any other workspace has no such field. The caller has already checked who
 * may create one (`assertMayCreateWorkspace`) and refused a deleted account. The Owner's membership records
 * `ownerEmail` as its display address when given, else `ownerDisplayAddress(actor)`: never an unverified address.
 */
export async function insertWorkspace(
  session: ClientSession,
  actor: Actor & {kind: "user"},
  input: {name: string; automatic: boolean; ownerEmail?: string | null},
): Promise<{workspace: WorkspaceSummary; membership: {membershipId: string; role: "owner"}}> {
  const {workspace, membershipId} = await insertOwnedWorkspace(session, actor, {
    name: input.name,
    automatic: input.automatic,
    owner: {
      mentraUserId: actor.mentraUserId,
      email: input.ownerEmail !== undefined ? input.ownerEmail : await ownerDisplayAddress(session, actor),
    },
  })
  return {workspace, membership: {membershipId, role: "owner"}}
}

/**
 * The address a person's own membership shows them by: their verified email; for someone who signed in with a
 * connected company directory and has none, the sign-in name it gave at their last sign-in
 * (`signin_identities.signInName`); otherwise none. Never an unverified email: whoever set it could name anyone.
 */
async function ownerDisplayAddress(session: ClientSession, actor: Actor & {kind: "user"}): Promise<string | null> {
  const verified = actor.emailVerified === true ? actor.email?.trim() : ""
  if (verified) return verified
  if (!isDirectoryId(actor.directoryId)) return null
  const identity = await SigninIdentityModel.findOne({mentraUserId: actor.mentraUserId}, {signInName: 1}).session(session).lean()
  return identity?.signInName?.trim().toLowerCase() || null
}

/**
 * Create a workspace for someone else: `input.owner` (by Core user id, with the address they were named by,
 * if any) becomes its first Owner, and `actor` is not a member of it. Organization administration only: an
 * Organization Admin, an operator key holding `organization.workspaces.administer`, or the system
 * (`forbidden` otherwise). The workspace is not anyone's automatic workspace, and the creation policy
 * (`CLOUD_CORE_WORKSPACE_CREATION`) does not apply: only organization administrators reach this.
 *
 * The owner must be a Core user whose account is not deleted (`user_not_found`), as `recoverOwnership`
 * requires. In the same transaction, the owner's own automatic workspace gives way when it holds nothing
 * (`yieldAutomaticWorkspace`), as it does whenever a person gains a workspace. `workspace.created` names
 * the owner in its target (`membershipId`, `mentraUserId`, `email`), so the audit log says whose it is.
 *
 * `owner: null` creates the workspace with no members, for a person who has no account yet: the caller
 * invites them as its Owner next (`createInvitation`, which an organization administrator may do in any
 * workspace), and acts as an Owner there until they accept. It answers `owner: null`, and
 * `workspace.created` names no membership. A workspace with no Owner is nothing new to Core (deleting the
 * last Owner's account leaves one), and nothing ends it: only its deletion does. The last-owner guard holds
 * from its first Owner on.
 */
export async function createWorkspaceForOwner(
  actor: Actor,
  input: {name: string; owner: {mentraUserId: string; email?: string | null} | null},
): Promise<OrganizationWorkspaceCreated> {
  if (!actsForOrganization(actor, "organization.workspaces.administer")) {
    fail("forbidden", "only an organization admin can create a workspace for someone else")
  }
  const name = validateName(input?.name)
  // Only an explicit null means no owner: a caller that lost the owner it meant to name is refused.
  if (input?.owner === null) {
    return withTransaction(async session => {
      const {workspace} = await insertOwnedWorkspace(session, actor, {name, automatic: false, owner: null})
      return {...workspace, owner: null}
    })
  }
  if (!isId(input?.owner?.mentraUserId)) fail("invalid_request", "owner is required")
  const owner = {mentraUserId: input.owner.mentraUserId.trim(), email: input.owner.email?.trim() || null}
  return withTransaction(async session => {
    if (!(await UserModel.exists({mentraUserId: owner.mentraUserId, supportTelemetryDeletedAt: null}).session(session))) {
      fail("user_not_found", "no such person")
    }
    const {workspace, membershipId} = await insertOwnedWorkspace(session, actor, {name, automatic: false, owner})
    // A person who gains a workspace here no longer needs an empty automatic one of their own.
    await yieldAutomaticWorkspace(session, actor, owner.mentraUserId, {except: workspace.workspaceId})
    return {...workspace, owner: {membershipId, ...owner}}
  })
}

/**
 * Insert a workspace whose first Owner is `input.owner`, inside the caller's transaction, and record
 * `workspace.created` for `actor`. When the owner is not the actor, the event's target names them too.
 * With `owner: null` it inserts no membership (`membershipId: null`), and the event names none: its target
 * is the workspace alone and its `after` carries no role.
 */
async function insertOwnedWorkspace(
  session: ClientSession,
  actor: Actor,
  input: {name: string; automatic: boolean; owner: {mentraUserId: string; email: string | null}},
): Promise<{workspace: WorkspaceSummary; membershipId: string}>
async function insertOwnedWorkspace(
  session: ClientSession,
  actor: Actor,
  input: {name: string; automatic: false; owner: null},
): Promise<{workspace: WorkspaceSummary; membershipId: null}>
async function insertOwnedWorkspace(
  session: ClientSession,
  actor: Actor,
  input: {name: string; automatic: boolean; owner: {mentraUserId: string; email: string | null} | null},
): Promise<{workspace: WorkspaceSummary; membershipId: string | null}> {
  const name = validateName(input.name)
  const {owner} = input
  const workspaceId = `ws_${ulid()}`
  const membershipId = owner ? `wm_${ulid()}` : null
  const now = new Date()
  const ownSelf = owner !== null && actor.kind === "user" && actor.mentraUserId === owner.mentraUserId
  await WorkspaceModel.create(
    [
      {
        workspaceId,
        name,
        status: "active",
        authorizationRevision: 0,
        // The person who made it; a key or the system is nobody's account.
        createdByMentraUserId: actor.kind === "user" ? actor.mentraUserId : null,
        ...(input.automatic ? {automatic: true} : {}),
      },
    ],
    {session},
  )
  if (owner) {
    await WorkspaceMembershipModel.create(
      [
        {
          membershipId,
          workspaceId,
          mentraUserId: owner.mentraUserId,
          email: owner.email,
          role: "owner",
          roleHistory: [roleEntry("owner", now, 0)],
          status: "active",
          startedAt: now,
        },
      ],
      {session},
    )
  }
  await recordWorkspaceEvent(session, {
    workspaceId,
    action: "workspace.created",
    actor: auditActor(actor),
    target: !owner
      ? {workspaceId}
      : ownSelf
        ? {workspaceId, membershipId}
        : {workspaceId, membershipId, mentraUserId: owner.mentraUserId, email: owner.email},
    after: {name, ...(owner ? {role: "owner"} : {}), ...(input.automatic ? {automatic: true} : {})},
  })
  return {workspace: {workspaceId, name, status: "active", authorizationRevision: 0}, membershipId}
}

export async function renameWorkspace(
  actor: Actor,
  workspaceId: string,
  name: string,
  expectedRevision: number,
): Promise<WorkspaceSummary> {
  const newName = validateName(name)
  return withTransaction(async session => {
    const workspace = await loadActiveWorkspace(session, workspaceId)
    assertRevision(workspace, expectedRevision)
    const role = await actingRole(session, actor, workspaceId)
    if (!role || !capabilitiesForRole(role).has("workspace.settings.manage")) {
      fail("forbidden", "renaming a workspace requires the admin role")
    }
    if (newName === workspace.name) return toSummary(workspace)

    const updated = await bumpRevision(session, workspaceId, expectedRevision, {name: newName})
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "workspace.renamed",
      actor: auditActor(actor),
      target: {workspaceId},
      before: {name: workspace.name},
      after: {name: newName},
    })
    return toSummary(updated)
  })
}

/** The workspace's member policy: everything is allowed until an Owner turns it off. */
export async function getMemberPolicy(workspaceId: string): Promise<WorkspaceMemberPolicy> {
  const row = await WorkspaceModel.findOne({workspaceId})
    .select({_id: 0, memberPolicy: 1})
    .lean<Pick<WorkspaceRow, "memberPolicy">>()
  return memberPolicyOf(row?.memberPolicy)
}

/**
 * Change the workspace's member policy: `changes` names the settings to set, and the rest stay. Only who holds
 * `workspace.memberPolicy.manage` may (an Owner, an Organization Admin, the system). It bumps the authorization
 * revision, since it changes what a member may do, and records `workspace.member_policy_changed` with the
 * settings that changed. Setting what is already so changes nothing.
 */
export async function setMemberPolicy(
  actor: Actor,
  workspaceId: string,
  changes: Partial<WorkspaceMemberPolicy>,
  expectedRevision: number,
): Promise<{summary: WorkspaceSummary; memberPolicy: WorkspaceMemberPolicy}> {
  return withTransaction(async session => {
    const workspace = await loadActiveWorkspace(session, workspaceId)
    assertRevision(workspace, expectedRevision)
    const role = await actingRole(session, actor, workspaceId)
    if (!role || !capabilitiesForRole(role).has("workspace.memberPolicy.manage")) {
      fail("forbidden", "changing what members may do requires the owner role")
    }
    const current = memberPolicyOf(workspace.memberPolicy)
    const changed = MEMBER_POLICY_KEYS.filter(key => changes[key] !== undefined && changes[key] !== current[key])
    if (changed.length === 0) return {summary: toSummary(workspace), memberPolicy: current}

    const next = {...current, ...Object.fromEntries(changed.map(key => [key, changes[key]]))} as WorkspaceMemberPolicy
    const updated = await bumpRevision(session, workspaceId, expectedRevision, {memberPolicy: next})
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: MEMBER_POLICY_CHANGED_ACTION,
      actor: auditActor(actor),
      target: {workspaceId},
      before: Object.fromEntries(changed.map(key => [key, current[key]])),
      after: Object.fromEntries(changed.map(key => [key, next[key]])),
    })
    return {summary: toSummary(updated), memberPolicy: next}
  })
}

/** Whether a member holding `role` is held by the workspace's member policy: whoever can change it is not. */
export function boundByMemberPolicy(role: WorkspaceRole): boolean {
  return !capabilitiesForRole(role).has("workspace.memberPolicy.manage")
}

/**
 * The workspace that keeps `actor` from joining another: one they are in, as a member its policy
 * binds, whose Owners don't let members join other workspaces. Null when none does. An Organization Admin
 * is never held.
 */
export async function workspaceRefusingOtherJoins(
  session: ClientSession | null,
  actor: Actor & {kind: "user"},
): Promise<string | null> {
  if (actor.isOrganizationAdmin || !isId(actor.mentraUserId)) return null
  const memberships = await WorkspaceMembershipModel.find({mentraUserId: actor.mentraUserId, status: "active"})
    .select({_id: 0, workspaceId: 1, role: 1})
    .session(session)
    .lean<Array<{workspaceId: string; role: string}>>()
  const bound = memberships.filter(row => boundByMemberPolicy(row.role as WorkspaceRole)).map(row => row.workspaceId)
  if (bound.length === 0) return null
  const refusing = await WorkspaceModel.findOne({
    workspaceId: {$in: bound},
    status: "active",
    "memberPolicy.membersMayJoinOthers": false,
  })
    .select({_id: 0, workspaceId: 1})
    .sort({_id: 1})
    .session(session)
    .lean<{workspaceId: string}>()
  return refusing?.workspaceId ?? null
}

/**
 * Delete a workspace after confirming its name. Deleting ends every membership,
 * revokes every credential and pending invitation, ends the workspace's licenses
 * and releases their seats (`endLicensesForOwner`), deletes the set of miniapps
 * it assigns through Fleet (`clearAssignedPackages`), disconnects its Microsoft
 * directories as Disconnect does (their people are signed out, and each may
 * connect to another workspace), bumps the authorization revision, and keeps
 * the workspace row (`status: "deleted"`) so audit history stays resolvable and
 * its id is never reused. It records `workspace.deleted`.
 *
 * Only an owner (an Organization Admin, the system) may, and not while any
 * service holds the workspace (`deletion-hold.service`): that is 409
 * `workspace_has_holds`, whoever asks, with the holds in the error's details and
 * what they mean in its message. The holds are checked after who may delete
 * (someone who may not learns nothing about them) and before the typed name.
 *
 * Core asks no other service at delete time: a service that needs a workspace
 * kept holds it beforehand. The Store holds a workspace while it owns a miniapp
 * that is not deleted, a draft included. Whatever else a service keeps for a deleted workspace is that
 * service's to handle; it learns of the deletion from the change feed.
 */
export async function deleteWorkspace(actor: Actor, workspaceId: string, opts: {confirmName: string}): Promise<void> {
  const directories = await withTransaction(async session => {
    const workspace = await assertCanDelete(session, actor, workspaceId, opts.confirmName)
    return deleteWorkspaceIn(session, workspace, actor)
  })
  await endDirectorySessions(workspaceId, directories)
}

/**
 * Every step of deleting `workspace` after the checks of who may and whether it should be, in the
 * caller's transaction: the workspace row becomes `deleted` (one revision bump, which serializes the
 * deletion with any other change there), its active memberships end (`workspace_deleted`), its keys and pending invitations are revoked, its licenses end and release their seats, its
 * assigned miniapps' set is deleted, its Microsoft directories are disconnected, and `workspace.deleted`
 * is recorded for `actor`. `after` is merged into that event's `after` (`{status: "deleted", ...after}`).
 * `deleteWorkspace` calls it after `assertCanDelete`; giving way to another workspace
 * (`yieldAutomaticWorkspace`) and leaving call it after finding the workspace holds nothing.
 *
 * Returns the directories it disconnected, for `endDirectorySessions` once the transaction commits. A workspace that
 * holds nothing has none (`workspacesHoldingNothing`).
 */
export async function deleteWorkspaceIn(
  session: ClientSession,
  workspace: Pick<WorkspaceRow, "workspaceId" | "name">,
  actor: Actor,
  after: Record<string, unknown> = {},
): Promise<string[]> {
  const {workspaceId} = workspace
  const now = new Date()
  await bumpRevision(session, workspaceId, undefined, {status: "deleted", deletedAt: now})
  await WorkspaceMembershipModel.updateMany(
    {workspaceId, status: "active"},
    {$set: {status: "ended", endedAt: now, endedReason: "workspace_deleted"}},
    {session},
  )
  await AccessCredentialModel.updateMany({workspaceId, revokedAt: null}, {$set: {revokedAt: now}}, {session})
  await WorkspaceInvitationModel.updateMany({workspaceId, status: "pending"}, {$set: {status: "revoked"}}, {session})
  await endLicensesForOwner(session, {type: "workspace", workspaceId}, "workspace_deleted", actor)
  await clearAssignedPackages(session, workspaceId)
  const directories = await disconnectDirectoriesIn(session, actor, workspaceId)
  await recordWorkspaceEvent(session, {
    workspaceId,
    action: "workspace.deleted",
    actor: auditActor(actor),
    target: {workspaceId},
    before: {name: workspace.name, status: "active"},
    after: {status: "deleted", ...after},
  })
  return directories
}

async function assertCanDelete(
  session: ClientSession,
  actor: Actor,
  workspaceId: string,
  confirmName: string,
): Promise<WorkspaceRow> {
  const workspace = await loadActiveWorkspace(session, workspaceId)
  const role = await actingRole(session, actor, workspaceId)
  if (role !== "owner") fail("forbidden", "only a workspace owner or an organization admin can delete a workspace")
  // A hold set concurrently writes this same document, so the delete's write conflicts with it and the
  // retried transaction sees the hold here.
  const holds = deletionHoldsOf(workspace)
  if (holds.length > 0) fail("workspace_has_holds", describeDeletionHolds(holds), {holds})
  if (confirmName !== workspace.name) fail("invalid_request", "confirmName does not match the workspace name")
  return workspace
}

// --- Memberships -----------------------------------------------------------

export async function changeRole(
  actor: Actor,
  workspaceId: string,
  membershipId: string,
  toRole: WorkspaceRole,
  expectedRevision: number,
): Promise<WorkspaceSummary> {
  if (!isWorkspaceRole(toRole)) fail("invalid_role", `role must be one of ${WORKSPACE_ROLES.join(", ")}`)
  return withTransaction(async session => {
    const workspace = await loadActiveWorkspace(session, workspaceId)
    assertRevision(workspace, expectedRevision)
    const actorRole = await requireMembershipManager(session, actor, workspaceId)
    const target = await loadActiveMembership(session, workspaceId, membershipId)
    const fromRole = target.role as WorkspaceRole
    if (!canChangeRole(actorRole, fromRole, toRole)) {
      fail("forbidden", `a ${actorRole} cannot change a ${fromRole} to ${toRole}`)
    }
    if (fromRole === toRole) return toSummary(workspace)
    if (fromRole === "owner") await assertNotLastOwner(session, workspaceId, target)

    const updated = await bumpRevision(session, workspaceId, expectedRevision)
    const changed = await WorkspaceMembershipModel.updateOne(
      {membershipId, workspaceId, status: "active", role: fromRole},
      {$set: {role: toRole}, $push: {roleHistory: roleEntry(toRole, new Date(), updated.authorizationRevision)}},
      {session},
    )
    if (changed.modifiedCount !== 1) fail("membership_changed")
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "membership.role_changed",
      actor: auditActor(actor),
      target: {membershipId, mentraUserId: target.mentraUserId ?? null, email: target.email ?? null},
      before: {role: fromRole},
      after: {role: toRole},
    })
    return toSummary(updated)
  })
}

export async function removeMember(
  actor: Actor,
  workspaceId: string,
  membershipId: string,
  expectedRevision: number,
): Promise<WorkspaceSummary> {
  return withTransaction(async session => {
    const workspace = await loadActiveWorkspace(session, workspaceId)
    assertRevision(workspace, expectedRevision)
    const actorRole = await requireMembershipManager(session, actor, workspaceId)
    const target = await loadActiveMembership(session, workspaceId, membershipId)
    const fromRole = target.role as WorkspaceRole
    if (!canChangeRole(actorRole, fromRole, null)) fail("forbidden", `a ${actorRole} cannot remove a ${fromRole}`)
    if (fromRole === "owner") await assertNotLastOwner(session, workspaceId, target)

    const updated = await bumpRevision(session, workspaceId, expectedRevision)
    // A company person's next sign-in would add them back: record that they were removed, which stops it.
    const blocked = await recordRemoval(session, {
      workspaceId,
      membershipId: target.membershipId,
      mentraUserId: target.mentraUserId,
      at: new Date(),
    })
    return endMembership(session, {
      workspace: updated,
      actor,
      membership: target,
      reason: "removed",
      action: "membership.removed",
      ...(blocked ? {after: {[REMOVAL_BLOCKS_COMPANY_SIGN_IN]: true}} : {}),
    })
  })
}

/**
 * The actor leaves a workspace they belong to. The last owner cannot, unless it is their own automatic workspace
 * holding nothing, which is deleted. A member the workspace's policy binds cannot while its Owners don't let
 * members leave (`leave_not_allowed`).
 *
 * Leaving lasts: a company person their sign-in would add back is kept out until they're invited or allowed back, as
 * when an admin removes them (`recordRemoval`).
 */
export async function leaveWorkspace(actor: Actor & {kind: "user"}, workspaceId: string): Promise<void> {
  await withTransaction(async session => {
    const workspace = await loadActiveWorkspace(session, workspaceId)
    const membership = isId(actor.mentraUserId)
      ? await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: actor.mentraUserId, status: "active"})
          .session(session)
          .lean<MembershipRow>()
      : null
    if (!membership) fail("not_found", "not a member of this workspace")
    if (
      !memberPolicyOf(workspace.memberPolicy).membersMayLeave &&
      !actor.isOrganizationAdmin &&
      boundByMemberPolicy(membership.role as WorkspaceRole)
    ) {
      fail("leave_not_allowed", "this workspace's owners don't let members leave. Ask an owner.")
    }
    if (membership.role === "owner") {
      // The person's own automatic workspace that holds nothing goes, as when they join another: the Mentra App
      // asks them to leave it before joining, and the last owner could otherwise never leave.
      if ((await workspacesHoldingNothing(session, actor.mentraUserId, [workspaceId])).has(workspaceId)) {
        await deleteWorkspaceIn(session, workspace, actor, {reason: "left"})
        return
      }
      await assertNotLastOwner(session, workspaceId, membership)
    }

    const updated = await bumpRevision(session, workspaceId, undefined)
    const blocked = await recordRemoval(session, {
      workspaceId,
      membershipId: membership.membershipId,
      mentraUserId: membership.mentraUserId,
      at: new Date(),
      left: true,
    })
    await endMembership(session, {
      workspace: updated,
      actor,
      membership,
      reason: "left",
      action: "membership.left",
      ...(blocked ? {after: {[REMOVAL_BLOCKS_COMPANY_SIGN_IN]: true}} : {}),
    })
  })
}

/**
 * Give `targetMentraUserId` the owner role, creating the membership if they
 * have none. Organization administration only (an Organization Admin, an
 * operator key holding `organization.workspaces.administer`, or the system):
 * this is how a workspace whose owners are all gone gets an owner again, and how
 * an organization administrator names a workspace's Owners. The target must be a Core user
 * whose account is not deleted (`user_not_found` otherwise): a deleted account
 * keeps its users row as a tombstone, and an owner nobody can sign in as would
 * still count for the last-owner guard.
 *
 * `opts.email` is the person's confirmed account address when the caller named
 * them by it: a new membership records it for display, and the audit event names
 * it (an existing membership keeps, and the event names, the address it has).
 */
export async function recoverOwnership(
  actor: Actor,
  workspaceId: string,
  targetMentraUserId: string,
  opts: {email?: string | null} = {},
): Promise<WorkspaceSummary> {
  if (!actsForOrganization(actor, "organization.workspaces.administer")) {
    fail("forbidden", "only an organization admin can recover workspace ownership")
  }
  if (!isId(targetMentraUserId)) fail("invalid_request", "targetMentraUserId is required")
  const target = targetMentraUserId.trim()
  return withTransaction(async session => {
    const workspace = await loadActiveWorkspace(session, workspaceId)
    if (!(await UserModel.exists({mentraUserId: target, supportTelemetryDeletedAt: null}).session(session))) {
      fail("user_not_found", "no such person")
    }
    const existing = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: target, status: "active"})
      .session(session)
      .lean<MembershipRow>()
    if (existing?.role === "owner") return toSummary(workspace)

    const updated = await bumpRevision(session, workspaceId, undefined)
    const now = new Date()
    const owner = roleEntry("owner", now, updated.authorizationRevision)
    const email = existing ? (existing.email ?? null) : opts.email?.trim() || null
    let membershipId: string
    if (existing) {
      membershipId = existing.membershipId
      await WorkspaceMembershipModel.updateOne(
        {membershipId, status: "active"},
        {$set: {role: "owner"}, $push: {roleHistory: owner}},
        {session},
      )
    } else {
      // A person who gains a workspace here no longer needs an empty automatic one of their own.
      await yieldAutomaticWorkspace(session, actor, target, {except: workspaceId})
      // Back in the workspace: a removal that kept their company sign-in from adding them goes.
      await clearRemoval(session, workspaceId, target)
      membershipId = `wm_${ulid()}`
      await WorkspaceMembershipModel.create(
        [
          {
            membershipId,
            workspaceId,
            mentraUserId: target,
            email,
            role: "owner",
            roleHistory: [owner],
            status: "active",
            startedAt: now,
          },
        ],
        {session},
      )
    }
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "membership.ownership_recovered",
      actor: auditActor(actor),
      target: {membershipId, mentraUserId: target, email},
      before: {role: existing ? existing.role : null},
      after: {role: "owner"},
    })
    return toSummary(updated)
  })
}

// --- Helpers ---------------------------------------------------------------
// The exported ones (`isId`, `isWorkspaceRole`, `validateName`, `loadActiveWorkspace`, `actingRole`,
// `requireMembershipManager`, `bumpRevision`, `touchWorkspace`, `endMembership`, `auditActor`) are shared
// with `invitation.service`, `credential.service`, `account-deletion.service` and `license.service`, which
// follow the same mutation shape.

function toSummary(
  row: Pick<WorkspaceRow, "workspaceId" | "name" | "status" | "authorizationRevision">,
): WorkspaceSummary {
  return {
    workspaceId: row.workspaceId,
    name: row.name,
    status: row.status as WorkspaceSummary["status"],
    authorizationRevision: row.authorizationRevision ?? 0,
  }
}

/**
 * A `roleHistory` entry: `role`, held from `from`, granted by the write that took the workspace to
 * `authorizationRevision`. The entry lasts until the next one starts or the membership ends.
 */
export function roleEntry(
  role: WorkspaceRole,
  from: Date,
  authorizationRevision: number,
): {role: WorkspaceRole; from: Date; authorizationRevision: number} {
  return {role, from, authorizationRevision}
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return typeof value === "string" && (WORKSPACE_ROLES as readonly string[]).includes(value)
}

export function validateName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : ""
  if (trimmed.length < 1 || trimmed.length > WORKSPACE_NAME_MAX_LENGTH) {
    fail("invalid_request", `name must be 1-${WORKSPACE_NAME_MAX_LENGTH} characters`)
  }
  // Names go into invitation emails' subjects and bodies: no line breaks or other control characters.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) fail("invalid_request", "name must not contain control characters")
  return trimmed
}

export async function loadActiveWorkspace(session: ClientSession | null, workspaceId: string): Promise<WorkspaceRow> {
  const workspace = await WorkspaceModel.findOne({workspaceId}).session(session).lean<WorkspaceRow>()
  if (!workspace) fail("not_found", "workspace not found")
  if (workspace.status !== "active") fail("workspace_deleted", "workspace has been deleted")
  return workspace
}

async function loadActiveMembership(
  session: ClientSession,
  workspaceId: string,
  membershipId: string,
): Promise<MembershipRow> {
  const membership = await WorkspaceMembershipModel.findOne({membershipId, workspaceId, status: "active"})
    .session(session)
    .lean<MembershipRow>()
  if (!membership) fail("not_found", "membership not found")
  return membership
}

function assertRevision(workspace: WorkspaceRow, expectedRevision: number): void {
  if ((workspace.authorizationRevision ?? 0) !== expectedRevision) {
    fail("membership_changed", "the workspace's members or roles changed; reload and try again")
  }
}

/**
 * Whether `actor` may do what `capability` allows to the organization: the system and an Organization Admin
 * always, an operator key while it holds the capability, anyone else never. Checks that once read "the system
 * or an Organization Admin" read this, so a key with the matching scope passes them too.
 */
export function actsForOrganization(actor: Actor, capability: OrganizationCapability): boolean {
  switch (actor?.kind) {
    case "system":
      return true
    case "user":
      return actor.isOrganizationAdmin === true
    case "operatorKey":
      return actor.organizationCapabilities.includes(capability)
    default:
      return false
  }
}

/**
 * The role the actor acts with in this workspace. Organization Admins, operator
 * keys holding `organization.workspaces.administer`, and the system act as
 * `owner` anywhere; a user otherwise has their membership's role; service
 * actors, other keys and non-members have none.
 */
export async function actingRole(
  session: ClientSession | null,
  actor: Actor,
  workspaceId: string,
): Promise<WorkspaceRole | null> {
  if (actor.kind === "system") return "owner"
  if (actor.kind === "operatorKey") {
    return actsForOrganization(actor, "organization.workspaces.administer") ? "owner" : null
  }
  if (actor.kind !== "user") return null
  if (actor.isOrganizationAdmin) return "owner"
  if (!isId(actor.mentraUserId)) return null
  const membership = await WorkspaceMembershipModel.findOne({
    workspaceId,
    mentraUserId: actor.mentraUserId,
    status: "active",
  })
    .session(session)
    .lean<MembershipRow>()
  if (!membership) return null
  // "Require Microsoft sign-in": a member who didn't sign in with the company's directory acts as no member.
  if (await blockedByRequiredMicrosoft(workspaceId, actor.mentraUserId, membership.role)) return null
  return membership.role as WorkspaceRole
}

/**
 * Refuse a deleted account (`account_deleted`, 403) inside a transaction that would give it a
 * membership. Deleted accounts are no principals; this is the guard behind that.
 */
export async function refuseDeletedAccount(session: ClientSession, mentraUserId: string): Promise<void> {
  if (await isDeletedAccountId(mentraUserId, session)) fail("account_deleted", "this account is deleted")
}

/** Membership changes need at least the admin role, whoever is asking. */
export async function requireMembershipManager(
  session: ClientSession,
  actor: Actor,
  workspaceId: string,
): Promise<WorkspaceRole> {
  const role = await actingRole(session, actor, workspaceId)
  if (!role || !roleAtLeast(role, "admin")) fail("forbidden", "managing members requires the admin role")
  return role
}

/**
 * Refuse removing or demoting `owner` when it is the workspace's last live owner. A deleted account's
 * owner membership, and an imported one nobody can claim, are no live owners: removing or demoting
 * them is always allowed (and they never count toward the others, `countActiveOwners`). Nor do Owners whose Microsoft
 * directory isn't connected count toward the others; they come back when it's connected again, so they are kept too
 * while nobody else is left.
 */
async function assertNotLastOwner(session: ClientSession, workspaceId: string, owner: MembershipRow): Promise<void> {
  if (await isDeletedAccountId(owner.mentraUserId, session)) return
  // An imported owner nobody can claim is no owner either (`countActiveOwners`).
  if (!isId(owner.mentraUserId)) {
    const waitingFor = isId(owner.pendingWorkosUserId) ? [owner.pendingWorkosUserId] : []
    if ((await claimableLegacyUserIds(waitingFor, session)).size === 0) return
  }
  const others = (await activeOwnersOf([workspaceId], session)).filter(other => other.membershipId !== owner.membershipId)
  if (others.length === 0) fail("last_owner", "a workspace must keep at least one owner who can sign in")
}

/**
 * Increment `authorizationRevision` and apply `set`, requiring the revision to
 * still be `expectedRevision` when one is given. Every mutation calls this
 * before its other writes; it is what serializes concurrent mutations.
 */
export async function bumpRevision(
  session: ClientSession,
  workspaceId: string,
  expectedRevision: number | undefined,
  set: Record<string, unknown> = {},
): Promise<WorkspaceRow> {
  const filter: Record<string, unknown> = {workspaceId, status: "active"}
  if (expectedRevision !== undefined) filter.authorizationRevision = expectedRevision
  const update: Record<string, unknown> = {$inc: {authorizationRevision: 1}}
  if (Object.keys(set).length > 0) update.$set = set
  const updated = await WorkspaceModel.findOneAndUpdate(filter, update, {new: true, session}).lean<WorkspaceRow>()
  if (!updated) fail(expectedRevision === undefined ? "workspace_deleted" : "membership_changed")
  return updated
}

/**
 * Write the workspace document without changing anything it holds but `updatedAt`, so this transaction
 * conflicts with any concurrent mutation of the workspace, its deletion included, without invalidating
 * anyone's `expectedRevision`. Invitations, credentials, license writes and Fleet's assigned packages use
 * it: they do not change who holds which role. The write always changes the document: `updatedAt` moves
 * past the value this transaction read even when the clock still shows that instant, because a write that
 * changes nothing is a no-op and would conflict with nothing. Seat changes are also serialized by the
 * license's conditional increment and the feed counter.
 */
export async function touchWorkspace(session: ClientSession, workspaceId: string): Promise<void> {
  const current = await WorkspaceModel.findOne({workspaceId, status: "active"})
    .select({_id: 0, updatedAt: 1})
    .session(session)
    .lean<{updatedAt?: Date | null}>()
  if (!current) fail("workspace_deleted", "workspace has been deleted")
  const read = current.updatedAt instanceof Date ? current.updatedAt.getTime() : 0
  const touched = await WorkspaceModel.updateOne(
    {workspaceId, status: "active"},
    {$set: {updatedAt: new Date(Math.max(Date.now(), read + 1))}},
    // The stamp is this write's own; the schema's timestamps would overwrite it with the clock.
    {session, timestamps: false},
  )
  if (touched.matchedCount !== 1) fail("workspace_deleted", "workspace has been deleted")
}

/**
 * End a membership, revoke the credentials it created and the invitations it
 * sent, release the license seats it holds (`seat.released`, reason
 * `member_removed`, `member_left` or `account_deleted`), and record the audit
 * event. The caller has already bumped the workspace's revision in the same
 * transaction. Ending closes the membership's last `roleHistory` entry at
 * `endedAt`, so nothing is appended to it.
 */
export async function endMembership(
  session: ClientSession,
  args: {
    workspace: WorkspaceRow
    actor: Actor
    membership: MembershipRow
    reason: Exclude<WorkspaceMembershipEndedReason, "workspace_deleted">
    action: "membership.removed" | "membership.left"
    /** More for the audit event's `after`. */
    after?: Record<string, unknown>
  },
): Promise<WorkspaceSummary> {
  const {workspace, actor, membership, reason, action} = args
  const now = new Date()
  const ended = await WorkspaceMembershipModel.updateOne(
    {membershipId: membership.membershipId, status: "active"},
    {$set: {status: "ended", endedAt: now, endedReason: reason}},
    {session},
  )
  if (ended.modifiedCount !== 1) fail("membership_changed")

  const credentials = await AccessCredentialModel.find({
    workspaceId: workspace.workspaceId,
    createdByMembershipId: membership.membershipId,
    revokedAt: null,
  })
    .select({_id: 0, credentialId: 1})
    .session(session)
    .lean()
  const revokedCredentialIds = credentials.map(credential => credential.credentialId)
  if (revokedCredentialIds.length > 0) {
    await AccessCredentialModel.updateMany(
      {credentialId: {$in: revokedCredentialIds}, revokedAt: null},
      {$set: {revokedAt: now}},
      {session},
    )
  }

  // An invitation carries its inviter's authority, which ends with the membership.
  const invitations = await WorkspaceInvitationModel.find({
    workspaceId: workspace.workspaceId,
    invitedByMembershipId: membership.membershipId,
    status: "pending",
  })
    .select({_id: 0, invitationId: 1})
    .session(session)
    .lean()
  const revokedInvitationIds = invitations.map(invitation => invitation.invitationId)
  if (revokedInvitationIds.length > 0) {
    await WorkspaceInvitationModel.updateMany(
      {invitationId: {$in: revokedInvitationIds}, status: "pending"},
      {$set: {status: "revoked"}},
      {session},
    )
  }

  // A seat belongs to this membership: it ends with it, and a later membership of the same person starts with none.
  await releaseSeatsForMembership(session, membership, seatReleaseReasonFor(reason), actor)

  await recordWorkspaceEvent(session, {
    workspaceId: workspace.workspaceId,
    action,
    actor: auditActor(actor),
    target: {
      membershipId: membership.membershipId,
      mentraUserId: membership.mentraUserId ?? null,
      email: membership.email ?? null,
    },
    before: {role: membership.role, status: "active"},
    after: {status: "ended", endedReason: reason, revokedCredentialIds, revokedInvitationIds, ...args.after},
  })
  return toSummary(workspace)
}

/**
 * How an audit event records `actor`. An operator key is recorded as a `credential` actor with its id, its
 * name and the address of the person who created it (`email`), so the audit log names both the key and the
 * person answerable for it.
 */
export function auditActor(actor: Actor): WorkspaceAuditEventInput["actor"] {
  switch (actor.kind) {
    case "user":
      return {kind: "user", mentraUserId: actor.mentraUserId, ...(actor.email ? {email: actor.email} : {})}
    case "service":
      return {kind: "service", service: actor.service, ...(actor.email ? {email: actor.email} : {})}
    case "operatorKey":
      return {
        kind: "credential",
        credentialId: actor.credentialId,
        ...(actor.name ? {credentialName: actor.name} : {}),
        ...(actor.createdByEmail ? {email: actor.createdByEmail} : {}),
      }
    case "system":
      return {kind: "system"}
  }
}
