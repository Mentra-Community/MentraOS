/**
 * @fileoverview A company that protects its apps with Microsoft Intune approves
 * one more permission, on its own: Microsoft Mobile Application Management's
 * `DeviceManagementManagedApps.ReadWrite`, which the Intune App SDK in the
 * Mentra App needs to fetch the company's rules.
 *
 * It isn't part of connecting, because Microsoft refuses an approval whole when
 * a service it names isn't in the company's directory, and Intune's isn't in
 * the directory of a company without Intune. Asked for at connect, it would
 * keep those companies from using Mentra at all; asked for here, it can only
 * fail for itself, and company sign-in goes on as it was.
 *
 *   start    an Owner, in the Portal's Company sign-in settings, for a
 *            directory connected to their workspace: Microsoft's approval page
 *            for that directory and this permission alone (`intuneConsentUrl`),
 *            bound to this browser by the connect attempt's cookie and `state`;
 *   finish   Microsoft's answer, at the connect flow's approval redirect URI,
 *            so the app registration needs no other one.
 *
 * Offered only on the deployments in `INTUNE_ENVIRONMENTS`: until the Mentra App
 * is built with the Intune SDK, approving it does nothing.
 *
 * Core can't see a delegated permission in its own app token, as it sees the
 * `Connect` role, so it records Microsoft's answer. The record is only what
 * Settings shows: it opens nothing. Microsoft itself decides who may approve,
 * and whether the phone gets its Intune token.
 */

import {COMPANY_INTUNE_APPROVED_PERMISSION} from "@mentra/cloud-protocol/company-sign-in"
import {createLogger} from "@mentra/cloud-shared"

import {withTransaction} from "../../connections/mongo.connection"
import {CompanyConnectAttemptModel, type CompanyConnectAttemptRow} from "../../models/company-connect-attempt.model"
import {CompanyConnectionModel} from "../../models/company-connection.model"
import {randomToken, sha256Hex} from "../signin/random"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {fail} from "../workspaces/workspace-error"
import type {Actor} from "../workspaces/workspace.service"
import {intuneConsentUrl} from "./app"
import {CONNECT_ATTEMPT_TTL_MS, microsoftErrorCode} from "./connect.service"

const logger = createLogger("core").child({service: "intune-approval"})

/** The deployments (`CLOUD_CORE_ENVIRONMENT`) whose Settings offer it. Add one once its Mentra App has the Intune SDK on. */
const INTUNE_ENVIRONMENTS: readonly string[] = ["dev"]

/** Whether this Core offers the Intune approval: Settings shows it, and its route answers. */
export function intuneApprovalOffered(): boolean {
  return INTUNE_ENVIRONMENTS.includes(process.env.CLOUD_CORE_ENVIRONMENT ?? "")
}

/** How an Intune approval ended, for Settings. */
export type IntuneApprovalOutcome =
  | "approved"
  | "no_intune" // the directory doesn't have Microsoft's Intune service
  | "not_admin" // Microsoft said the person can't approve it (AADSTS90094)
  | "declined" // the admin declined or closed Microsoft's page, or the approval failed for another reason
  | "expired" // the answer isn't this attempt's, or the directory was disconnected meanwhile

export interface IntuneApprovalResult {
  workspaceId: string
  outcome: IntuneApprovalOutcome
  /** Microsoft's error, when it gave one. Only the code, never Microsoft's text. */
  microsoftCode: string | null
}

/**
 * Microsoft's answers when a service isn't in the directory, or is turned off there: no service principal for it
 * (650052, 500011), a resource that isn't available in the organization (65005), or a disabled one (500014).
 */
const SERVICE_MISSING_CODES: ReadonlySet<string> = new Set(["AADSTS650052", "AADSTS500011", "AADSTS65005", "AADSTS500014"])

/** An Owner's (`workspace.memberPolicy.manage`, checked by the route): Microsoft's page, and the attempt's cookie. */
export async function startIntuneApproval(
  actor: Actor & {kind: "user"},
  workspaceId: string,
  directoryId: string,
  approvalRedirectUri: string,
): Promise<{cookieValue: string; approvalUrl: URL}> {
  const connection = await CompanyConnectionModel.findOne({tid: directoryId, workspaceId, status: "connected"}).lean()
  if (!connection) fail("not_found", "this directory isn't connected to the workspace")
  const cookieValue = randomToken()
  const state = randomToken()
  const approvalUrl = intuneConsentUrl({tid: connection.tid, redirectUri: approvalRedirectUri, state})
  await CompanyConnectAttemptModel.create({
    attemptHash: sha256Hex(cookieValue),
    step: "approving_intune",
    startedByMentraUserId: actor.mentraUserId,
    email: actor.email ?? null,
    state,
    // A connect's sign-in values, which this attempt has no use for.
    nonce: randomToken(),
    pkceVerifier: randomToken(),
    tid: connection.tid,
    workspaceChoice: workspaceId,
    expiresAt: new Date(Date.now() + CONNECT_ATTEMPT_TTL_MS),
  })
  return {cookieValue, approvalUrl}
}

/**
 * Microsoft's answer to an Intune approval, or null when this browser's attempt isn't one (a connect's own answer).
 * Read once: whatever it says, the attempt is spent, and Settings starts another.
 */
export async function finishIntuneApproval(args: {
  cookieValue: string | undefined
  query: {state?: string; admin_consent?: string; error?: string; error_description?: string}
}): Promise<IntuneApprovalResult | null> {
  if (!args.cookieValue) return null
  const attempt = await CompanyConnectAttemptModel.findOneAndDelete({
    attemptHash: sha256Hex(args.cookieValue),
    step: "approving_intune",
    expiresAt: {$gt: new Date()},
  }).lean<CompanyConnectAttemptRow>()
  if (!attempt?.tid || !attempt.workspaceChoice || !attempt.startedByMentraUserId) return null
  const workspaceId = attempt.workspaceChoice
  const {outcome, microsoftCode} = readAnswer(attempt, args.query)
  const recorded = outcome === "approved" && !(await recordApproval(attempt, workspaceId)) ? "expired" : outcome
  logger.info({tid: attempt.tid, workspaceId, outcome: recorded, microsoftCode}, "Intune approval answered")
  return {workspaceId, outcome: recorded, microsoftCode}
}

function readAnswer(
  attempt: CompanyConnectAttemptRow,
  query: {state?: string; admin_consent?: string; error?: string; error_description?: string},
): {outcome: IntuneApprovalOutcome; microsoftCode: string | null} {
  if (!query.state || query.state !== attempt.state) return {outcome: "expired", microsoftCode: null}
  // Microsoft sends `admin_consent=True` with an error too, so the error decides.
  if (query.error) {
    const microsoftCode = microsoftErrorCode(query.error_description) ?? microsoftErrorCode(query.error)
    if (microsoftCode && SERVICE_MISSING_CODES.has(microsoftCode)) return {outcome: "no_intune", microsoftCode}
    return {outcome: microsoftCode === "AADSTS90094" ? "not_admin" : "declined", microsoftCode}
  }
  return {outcome: query.admin_consent?.toLowerCase() === "true" ? "approved" : "declined", microsoftCode: null}
}

/** Records the approval on the directory's connection; false when it isn't connected to the workspace any more. */
async function recordApproval(attempt: CompanyConnectAttemptRow, workspaceId: string): Promise<boolean> {
  return withTransaction(async session => {
    const connection = await CompanyConnectionModel.findOneAndUpdate(
      {tid: attempt.tid!, workspaceId, status: "connected"},
      {$addToSet: {approvedPermissions: COMPANY_INTUNE_APPROVED_PERMISSION}},
      {session},
    ).lean()
    if (!connection) return false
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "company_sign_in.intune_approved",
      actor: {kind: "user", mentraUserId: attempt.startedByMentraUserId!, ...(attempt.email ? {email: attempt.email} : {})},
      target: {workspaceId, directoryId: attempt.tid!},
      before: {},
      after: connection.domain ? {domain: connection.domain} : {},
    })
    return true
  })
}
