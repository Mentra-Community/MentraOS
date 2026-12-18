/**
 * @fileoverview A workspace's "Company sign-in" page in the Portal's Settings,
 * and the "Require Microsoft sign-in" rule it turns on.
 *
 * Status: the directories connected to the workspace, each with whether
 * Mentra is still approved there (the `Connect` role in a fresh app token, as
 * at connect), and the setting.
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

import {CompanyConnectionModel} from "../../models/company-connection.model"
import {UserModel} from "../../models/user.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {withTransaction} from "../../connections/mongo.connection"
import {IdentityProviderUnavailableError} from "../signin/idp-tokens"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {fail} from "../workspaces/workspace-error"
import {auditActor, bumpRevision, type Actor} from "../workspaces/workspace.service"
import {microsoftAppConfigured} from "./app"
import {directoryApproval} from "./connect.service"
import {connectionsOfWorkspace} from "./connection.service"
import {microsoftTenantId} from "./tokens"

export interface CompanySignInStatus {
  /** Whether this Core offers company sign-in with Microsoft at all. */
  offered: boolean
  directories: Array<{
    directoryId: string
    domain: string | null
    connectedAt: string
    /** Mentra is still approved in the directory; null when Microsoft couldn't be asked just now. */
    approved: boolean | null
  }>
  requireMicrosoftSignIn: boolean
}

export async function companySignInStatus(workspaceId: string): Promise<CompanySignInStatus> {
  const workspace = await WorkspaceModel.findOne({workspaceId, status: "active"}, {requireMicrosoftSignIn: 1}).lean()
  if (!workspace) fail("not_found", "workspace not found")
  const connections = await connectionsOfWorkspace(workspaceId)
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
      }
    }),
  )
  return {offered: microsoftAppConfigured(), directories, requireMicrosoftSignIn: workspace.requireMicrosoftSignIn === true}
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
  return companySignInStatus(workspaceId)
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
