/**
 * @fileoverview A workspace's "Company sign-in" page in the Portal's Settings,
 * and the "Require Microsoft sign-in" rule it turns on.
 *
 * Status: the directories connected to the workspace, each with whether
 * Mentra is still approved there (the `Connect` role in a fresh app token, as
 * at connect), the permissions Mentra's app asks for now that its last connect
 * didn't approve (`newPermissions`: Settings says "Reconnect to approve new
 * permissions"), whether its admin approved Intune app protection, which is
 * asked for on its own (`intune-approval.service.ts`), and how many of the
 * workspace's members sign in with it; and the setting.
 *
 * Disconnect (`disconnectDirectory`, an Owner's): the directory's people can't
 * sign in with Microsoft any more, from the moment it's done: the phone's
 * exchange and the website sign-in refuse a directory that isn't connected.
 * Company sessions last at most an hour and renew only with a fresh exchange,
 * so a session already running ends at its next renewal. Their memberships
 * stay, so reconnecting (through the connect page, as any connect) brings the
 * same people back with their roles. Require Microsoft sign-in stays as it is:
 * with no directory connected, only the workspace's Owners act in it until one
 * is again, or an Owner turns it off.
 *
 * Refused (`no_other_owner_sign_in`) unless an Owner is left who can still sign
 * in: with a Mentra account, or with another connected directory. Otherwise
 * nobody could manage or delete the workspace.
 *
 * Deleting the workspace disconnects its directories the same way, without that rule
 * (`disconnectDirectoriesIn` in the deletion's transaction, then
 * `endDirectorySessions`), so each can connect to another workspace.
 *
 * Require Microsoft sign-in: only people signed in with one of the
 * workspace's connected directories act as its members. Core checks the
 * person's key, `(entra:<tid>, oid)`, never their email: a personal account
 * with a company address has no way in, and an invitation to the workspace
 * is accepted only by someone signed in with the company's Microsoft. Owners
 * are exempt, so a backup Owner on a personal Mentra account keeps the
 * workspace reachable when Microsoft sign-in breaks. Turning it on needs a
 * connected directory, and is an Owner's decision (`workspace.memberPolicy.manage`).
 */

import {COMPANY_INTUNE_APPROVED_PERMISSION, newCompanyPermissions} from "@mentra/cloud-protocol/company-sign-in"
import {createLogger} from "@mentra/cloud-shared"
import type {ClientSession} from "mongoose"

import {CompanyConnectionModel} from "../../models/company-connection.model"
import {UserModel} from "../../models/user.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {withTransaction} from "../../connections/mongo.connection"
import {revokePortalSessionsForSource} from "../signin/browser-session.service"
import {IdentityProviderUnavailableError} from "../signin/idp-tokens"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {fail} from "../workspaces/workspace-error"
import {activeOwnersOf, auditActor, bumpRevision, type ActiveOwner, type Actor} from "../workspaces/workspace.service"
import {microsoftAppConfigured} from "./app"
import {directoryApproval} from "./connect.service"
import {connectionsOfWorkspace} from "./connection.service"
import {forgetDirectoryState} from "./directory-access"
import {intuneApprovalOffered} from "./intune-approval.service"
import {microsoftTenantId} from "./tokens"

const logger = createLogger("core").child({service: "company-sign-in"})

export interface CompanySignInStatus {
  /** Whether this Core offers company sign-in with Microsoft at all. */
  offered: boolean
  directories: Array<{
    directoryId: string
    domain: string | null
    connectedAt: string
    /** Mentra is still approved in the directory; null when Microsoft couldn't be asked just now. */
    approved: boolean | null
    /**
     * The permissions Mentra's app asks for that the directory's last connect didn't approve (`graph/<name>`,
     * `acs/<name>`): empty when it approved them all. For a connection from before Core recorded them, all of them.
     */
    newPermissions: string[]
    /** The directory's admin approved Intune app protection since its last connect. Never needed without Intune. */
    intuneApproved: boolean
    /** It had approved Intune, and a connect since dropped that: its admin has to approve it again. */
    intuneNeedsApproval: boolean
    /** The workspace's active members who sign in with this directory: who loses access if it's disconnected. */
    members: number
    /** The person asking signs in with this directory (and would lose access with the rest). */
    you: boolean
    /** Someone is left who can sign in as an Owner once it's disconnected; false refuses the disconnect. */
    canDisconnect: boolean
  }>
  requireMicrosoftSignIn: boolean
  /** Whether this Core offers the Intune approval (`intuneApprovalOffered`); Settings leaves it out when not. */
  intuneOffered: boolean
}

/** The status for Settings; `viewer` is the person asking, whose own directory is marked `you`. */
export async function companySignInStatus(workspaceId: string, viewer?: Actor): Promise<CompanySignInStatus> {
  const workspace = await WorkspaceModel.findOne({workspaceId, status: "active"}, {requireMicrosoftSignIn: 1}).lean()
  if (!workspace) fail("not_found", "workspace not found")
  const connections = await connectionsOfWorkspace(workspaceId)
  const owners = await activeOwnersOf([workspaceId])
  const viewerTenant =
    viewer?.kind === "user" ? ((await UserModel.findOne({mentraUserId: viewer.mentraUserId}, {tenantId: 1}).lean())?.tenantId ?? null) : null
  const directories = await Promise.all(
    connections.map(async connection => {
      let approved: boolean | null = null
      if (microsoftAppConfigured()) {
        try {
          approved = (await directoryApproval(connection.tid)).approved
          if (approved) await CompanyConnectionModel.updateOne({tid: connection.tid}, {$set: {approvalCheckedAt: new Date()}})
        } catch (err) {
          if (!(err instanceof IdentityProviderUnavailableError)) throw err
        }
      }
      return {
        directoryId: connection.tid,
        domain: connection.domain ?? null,
        connectedAt: connection.connectedAt.toISOString(),
        approved,
        newPermissions: newCompanyPermissions(connection.approvedPermissions?.length ? connection.approvedPermissions : null),
        intuneApproved: connection.approvedPermissions?.includes(COMPANY_INTUNE_APPROVED_PERMISSION) === true,
        intuneNeedsApproval: connection.intuneNeedsApproval === true,
        members: await membersFromDirectory(workspaceId, connection.tid),
        you: viewerTenant === microsoftTenantId(connection.tid),
        canDisconnect: ownerSignsInWithout(owners, connection.tid),
      }
    }),
  )
  return {offered: microsoftAppConfigured(), directories, requireMicrosoftSignIn: workspace.requireMicrosoftSignIn === true, intuneOffered: intuneApprovalOffered()}
}

/** Whether one of `owners` has signed in, and not with directory `tid`. */
function ownerSignsInWithout(owners: readonly ActiveOwner[], tid: string): boolean {
  return owners.some(owner => owner.tenantId !== null && owner.tenantId !== microsoftTenantId(tid))
}

/** How many of the workspace's active members sign in with directory `tid`. */
async function membersFromDirectory(workspaceId: string, tid: string): Promise<number> {
  const ids = await WorkspaceMembershipModel.distinct("mentraUserId", {workspaceId, status: "active"})
  if (ids.length === 0) return 0
  return UserModel.countDocuments({mentraUserId: {$in: ids}, tenantId: microsoftTenantId(tid)})
}

/**
 * Disconnect directory `directoryId` from the workspace (see the file header): its people can't sign in with
 * Microsoft until it is connected again. An Owner's (`workspace.memberPolicy.manage`, checked by the route), recorded
 * as `company_sign_in.disconnected`. Answers the status, as GET does.
 */
export async function disconnectDirectory(actor: Actor, workspaceId: string, directoryId: string): Promise<CompanySignInStatus> {
  if (typeof directoryId !== "string" || !directoryId) fail("invalid_request", "directoryId is required")
  const disconnected = await withTransaction(async session => {
    const directories = await disconnectDirectoriesIn(session, actor, workspaceId, {directoryId})
    if (directories.length === 0) fail("not_found", "this directory isn't connected to the workspace")
    if (!ownerSignsInWithout(await activeOwnersOf([workspaceId], session), directoryId)) {
      fail("no_other_owner_sign_in", "Make someone who doesn't sign in with this Microsoft an Owner first, or delete the workspace.")
    }
    // Every membership change writes the workspace too, so one at the same moment can't take that Owner away.
    // Who acts as a member may change (Require Microsoft sign-in reads the connected directories): a new revision.
    await bumpRevision(session, workspaceId, undefined)
    return directories
  })
  await endDirectorySessions(workspaceId, disconnected)
  return companySignInStatus(workspaceId, actor)
}

/**
 * Mark the workspace's connected directories (or only `opts.directoryId`) disconnected in the caller's transaction,
 * recording `company_sign_in.disconnected` for each. The caller writes the workspace document in the same
 * transaction, and once it commits calls `endDirectorySessions` with the ids this returns.
 */
export async function disconnectDirectoriesIn(
  session: ClientSession,
  actor: Actor,
  workspaceId: string,
  opts: {directoryId?: string} = {},
): Promise<string[]> {
  const connections = await CompanyConnectionModel.find({
    workspaceId,
    status: "connected",
    ...(opts.directoryId === undefined ? {} : {tid: opts.directoryId}),
  })
    .sort({connectedAt: 1})
    .session(session)
    .lean()
  for (const connection of connections) {
    await CompanyConnectionModel.updateOne(
      {tid: connection.tid, workspaceId, status: "connected"},
      {$set: {status: "disconnected", disconnectedAt: new Date()}},
      {session},
    )
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "company_sign_in.disconnected",
      actor: auditActor(actor),
      target: {workspaceId, directoryId: connection.tid},
      before: {status: "connected"},
      after: {status: "disconnected", ...(connection.domain ? {domain: connection.domain} : {})},
    })
  }
  return connections.map(connection => connection.tid)
}

/**
 * After a disconnect commits: each directory's people are refused from now on, sessions already running included. Core
 * forgets that the directory was connected, and their Portal sessions end.
 */
export async function endDirectorySessions(workspaceId: string, directoryIds: readonly string[]): Promise<void> {
  for (const directoryId of directoryIds) forgetDirectoryState(directoryId)
  for (const directoryId of directoryIds) {
    const portalSessions = await revokePortalSessionsForSource(microsoftTenantId(directoryId), "directory_disconnected")
    logger.info({workspaceId, tid: directoryId, portalSessions}, "company directory disconnected")
  }
}

export async function setRequireMicrosoftSignIn(actor: Actor, workspaceId: string, value: boolean): Promise<CompanySignInStatus> {
  if (typeof value !== "boolean") fail("invalid_request", "requireMicrosoftSignIn must be true or false")
  await withTransaction(async session => {
    const workspace = await WorkspaceModel.findOne({workspaceId, status: "active"}).session(session).lean()
    if (!workspace) fail("not_found", "workspace not found")
    const before = workspace.requireMicrosoftSignIn === true
    if (before === value) return
    if (value && (await CompanyConnectionModel.countDocuments({workspaceId, status: "connected"}).session(session)) === 0) {
      fail("invalid_request", "connect your organization's Microsoft directory first")
    }
    await bumpRevision(session, workspaceId, undefined, {requireMicrosoftSignIn: value})
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "company_sign_in.require_microsoft_changed",
      actor: auditActor(actor),
      target: {workspaceId},
      before: {requireMicrosoftSignIn: before},
      after: {requireMicrosoftSignIn: value},
    })
  })
  // The same status GET gives, approvals checked, so the settings page shows the same thing after the change.
  return companySignInStatus(workspaceId, actor)
}

/**
 * Whether "Require Microsoft sign-in" keeps `mentraUserId` from acting in `workspaceId` with `role`: the workspace
 * requires it, the person isn't an Owner, and their account isn't one of the workspace's connected directories'.
 */
export async function blockedByRequiredMicrosoft(workspaceId: string, mentraUserId: string, role: string | null): Promise<boolean> {
  if (role === "owner") return false
  const workspace = await WorkspaceModel.findOne({workspaceId}, {requireMicrosoftSignIn: 1}).lean()
  if (workspace?.requireMicrosoftSignIn !== true) return false
  return !(await signedInWithWorkspaceDirectory(workspaceId, mentraUserId))
}

/** Whether the account is `(entra:<tid>, …)` for a directory connected to the workspace. */
export async function signedInWithWorkspaceDirectory(workspaceId: string, mentraUserId: string): Promise<boolean> {
  const user = await UserModel.findOne({mentraUserId}, {tenantId: 1}).lean()
  if (!user) return false
  const tenants = (await connectionsOfWorkspace(workspaceId)).map(connection => microsoftTenantId(connection.tid))
  return tenants.includes(user.tenantId)
}
