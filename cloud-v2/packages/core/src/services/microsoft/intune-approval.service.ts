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
 *   check    whether Microsoft has the approval now: a sign-in for the
 *            permission that shows no page (`intuneCheckUrl`). It follows an
 *            approval, and a reconnect of a directory that had one, since
 *            Microsoft drops it then.
 *
 * Offered only on the deployments in `INTUNE_ENVIRONMENTS`: until the Mentra App
 * is built with the Intune SDK, approving it does nothing.
 *
 * Core can't see a delegated permission in its own app token, as it sees the
 * `Connect` role, so it records Microsoft's answer and corrects it by the
 * check's. The record is only what Settings shows: it opens nothing. Microsoft
 * itself decides who may approve, and whether the phone gets its Intune token.
 */

import {COMPANY_INTUNE_APPROVED_PERMISSION, INTUNE_MAM_APP_ID} from "@mentra/cloud-protocol/company-sign-in"
import {createLogger} from "@mentra/cloud-shared"

import {withTransaction} from "../../connections/mongo.connection"
import {CompanyConnectAttemptModel, type CompanyConnectAttemptRow} from "../../models/company-connect-attempt.model"
import {CompanyConnectionModel} from "../../models/company-connection.model"
import {randomToken, s256, sha256Hex} from "../signin/random"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {fail} from "../workspaces/workspace-error"
import type {Actor} from "../workspaces/workspace.service"
import {intuneCheckUrl, intuneConsentUrl} from "./app"
import {CONNECT_ATTEMPT_TTL_MS, microsoftErrorCode, saysServiceMissing} from "./connect.service"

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
  | "unconfirmed" // Microsoft said it approved, and then that the permission isn't there (yet)
  | "expired" // the answer isn't this attempt's, or the directory was disconnected meanwhile

export interface IntuneApprovalResult {
  workspaceId: string
  directoryId: string
  outcome: IntuneApprovalOutcome
  /** Microsoft's error, when it gave one. Only the code, never Microsoft's text. */
  microsoftCode: string | null
}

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
  // A company that has given up Intune isn't asked to approve it again.
  if (outcome === "no_intune") await CompanyConnectionModel.updateOne({tid: attempt.tid, workspaceId, intuneNeedsApproval: true}, {$set: {intuneNeedsApproval: false}})
  logger.info({tid: attempt.tid, workspaceId, outcome: recorded, microsoftCode}, "Intune approval answered")
  return {workspaceId, directoryId: attempt.tid, outcome: recorded, microsoftCode}
}

function readAnswer(
  attempt: CompanyConnectAttemptRow,
  query: {state?: string; admin_consent?: string; error?: string; error_description?: string},
): {outcome: IntuneApprovalOutcome; microsoftCode: string | null} {
  if (!query.state || query.state !== attempt.state) return {outcome: "expired", microsoftCode: null}
  // Microsoft sends `admin_consent=True` with an error too, so the error decides.
  if (query.error) {
    const microsoftCode = microsoftErrorCode(query.error_description) ?? microsoftErrorCode(query.error)
    const intune = {appId: INTUNE_MAM_APP_ID, name: "Microsoft Mobile Application Management"}
    if (saysServiceMissing(microsoftCode, query.error_description, intune)) return {outcome: "no_intune", microsoftCode}
    return {outcome: microsoftCode === "AADSTS90094" ? "not_admin" : "declined", microsoftCode}
  }
  return {outcome: query.admin_consent?.toLowerCase() === "true" ? "approved" : "declined", microsoftCode: null}
}

const APPROVED = {$addToSet: {approvedPermissions: COMPANY_INTUNE_APPROVED_PERMISSION}, $set: {intuneNeedsApproval: false}}
const NOT_APPROVED = {$pull: {approvedPermissions: COMPANY_INTUNE_APPROVED_PERMISSION}, $set: {intuneNeedsApproval: true}}

/** Records the approval on the directory's connection; false when it isn't connected to the workspace any more. */
async function recordApproval(attempt: CompanyConnectAttemptRow, workspaceId: string): Promise<boolean> {
  return withTransaction(async session => {
    const connection = await CompanyConnectionModel.findOneAndUpdate(
      {tid: attempt.tid!, workspaceId, status: "connected"},
      APPROVED,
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

// --- the check ---------------------------------------------------------------------------

/** What the check follows, and so where the browser goes next. */
export type IntuneCheckAfter = "connect" | "intune_approval"

/** Microsoft's address for the check, and its attempt's cookie. What was recorded stands until Microsoft answers. */
export async function startIntuneCheck(args: {
  directoryId: string
  workspaceId: string
  after: IntuneCheckAfter
  /** The admin's sign-in name, when known: which of the browser's Microsoft accounts to ask as. */
  signInName?: string | null
  signInRedirectUri: string
}): Promise<{cookieValue: string; checkUrl: URL}> {
  const cookieValue = randomToken()
  const state = randomToken()
  const nonce = randomToken()
  const pkceVerifier = randomToken()
  await CompanyConnectAttemptModel.create({
    attemptHash: sha256Hex(cookieValue),
    step: "checking_intune",
    state,
    nonce,
    pkceVerifier,
    tid: args.directoryId,
    workspaceChoice: args.workspaceId,
    checkAfter: args.after,
    expiresAt: new Date(Date.now() + CONNECT_ATTEMPT_TTL_MS),
  })
  const checkUrl = intuneCheckUrl({
    tid: args.directoryId,
    redirectUri: args.signInRedirectUri,
    state,
    nonce,
    codeChallenge: s256(pkceVerifier),
    loginHint: args.signInName ?? null,
  })
  return {cookieValue, checkUrl}
}

export interface IntuneCheckResult {
  workspaceId: string
  after: IntuneCheckAfter
  /** Whether Microsoft has the approval; null when its answer didn't say. */
  approved: boolean | null
  /** What the directory's connection says now. */
  needsApproval: boolean
}

/**
 * Microsoft's answer to a check, or null when this browser's attempt isn't one (a connect's sign-in answer). Read once.
 * Only a code or a missing consent settles it. Anything else (the browser has several Microsoft accounts, or the
 * company's rules want a page shown) leaves the record as it was.
 */
export async function finishIntuneCheck(args: {
  cookieValue: string | undefined
  query: {code?: string; state?: string; error?: string; error_description?: string}
}): Promise<IntuneCheckResult | null> {
  if (!args.cookieValue) return null
  const attempt = await CompanyConnectAttemptModel.findOneAndDelete({
    attemptHash: sha256Hex(args.cookieValue),
    step: "checking_intune",
    expiresAt: {$gt: new Date()},
  }).lean<CompanyConnectAttemptRow>()
  if (!attempt?.tid || !attempt.workspaceChoice) return null
  const microsoftCode = microsoftErrorCode(args.query.error_description)
  let approved: boolean | null = null
  if (args.query.state === attempt.state) {
    if (args.query.error) approved = args.query.error === "consent_required" || microsoftCode === "AADSTS65001" ? false : null
    else if (args.query.code) approved = true
  }
  const connection = {tid: attempt.tid, workspaceId: attempt.workspaceChoice, status: "connected"} as const
  if (approved !== null) await CompanyConnectionModel.updateOne(connection, approved ? APPROVED : NOT_APPROVED)
  const now = await CompanyConnectionModel.findOne(connection, {intuneNeedsApproval: 1}).lean()
  logger.info({tid: attempt.tid, workspaceId: attempt.workspaceChoice, after: attempt.checkAfter, approved, microsoftCode}, "Intune approval checked")
  return {
    workspaceId: attempt.workspaceChoice,
    after: attempt.checkAfter === "connect" ? "connect" : "intune_approval",
    approved,
    needsApproval: now?.intuneNeedsApproval === true,
  }
}
