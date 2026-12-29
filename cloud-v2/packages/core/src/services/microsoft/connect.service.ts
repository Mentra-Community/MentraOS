/**
 * @fileoverview A company connects its Microsoft directory to Mentra, in the
 * Portal's "Connect your organization" page. Self-serve: the admin needs no
 * Mentra account first; their Microsoft sign-in is their account.
 *
 *   1. start         the admin's Microsoft sign-in (`organizations`), with a
 *                    connect attempt bound to this browser by a cookie;
 *   2. finishSignIn  the code, redeemed with the certificate; the ID token
 *                    gives the admin's `tid` and `oid`, and their directory
 *                    roles (`wids`). Someone without a role that can approve
 *                    Mentra for the whole directory stops here (`not_admin`),
 *                    before Microsoft's approval page;
 *   3. describe      what the page shows: who signed in, whether the
 *                    directory is connected already, the workspaces they may
 *                    connect (ones they own, as that Microsoft account or as
 *                    the Portal account they started from);
 *   4. approve       their choice of workspace, and Microsoft's admin
 *                    approval page for Mentra's app in their directory;
 *   5. finishApproval Microsoft's answer. Its `tenant` and `admin_consent` are
 *                    ignored: Core gets an app token for its own app in the
 *                    admin's directory and requires the `Connect` role in it,
 *                    an application permission only an admin can grant. Then
 *                    the directory is linked to the workspace (a new one, or
 *                    the chosen one) and the admin is, or stays, its Owner.
 *                    When Microsoft says it approved but the role isn't in the
 *                    token yet (`approval_pending`), the page's "Check again"
 *                    (`checkConnectApproval`) asks for a new token, without
 *                    another trip to Microsoft's page. When Microsoft
 *                    refused because the directory lacks Azure Communication
 *                    Services (`calling_service_missing`), the page shows the
 *                    commands that add it, and the attempt can approve again.
 *
 * Two proofs, both required: the `Connect` role proves that the directory
 * approved Mentra, and the person's directory role proves that the one
 * connecting could have approved it themselves. The role alone is not enough:
 * an approval granted earlier (outside this page, or by a connect since
 * disconnected) is still in the directory, and without the second check any
 * employee could skip Microsoft's page and bind the directory to a workspace
 * of their own.
 *
 * Every step is bound to the attempt: the sign-in by its `state`, nonce and
 * PKCE; the approval by a second `state`. An attempt lives twenty minutes and
 * is used once.
 */

import {ACS_APP_ID, COMPANY_APPROVED_PERMISSIONS, COMPANY_INTUNE_APPROVED_PERMISSION} from "@mentra/cloud-protocol/company-sign-in"
import {createLogger} from "@mentra/cloud-shared"
import {ulid} from "ulid"

import {withTransaction} from "../../connections/mongo.connection"
import {CompanyConnectAttemptModel, type CompanyConnectAttemptRow} from "../../models/company-connect-attempt.model"
import {CompanyConnectionModel} from "../../models/company-connection.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {recordSignIn} from "../oidc/interactions"
import {randomToken, s256, sha256Hex} from "../signin/random"
import {findOrCreateUser, isDeletedAccount} from "../user.service"
import {recordWorkspaceEvent} from "../workspaces/audit.service"
import {yieldAutomaticWorkspace} from "../workspaces/automatic-workspace.service"
import {
  assertMayCreateWorkspace,
  bumpRevision,
  insertWorkspace,
  roleEntry,
  touchWorkspace,
  validateName,
  WorkspaceError,
  type Actor,
} from "../workspaces/workspace.service"
import {forgetDirectoryState} from "./directory-access"
import {adminConsentUrl, CONNECT_ROLE, microsoftApp, MicrosoftRefused, ownAppToken, redeemCode, webSignInUrl} from "./app"
import {emailDomain, isPersonalDomain} from "./discovery"
import {
  displayAddress,
  MICROSOFT_SOURCE_ID,
  microsoftTenantId,
  MicrosoftTokenRefused,
  readAppToken,
  verifyWebIdToken,
  type AppTokenProblem,
  type AppTokenReading,
} from "./tokens"

const logger = createLogger("core").child({service: "company-connect"})

export const CONNECT_ATTEMPT_TTL_MS = 20 * 60_000
const MAX_COOKIE_LENGTH = 256

/**
 * The built-in Entra roles (template IDs, as `wids` carries them) that can grant tenant-wide admin consent to
 * Mentra's app. It asks for delegated permissions (Microsoft Graph, Azure Communication Services) and its own
 * `Connect` app role, and no Microsoft Graph application permission, which the last two roles could not grant.
 * Only active assignments are in `wids`: an admin eligible through Privileged Identity Management activates the
 * role first. Custom roles with the consent permission are not recognized.
 */
export const CONSENT_ADMIN_ROLE_IDS: ReadonlySet<string> = new Set([
  "62e90394-69f5-4237-9190-012177145e10", // Global Administrator
  "e8611ab8-c189-46e8-94e1-60213ab1f814", // Privileged Role Administrator
  "158c047a-c907-4556-b7ef-446551a6b5f7", // Cloud Application Administrator
  "9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3", // Application Administrator
])

/** Whether the person's directory roles let them approve Mentra for their whole directory. */
export function mayApproveForDirectory(directoryRoles: readonly string[]): boolean {
  return directoryRoles.some(id => CONSENT_ADMIN_ROLE_IDS.has(id))
}

/** Why a connect did not complete, for the page. */
export type ConnectRefusal =
  | "expired" // no attempt for this browser, or it was used or expired
  | "sign_in_failed" // Microsoft refused the sign-in, or its ID token failed its checks
  | "personal_account" // a personal Microsoft account
  | "not_admin" // the person holds no directory role that can approve Mentra (their `wids`, or Microsoft said so: AADSTS90094)
  | "approval_pending" // Microsoft said it approved, but Core's app token doesn't carry the Connect role (yet)
  | "calling_service_missing" // the directory doesn't have Azure Communication Services, so Microsoft refused the whole approval
  | "approval_declined" // the admin declined or closed Microsoft's page, or Microsoft's approval failed
  | "already_connected" // the directory is connected to another workspace
  | "workspace_not_allowed" // the chosen workspace isn't one this admin owns
  | "creation_not_allowed" // this deployment lets only organization admins create workspaces

export class ConnectRefused extends Error {
  override name = "ConnectRefused"
  constructor(
    readonly reason: ConnectRefusal,
    /** Microsoft's error, when it gave one (e.g. AADSTS65004). Only codes, never Microsoft's text. */
    readonly microsoftCode: string | null = null,
  ) {
    super(reason)
  }
}

export interface ConnectRedirects {
  /** `<portal>/api/portal/connect/callback`: Microsoft's sign-in answer. */
  signInRedirectUri: string
  /** `<portal>/api/portal/connect/approved`: Microsoft's admin approval answer. */
  approvalRedirectUri: string
}

export function connectRedirects(portalOrigin: string): ConnectRedirects {
  return {
    signInRedirectUri: `${portalOrigin}/api/portal/connect/callback`,
    approvalRedirectUri: `${portalOrigin}/api/portal/connect/approved`,
  }
}

async function findAttempt(cookieValue: string | undefined, now = new Date()): Promise<CompanyConnectAttemptRow | null> {
  if (!cookieValue || cookieValue.length > MAX_COOKIE_LENGTH) return null
  return CompanyConnectAttemptModel.findOne({attemptHash: sha256Hex(cookieValue), expiresAt: {$gt: now}}).lean<CompanyConnectAttemptRow>()
}

// --- 1. start --------------------------------------------------------------------------

export async function startConnect(args: {
  redirects: ConnectRedirects
  startedByMentraUserId: string | null
  startedFromWorkspaceId: string | null
  loginHint: string | null
}): Promise<{cookieValue: string; authorizationUrl: URL}> {
  microsoftApp() // configuration errors surface before anything is stored
  const cookieValue = randomToken()
  const state = randomToken()
  const nonce = randomToken()
  const pkceVerifier = randomToken()
  await CompanyConnectAttemptModel.create({
    attemptHash: sha256Hex(cookieValue),
    step: "signing_in",
    startedByMentraUserId: args.startedByMentraUserId,
    startedFromWorkspaceId: args.startedFromWorkspaceId,
    state,
    nonce,
    pkceVerifier,
    expiresAt: new Date(Date.now() + CONNECT_ATTEMPT_TTL_MS),
  })
  const domain = emailDomain(args.loginHint)
  const authorizationUrl = webSignInUrl({
    redirectUri: args.redirects.signInRedirectUri,
    state,
    nonce,
    codeChallenge: s256(pkceVerifier),
    loginHint: domain ? args.loginHint : null,
    domainHint: domain,
    chooseAccount: !domain,
  })
  return {cookieValue, authorizationUrl}
}

// --- 2. finishSignIn -------------------------------------------------------------------

export async function finishConnectSignIn(args: {
  cookieValue: string | undefined
  redirects: ConnectRedirects
  query: {code?: string; state?: string; error?: string}
}): Promise<void> {
  const attempt = await findAttempt(args.cookieValue)
  if (!attempt || attempt.step !== "signing_in" || !args.query.state || args.query.state !== attempt.state) {
    throw new ConnectRefused("expired")
  }
  // The sign-in's state is spent whatever happens next.
  await CompanyConnectAttemptModel.updateOne({attemptHash: attempt.attemptHash}, {$set: {state: randomToken()}})
  if (args.query.error || !args.query.code) throw new ConnectRefused("sign_in_failed", microsoftErrorCode(args.query.error))
  let person
  try {
    const idToken = await redeemCode({code: args.query.code, redirectUri: args.redirects.signInRedirectUri, codeVerifier: attempt.pkceVerifier})
    person = await verifyWebIdToken(idToken, attempt.nonce)
  } catch (err) {
    if (err instanceof MicrosoftTokenRefused && err.message === "a personal Microsoft account") throw new ConnectRefused("personal_account")
    if (err instanceof MicrosoftRefused || err instanceof MicrosoftTokenRefused) {
      logger.warn({reason: err.message}, "connect sign-in refused")
      throw new ConnectRefused("sign_in_failed")
    }
    throw err
  }
  // Only someone who can approve Mentra for the directory goes on: an approval already in the directory is no
  // proof that this person is its admin. They get the page that offers to send the link to their admin.
  if (!mayApproveForDirectory(person.directoryRoles)) {
    logger.info({tid: person.tid}, "connect: the person holds no role that can approve Mentra")
    throw new ConnectRefused("not_admin")
  }
  const user = await findOrCreateUser({tenantId: microsoftTenantId(person.tid), tenantUserId: person.oid})
  if (isDeletedAccount(user)) throw new ConnectRefused("sign_in_failed")
  await CompanyConnectAttemptModel.updateOne(
    {attemptHash: attempt.attemptHash, step: "signing_in"},
    {
      $set: {
        step: "signed_in",
        tid: person.tid,
        oid: person.oid,
        email: person.email,
        emailVerified: person.emailVerified,
        name: person.name,
        username: person.username,
        consentAdmin: true,
        mentraUserId: user.mentraUserId,
      },
    },
  )
  logger.info({tid: person.tid, mentraUserId: user.mentraUserId}, "connect: admin signed in with Microsoft")
}

// --- 3. describe -----------------------------------------------------------------------

export interface ConnectView {
  step: "signed_in" | "approving"
  /** The admin's own directory (tenant) ID, for the commands the page shows when a service is missing there. */
  directoryId: string
  admin: {name: string | null; email: string | null}
  /** The domain to name the company by ("contoso.com"): the admin's verified email's, or their sign-in name's. */
  domain: string | null
  /** The workspace this directory is connected to already, when it is. */
  connected: {workspaceId: string; name: string; yours: boolean} | null
  /** Workspaces the admin may connect: ones they own. The one they started from comes first. */
  workspaces: Array<{workspaceId: string; name: string}>
  startedFromWorkspaceId: string | null
  suggestedName: string
}

export async function describeConnect(cookieValue: string | undefined): Promise<ConnectView> {
  const attempt = await findAttempt(cookieValue)
  if (!attempt || (attempt.step !== "signed_in" && attempt.step !== "approving") || !attempt.tid || !attempt.mentraUserId) {
    throw new ConnectRefused("expired")
  }
  const domain = emailDomain(displayAddress(attempt))
  const workspaces = await ownedWorkspaces(attempt)
  const connection = await CompanyConnectionModel.findOne({tid: attempt.tid, status: "connected"}).lean()
  let connected: ConnectView["connected"] = null
  if (connection) {
    const ws = await WorkspaceModel.findOne({workspaceId: connection.workspaceId, status: "active"}).lean()
    if (ws) connected = {workspaceId: ws.workspaceId, name: ws.name, yours: workspaces.some(w => w.workspaceId === ws.workspaceId)}
  }
  const company = domain ? domain.split(".")[0]! : ""
  return {
    step: attempt.step,
    directoryId: attempt.tid,
    admin: {name: attempt.name ?? null, email: displayAddress(attempt)},
    domain,
    connected,
    workspaces,
    startedFromWorkspaceId: attempt.startedFromWorkspaceId ?? null,
    suggestedName: company ? company.charAt(0).toUpperCase() + company.slice(1) : "My company",
  }
}

/** Active workspaces where the Microsoft account, or the Portal account the admin started from, is an Owner. */
async function ownedWorkspaces(attempt: CompanyConnectAttemptRow): Promise<Array<{workspaceId: string; name: string}>> {
  const owners = [attempt.mentraUserId, attempt.startedByMentraUserId].filter((id): id is string => typeof id === "string" && id.length > 0)
  const ids = await WorkspaceMembershipModel.distinct("workspaceId", {mentraUserId: {$in: owners}, status: "active", role: "owner"})
  if (ids.length === 0) return []
  const rows = await WorkspaceModel.find({workspaceId: {$in: ids}, status: "active"}).sort({_id: 1}).lean()
  const list = rows.map(row => ({workspaceId: row.workspaceId, name: row.name}))
  const first = attempt.startedFromWorkspaceId
  return first ? [...list.filter(w => w.workspaceId === first), ...list.filter(w => w.workspaceId !== first)] : list
}

// --- 4. approve ------------------------------------------------------------------------

export async function approveConnect(args: {
  cookieValue: string | undefined
  redirects: ConnectRedirects
  choice: {workspaceId: string} | {newWorkspaceName: string}
}): Promise<{approvalUrl: URL}> {
  const attempt = await findAttempt(args.cookieValue)
  if (!attempt || (attempt.step !== "signed_in" && attempt.step !== "approving") || !attempt.tid) throw new ConnectRefused("expired")
  if (attempt.consentAdmin !== true) throw new ConnectRefused("not_admin")
  let workspaceChoice: string
  let newWorkspaceName: string | null = null
  if ("workspaceId" in args.choice) {
    const owned = await ownedWorkspaces(attempt)
    if (!owned.some(w => w.workspaceId === (args.choice as {workspaceId: string}).workspaceId)) throw new ConnectRefused("workspace_not_allowed")
    workspaceChoice = args.choice.workspaceId
  } else {
    newWorkspaceName = validateName(args.choice.newWorkspaceName)
    workspaceChoice = "new"
  }
  const existing = await CompanyConnectionModel.findOne({tid: attempt.tid, status: "connected"}).lean()
  if (existing && existing.workspaceId !== workspaceChoice) throw new ConnectRefused("already_connected")
  const state = randomToken()
  await CompanyConnectAttemptModel.updateOne(
    {attemptHash: attempt.attemptHash},
    {$set: {step: "approving", state, workspaceChoice, newWorkspaceName, approvalAnsweredAt: null}},
  )
  return {approvalUrl: adminConsentUrl({tid: attempt.tid, redirectUri: args.redirects.approvalRedirectUri, state})}
}

// --- 5. finishApproval -----------------------------------------------------------------

export interface ConnectDone {
  workspaceId: string
  workspaceName: string
  created: boolean
  /**
   * The directory had approved Intune app protection, which this connect's approval dropped: the admin approves it
   * again (`intune-approval.service.ts`), unless a check finds that Microsoft kept it.
   */
  intuneNeedsApproval: boolean
  /** The admin's directory and sign-in name, for that check. */
  directoryId: string
  signInName: string | null
}

/** Whether Mentra's app is approved in a directory, and when it isn't, what Microsoft's answer said. Never the token. */
export type DirectoryApproval =
  | {approved: true}
  | {approved: false; why: "microsoft_refused"; microsoftError: string | null; microsoftCodes: number[]}
  | {approved: false; why: "no_connect_role" | AppTokenProblem; roles: string[]; token: AppTokenReading["claims"]}

/**
 * Whether Mentra's app is approved in directory `tid`: a new app token there, never a cached one, carries the
 * `Connect` role. Every "no" is logged with why, so a refused connect can be told apart from Microsoft's side.
 * Throws IdentityProviderUnavailableError when Microsoft can't be reached.
 */
export async function directoryApproval(tid: string): Promise<DirectoryApproval> {
  let result: DirectoryApproval
  try {
    const reading = readAppToken(await ownAppToken(tid), tid, microsoftApp().clientId)
    if (!reading.problem && reading.roles.includes(CONNECT_ROLE)) return {approved: true}
    result = {approved: false, why: reading.problem ?? "no_connect_role", roles: reading.roles, token: reading.claims}
  } catch (err) {
    // AADSTS700016: the app isn't in the directory at all (never approved, or removed). Any refusal means "no".
    if (!(err instanceof MicrosoftRefused)) throw err
    result = {approved: false, why: "microsoft_refused", microsoftError: err.error, microsoftCodes: err.codes}
  }
  logger.warn({tid, ...result}, "Mentra isn't approved in the directory")
  return result
}

/** Why Microsoft's approval page came back with an error, when the directory hasn't approved Mentra either. */
function approvalErrorRefusal(code: string | null, description: string | undefined): ConnectRefusal {
  // AADSTS90094: the person can't grant the permissions (not an admin who can approve them).
  if (code === "AADSTS90094") return "not_admin"
  return saysServiceMissing(code, description, {appId: ACS_APP_ID, name: "Azure Communication Services"}) ? "calling_service_missing" : "approval_declined"
}

/**
 * Whether Microsoft's error establishes that the directory doesn't have `service`, which an admin can add. Anything less
 * certain is no: the admin then gets Microsoft's code, not steps that may not help.
 *   - AADSTS650052 means a service has no service principal in the directory, and names it by application ID. It isn't
 *     this service when the ID is another's (Mentra's own API, say); older messages name none.
 *   - AADSTS65005 is also a request that doesn't match the app's registration, which nothing in the directory fixes. So it
 *     counts only when it names this service and says it isn't available in the organization.
 * https://learn.microsoft.com/entra/identity/enterprise-apps/application-sign-in-unexpected-user-consent-error
 */
export function saysServiceMissing(code: string | null, description: string | undefined, service: {appId: string; name: string}): boolean {
  const text = (description ?? "").toLowerCase()
  if (code === "AADSTS650052") {
    const named = /service\s+['"]([0-9a-f-]{36})['"]/.exec(text)?.[1]
    return named === undefined || named === service.appId
  }
  if (code === "AADSTS65005") {
    return (text.includes(service.appId) || text.includes(service.name.toLowerCase())) && /(isn['\u2019]t|is not) available in your organi[sz]ation/.test(text)
  }
  return false
}

export async function finishConnectApproval(args: {
  cookieValue: string | undefined
  query: {state?: string; error?: string; error_description?: string}
}): Promise<ConnectDone> {
  const attempt = await findAttempt(args.cookieValue)
  if (!attempt || attempt.step !== "approving" || !args.query.state || args.query.state !== attempt.state || !attempt.tid || !attempt.oid || !attempt.mentraUserId) {
    throw new ConnectRefused("expired")
  }
  // Each approval answer is read once: the page starts the approval again for another try, or checks again after a
  // success Core couldn't see yet.
  await CompanyConnectAttemptModel.updateOne(
    {attemptHash: attempt.attemptHash},
    {$set: {state: randomToken(), step: "signed_in", approvalAnsweredAt: args.query.error ? null : new Date()}},
  )
  // The person connecting must be able to approve Mentra themselves (checked at sign-in); the directory's approval,
  // below, is the other half.
  if (attempt.consentAdmin !== true) throw new ConnectRefused("not_admin")
  if (args.query.error) {
    const code = microsoftErrorCode(args.query.error_description) ?? microsoftErrorCode(args.query.error)
    // The approval may have happened even so (the person came back by another way): the role decides below.
    if (!(await directoryApproval(attempt.tid)).approved) throw new ConnectRefused(approvalErrorRefusal(code, args.query.error_description), code)
    // The Connect role is an earlier approval's: this one granted nothing, so what the directory approved stays.
    return completeConnect(attempt, {granted: false})
  } else if (!(await directoryApproval(attempt.tid)).approved) {
    // Microsoft said it approved, and the person can approve: an admin. Microsoft hasn't put the role in its app
    // tokens yet, or the approval didn't take; the page offers to check again.
    throw new ConnectRefused("approval_pending")
  }
  return completeConnect(attempt, {granted: true})
}

/**
 * "Check again", after `approval_pending`: the same attempt, whose approval Microsoft answered with success, is
 * checked with a new app token, and connects once the role is there. Bound to the attempt's cookie, like every step.
 */
export async function checkConnectApproval(cookieValue: string | undefined): Promise<ConnectDone> {
  const attempt = await findAttempt(cookieValue)
  if (!attempt || attempt.step !== "signed_in" || !attempt.approvalAnsweredAt || !attempt.workspaceChoice || !attempt.tid || !attempt.oid || !attempt.mentraUserId) {
    throw new ConnectRefused("expired")
  }
  if (attempt.consentAdmin !== true) throw new ConnectRefused("not_admin")
  if (!(await directoryApproval(attempt.tid)).approved) throw new ConnectRefused("approval_pending")
  // Only an attempt whose approval Microsoft answered with success gets here (`approvalAnsweredAt`).
  return completeConnect(attempt, {granted: true})
}

/**
 * Links the attempt's directory to its workspace, now that both proofs hold, and spends the attempt. `granted`: Microsoft's
 * approval page answered with success, so the directory approved everything the registration lists now; otherwise the
 * permissions it approved before stay recorded as they were.
 */
async function completeConnect(attempt: CompanyConnectAttemptRow, {granted}: {granted: boolean}): Promise<ConnectDone> {
  const tid = attempt.tid!
  if (!attempt.oid || !attempt.mentraUserId) throw new ConnectRefused("expired")
  // `email` names the admin in the workspace (their verified email, else their sign-in name); it is display only.
  const admin = {mentraUserId: attempt.mentraUserId, email: displayAddress(attempt)}
  const verified = attempt.emailVerified === true && attempt.email ? attempt.email : null
  const actor: Actor & {kind: "user"} = {
    kind: "user",
    mentraUserId: admin.mentraUserId,
    email: verified,
    emailVerified: verified !== null,
    isOrganizationAdmin: false,
    // The admin signed in with the directory they connect: it vouches for them, with or without an email.
    directoryId: tid,
  }
  const now = new Date()
  const done = await withTransaction(async session => {
    let workspaceId: string
    let workspaceName: string
    let created = false
    if (attempt.workspaceChoice === "new") {
      try {
        assertMayCreateWorkspace(actor)
      } catch {
        throw new ConnectRefused("creation_not_allowed")
      }
      const inserted = await insertWorkspace(session, actor, {name: attempt.newWorkspaceName ?? "My company", automatic: false, ownerEmail: admin.email})
      workspaceId = inserted.workspace.workspaceId
      workspaceName = inserted.workspace.name
      created = true
      await yieldAutomaticWorkspace(session, actor, admin.mentraUserId, {except: workspaceId})
    } else {
      const owned = await ownedWorkspaces(attempt)
      const chosen = owned.find(w => w.workspaceId === attempt.workspaceChoice)
      if (!chosen) throw new ConnectRefused("workspace_not_allowed")
      workspaceId = chosen.workspaceId
      workspaceName = chosen.name
      // Writes the workspace, so a deletion at the same moment conflicts with this and one of the two retries: the
      // deletion then disconnects the directory, or this finds the workspace gone.
      await touchWorkspace(session, workspaceId).catch(err => {
        throw err instanceof WorkspaceError ? new ConnectRefused("workspace_not_allowed") : err
      })
      await makeOwner(session, workspaceId, admin)
    }
    const existing = await CompanyConnectionModel.findOne({tid}).session(session).lean()
    if (existing?.status === "connected" && existing.workspaceId !== workspaceId) throw new ConnectRefused("already_connected")
    const domain = emailDomain(displayAddress(attempt))
    const hadIntune = existing?.intuneNeedsApproval === true || existing?.approvedPermissions?.includes(COMPANY_INTUNE_APPROVED_PERMISSION) === true
    const intuneNeedsApproval = granted ? hadIntune : existing?.intuneNeedsApproval === true
    await CompanyConnectionModel.updateOne(
      {tid},
      {
        $set: {
          workspaceId,
          status: "connected",
          domain: domain && !isPersonalDomain(domain) ? domain : null,
          connectedByMentraUserId: admin.mentraUserId,
          connectedAt: existing?.status === "connected" ? existing.connectedAt : now,
          approvalCheckedAt: now,
          disconnectedAt: null,
          // Microsoft's approval page granted everything the registration lists now, and dropped a separate Intune
          // approval. It can't ask for that one too: the Connect role needs the registration's whole list, which
          // Microsoft doesn't combine with a permission outside it.
          ...(granted ? {approvedPermissions: [...COMPANY_APPROVED_PERMISSIONS], intuneNeedsApproval} : {}),
        },
      },
      {upsert: true, session},
    )
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: existing?.status === "connected" ? "company_sign_in.reconnected" : "company_sign_in.connected",
      actor: {kind: "user", mentraUserId: admin.mentraUserId, ...(admin.email ? {email: admin.email} : {})},
      target: {workspaceId, directoryId: tid},
      before: existing ? {status: existing.status} : {status: null},
      after: {status: "connected", ...(domain ? {domain} : {})},
    })
    return {workspaceId, workspaceName, created, intuneNeedsApproval, directoryId: tid, signInName: attempt.username ?? null}
  })
  await recordSignIn({
    mentraUserId: admin.mentraUserId,
    tenantId: microsoftTenantId(tid),
    sourceId: MICROSOFT_SOURCE_ID,
    subject: attempt.oid,
    email: attempt.email ?? null,
    emailVerified: attempt.emailVerified ?? false,
    name: attempt.name ?? null,
    signInName: attempt.username ?? null,
    authTime: now,
  })
  // Its people may sign in at once, on this Core server and not only once the state it kept runs out.
  forgetDirectoryState(tid)
  await CompanyConnectAttemptModel.deleteOne({attemptHash: attempt.attemptHash})
  logger.info({tid, workspaceId: done.workspaceId, created: done.created}, "company directory connected")
  return done
}

/** Make the admin an Owner of a workspace they chose: a new membership, or their existing one raised to Owner. */
async function makeOwner(
  session: import("mongoose").ClientSession,
  workspaceId: string,
  admin: {mentraUserId: string; email: string | null},
): Promise<void> {
  const membership = await WorkspaceMembershipModel.findOne({workspaceId, mentraUserId: admin.mentraUserId, status: "active"}).session(session).lean()
  if (membership?.role === "owner") return
  const updated = await bumpRevision(session, workspaceId, undefined)
  const now = new Date()
  if (membership) {
    await WorkspaceMembershipModel.updateOne(
      {membershipId: membership.membershipId},
      {$set: {role: "owner"}, $push: {roleHistory: roleEntry("owner", now, updated.authorizationRevision)}},
      {session},
    )
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "membership.role_changed",
      actor: {kind: "system"},
      target: {membershipId: membership.membershipId, mentraUserId: admin.mentraUserId, email: admin.email},
      before: {role: membership.role},
      after: {role: "owner", via: "company_sign_in"},
    })
    return
  }
  await yieldAutomaticWorkspace(session, {kind: "system"}, admin.mentraUserId, {except: workspaceId})
  const membershipId = `wm_${ulid()}`
  await WorkspaceMembershipModel.create(
    [
      {
        membershipId,
        workspaceId,
        mentraUserId: admin.mentraUserId,
        email: admin.email,
        role: "owner",
        roleHistory: [roleEntry("owner", now, updated.authorizationRevision)],
        status: "active",
        startedAt: now,
      },
    ],
    {session},
  )
  await recordWorkspaceEvent(session, {
    workspaceId,
    action: "membership.added",
    actor: {kind: "system"},
    target: {membershipId, mentraUserId: admin.mentraUserId, email: admin.email},
    before: {role: null},
    after: {role: "owner", via: "company_sign_in"},
  })
}

/** The AADSTS code in Microsoft's error text, e.g. "AADSTS65004"; null when there is none. */
export function microsoftErrorCode(text: string | undefined): string | null {
  if (!text) return null
  const match = /AADSTS\d{5,6}/.exec(text)
  return match ? match[0] : null
}
