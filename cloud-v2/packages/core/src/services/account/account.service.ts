/**
 * @fileoverview Account orchestration: Mentra's first-party consumer identity
 * provider, running in-process as its own "OEM backend" (issue 019).
 *
 * Verifies credentials via GoTrue (server side, transient), then mints a
 * `mentra` subject token and feeds it through the SAME createSession path OEMs
 * use, so the device only ever receives a Cloud V2 session. No Supabase
 * material reaches the client.
 */
import type {TokenResponse} from "../../types/oauth.types"
import {createSession, mintAccountSubjectToken, revokeAllSessionsForUser} from "../session.service"
import {findOrCreateUser} from "../user.service"
import {sendEmail} from "../email/email.service"
import * as gotrue from "./gotrue.client"
import {SupportProfileModel} from "../../models/support-profile.model"
import {SigninIdentityModel} from "../../models/signin-identity.model"
import {UserModel} from "../../models/user.model"
import {CompanyConnectionModel} from "../../models/company-connection.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {withTransaction} from "../../connections/mongo.connection"
import {countActiveOwnersOf, touchWorkspace} from "../workspaces/workspace.service"
import * as otc from "./one-time-code.service"
import {AccountError} from "./account-error"
import {lockTimes, tryAgain, withAccountLock, type AccountLock} from "./account-lock"
import {requireStandingSignIn} from "./subject-session"
import {forgetAccountEmail, markAccountEmailChanged} from "./account-email.service"
import {removeDeletedUserFromWorkspaces} from "../workspaces/account-deletion.service"
import {MENTRA_TENANT_ID} from "../signin/config"
import {IdentityProviderUnavailableError} from "../signin/idp-tokens"
import {recordCompanyAccountDeletion} from "../microsoft/company-account-deletion.service"
import {directoryOfTenant, verifySessionToken} from "../microsoft/tokens"
import {ulid} from "ulid"
import type {ClientSession} from "mongoose"
import {createLogger} from "@mentra/cloud-shared"

const logger = createLogger("core").child({service: "account.service"})

const RESET_CODE_TTL_SEC = 15 * 60
const DELETE_CODE_TTL_SEC = 15 * 60
const EMAIL_CHANGE_CODE_TTL_SEC = 15 * 60
/** How recent the Microsoft sign-in that confirms a company account's deletion must be. */
const COMPANY_DELETION_SIGN_IN_MAX_AGE_SEC = 10 * 60
/** The key a deleted company account is moved to, which no directory's object ID can ever be. */
const DELETED_COMPANY_KEY_PREFIX = "deleted_"

/** Turn a verified GoTrue identity into a Cloud V2 session (the shared tail of
 * login and oauth). */
async function sessionForIdentity(identity: gotrue.GotrueIdentity, signInStartedAt: Date): Promise<TokenResponse> {
  const subjectToken = await mintAccountSubjectToken({tenantUserId: identity.id})
  return createSession({subjectToken, signInStartedAt})
}

export async function signup(email: string, password: string): Promise<void> {
  await gotrue.signUp(email, password)
  // Confirmed duplicates surface as email_taken; only verification flows succeed.
}

export async function resendVerification(email: string): Promise<void> {
  await gotrue.resendVerification(email)
}

export async function login(email: string, password: string): Promise<TokenResponse> {
  const startedAt = new Date()
  const identity = await gotrue.verifyPassword(email, password)
  return sessionForIdentity(identity, startedAt)
}

/** Identity for GET /me. `mentraUserId` comes from the access token; email /
 * name / avatar come from GoTrue keyed on the Supabase id (our tenantUserId). */
export async function me(
  mentraUserId: string,
  tenantUserId: string,
): Promise<{mentraUserId: string; email: string | null; name?: string; avatarUrl?: string}> {
  const gt = await gotrue.getUserById(tenantUserId).catch(() => null)
  return {
    mentraUserId,
    email: gt?.email ?? null,
    name: gt?.name,
    avatarUrl: gt?.avatarUrl,
  }
}

export async function requestPasswordReset(email: string): Promise<void> {
  const user = await gotrue.findUserByEmail(email)
  if (!user) return // uniform: pretend success (anti-enumeration)
  const code = await otc.issueEmailCode({
    purpose: "password_reset",
    subject: email.toLowerCase(),
    ttlSec: RESET_CODE_TTL_SEC,
    payload: {userId: user.id},
  })
  await sendEmail({
    to: email,
    subject: "Your Mentra password reset code",
    html: `<p>Your password reset code is <b>${code}</b>. It expires in 15 minutes.</p>`,
  })
}

/**
 * Reset a password with an emailed code. Every session of the person ends
 * (`revokeAllSessionsForUser`). The Mentra App is then signed in fresh; the
 * sign-in page passes `signIn: false`, gets no phone session, and the person
 * signs in again through Core's sign-in server.
 */
export async function resetPassword(email: string, code: string, newPassword: string, opts: {signIn: false}): Promise<null>
export async function resetPassword(email: string, code: string, newPassword: string, opts?: {signIn?: true}): Promise<TokenResponse>
export async function resetPassword(email: string, code: string, newPassword: string, opts: {signIn?: boolean} = {}): Promise<TokenResponse | null> {
  const subject = email.toLowerCase()
  const userId = ((await otc.peekResetCode(code, subject))?.payload as {userId?: string} | undefined)?.userId
  if (!userId) throw codeInvalid()
  const user = await findOrCreateUser({tenantId: "mentra", tenantUserId: userId})
  await withAccountLock({mentraUserId: user.mentraUserId, waitMs: lockTimes.resetWaitMs, first: true}, async lock => {
    // The code proves the mailbox it was sent to: it counts while that is the account's address.
    if ((await accountEmail(userId)).toLowerCase() !== subject) throw codeInvalid()
    await otc.consumeCode({code, purpose: "password_reset", expectSubject: subject})
    await cancelEmailChanges(user.mentraUserId)
    // Reset kills ALL existing sessions, then logs the user in fresh. Revoke
    // before minting so the new session is the only survivor.
    await setPasswordAndEndSessions(lock, {mentraUserId: user.mentraUserId, tenantUserId: userId, newPassword})
  })
  if (opts.signIn === false) return null
  const startedAt = new Date()
  const identity = await gotrue.verifyPassword(email, newPassword)
  return sessionForIdentity(identity, startedAt)
}

export async function changePassword(
  mentraUserId: string,
  tenantUserId: string,
  currentPassword: string,
  newPassword: string,
  email: string,
  currentSessionId?: string,
): Promise<void> {
  await withAccountLock({mentraUserId, waitMs: lockTimes.changeWaitMs}, async lock => {
    if (currentSessionId) await requireOpenPhoneSession(mentraUserId, currentSessionId)
    // Re-verify the current password before allowing a change.
    await gotrue.verifyPassword(email, currentPassword)
    await cancelEmailChanges(mentraUserId)
    await setPasswordAndEndSessions(lock, {mentraUserId, tenantUserId, newPassword, exceptSessionId: currentSessionId})
  })
}

/**
 * Set the password and end the person's sessions, all but `exceptSessionId`.
 * What has to end is on the person's record before the password is set, so a
 * failure or a stop in between leaves it to `finishDueSessionEnds`. Without a
 * clear answer the password may still have changed, so they end then too.
 */
async function setPasswordAndEndSessions(
  lock: AccountLock,
  args: {mentraUserId: string; tenantUserId: string; newPassword: string; exceptSessionId?: string},
): Promise<void> {
  const {mentraUserId, exceptSessionId} = args
  const earlier = (await UserModel.findOne({mentraUserId}).lean())?.sessionEndDue
  // An earlier change that still has to end this session as well: then it isn't kept.
  const keeps = exceptSessionId && (!earlier || earlier.exceptSessionId === exceptSessionId)
  const due = {id: ulid(), ...(keeps ? {exceptSessionId} : {})}
  // Only while the lock is held: what a later change has put there stays.
  const recorded = await UserModel.findOneAndUpdate(lock.whileHeld, {$set: {sessionEndDue: due}}).lean()
  if (!recorded) throw tryAgain("the change took too long and was not made, try again")
  let asked = false
  const endSessions = () => endDueSessions(mentraUserId, due)
  try {
    await lock.write(signal => {
      asked = true
      return gotrue.setPassword(args.tenantUserId, args.newPassword, signal)
    }, endSessions)
  } catch (err) {
    // The password was not set: nothing new has to end, only what was due before.
    if (!asked || (err instanceof AccountError && err.httpStatus < 500)) {
      await UserModel.updateOne(
        {mentraUserId, "sessionEndDue.id": due.id},
        earlier ? {$set: {sessionEndDue: earlier}} : {$unset: {sessionEndDue: 1}},
      )
    }
    throw err
  }
  await endSessions()
}

async function endDueSessions(mentraUserId: string, due: {id?: string | null; exceptSessionId?: string | null}): Promise<void> {
  await revokeAllSessionsForUser({mentraUserId, exceptSessionId: due.exceptSessionId ?? undefined})
  await UserModel.updateOne({mentraUserId, "sessionEndDue.id": due.id}, {$unset: {sessionEndDue: 1}})
}

/**
 * End the sessions a new password left behind, for at most `limit` accounts.
 * It takes the account's lock, so it never steps into a change under way; an
 * account that is busy, or fails, is left to the next sweep.
 */
export async function finishDueSessionEnds(limit = 25): Promise<{ended: string[]; left: string[]}> {
  const accounts = await UserModel.find({"sessionEndDue.id": {$exists: true}})
    .sort({"sessionEndDue.id": 1})
    .limit(limit)
    .select({mentraUserId: 1})
    .lean()
  const ended: string[] = []
  const left: string[] = []
  for (const {mentraUserId} of accounts) {
    try {
      await withAccountLock({mentraUserId, waitMs: 0}, async () => {
        const due = (await UserModel.findOne({mentraUserId}).lean())?.sessionEndDue
        if (due) await endDueSessions(mentraUserId, due)
      })
      ended.push(mentraUserId)
    } catch (err) {
      left.push(mentraUserId)
      logger.warn({errorName: (err as Error)?.name, mentraUserId}, "sessions not ended yet; the next sweep retries")
    }
  }
  return {ended, left}
}

/** A new password or a revocation ends every email change under way, wherever it has got to (`confirmEmailChange`). */
async function cancelEmailChanges(mentraUserId: string): Promise<void> {
  await UserModel.updateOne({mentraUserId}, {$set: {emailChangesCancelledAt: new Date()}})
}

/** The account's address as Supabase has it now. */
async function accountEmail(tenantUserId: string): Promise<string> {
  const email = (await gotrue.getUserById(tenantUserId))?.email
  if (!email) throw new AccountError("server_error", "account directory unavailable, try again", 503)
  return email
}

const codeInvalid = () => new AccountError("code_invalid", "code is invalid, expired, or already used", 400)

/** The phone session itself, not only its access token, must be open, whatever the session check is set to. */
export function requireOpenPhoneSession(mentraUserId: string, sessionId: string): Promise<void> {
  return requireStandingSignIn({kind: "phone", sessionId}, {mentraUserId, tenantId: MENTRA_TENANT_ID})
}

/**
 * Step 1 of the email change: re-verify the password, then email a one-time
 * code to the NEW address. The change is only applied by `confirmEmailChange`,
 * so the user must prove they control the new inbox first. (The GoTrue admin
 * update applies immediately with no confirmation, so core owns this flow with
 * the same code mechanism as password reset and account deletion.)
 */
export async function requestEmailChange(
  tenantUserId: string,
  currentEmail: string,
  password: string,
  newEmail: string,
): Promise<void> {
  const requestedAt = Date.now()
  await gotrue.verifyPassword(currentEmail, password)
  // If the address already belongs to an account, silently no-op: the caller
  // returns the uniform "verification_sent" either way (anti-enumeration).
  const taken = await gotrue.findUserByEmail(newEmail)
  if (taken) return
  const code = await otc.issueEmailCode({
    purpose: "email_change",
    subject: tenantUserId,
    ttlSec: EMAIL_CHANGE_CODE_TTL_SEC,
    payload: {newEmail, requestedAt},
  })
  await sendEmail({
    to: newEmail,
    subject: "Confirm your new Mentra email address",
    html: `<p>Your email change code is <b>${code}</b>. It expires in 15 minutes. If you did not request this, ignore this email.</p>`,
  })
}

/**
 * Step 2: consume the code (bound to this user) and apply the new address. Core's
 * copy of the account's email (`account-email.service.ts`) is then marked for a
 * check, so its next lookup reads the address the directory ended with and Fleet
 * shows it within minutes; should that write fail, the copy's daily check picks
 * the change up, and the change itself stands.
 *
 * A change requested before the person's last revocation or new password is
 * refused like an unknown code. One that begins while the address is being
 * applied comes after the change, which then stands. So does a change that got
 * no clear answer, if it landed.
 */
export async function confirmEmailChange(mentraUserId: string, tenantUserId: string, code: string, sessionId?: string): Promise<void> {
  await withAccountLock({mentraUserId, waitMs: lockTimes.changeWaitMs}, async lock => {
    if (sessionId) await requireOpenPhoneSession(mentraUserId, sessionId)
    const {payload, createdAt} = await otc.consumeCode({code, purpose: "email_change", expectSubject: tenantUserId})
    const {newEmail, requestedAt = createdAt.getTime()} = (payload ?? {}) as {newEmail?: string; requestedAt?: number}
    if (!newEmail) throw codeInvalid()
    const user = await UserModel.findOne({mentraUserId}).lean()
    if (requestedAt <= Math.max(user?.webSignInsRevokedAt?.getTime() ?? 0, user?.emailChangesCancelledAt?.getTime() ?? 0)) throw codeInvalid()
    try {
      await lock.write(signal => gotrue.setEmail(tenantUserId, newEmail, signal))
    } catch (err) {
      // Without a clear answer the address may have changed all the same.
      if (!(err instanceof AccountError && err.httpStatus < 500)) await checkEmailAgain(mentraUserId)
      throw err
    }
  })
  await checkEmailAgain(mentraUserId)
}

async function checkEmailAgain(mentraUserId: string): Promise<void> {
  try {
    await markAccountEmailChanged(mentraUserId)
  } catch (err) {
    logger.warn({errorName: (err as Error)?.name, mentraUserId}, "changed email not marked for a check; the daily check will pick it up")
  }
}

export async function requestAccountDeletion(email: string, tenantUserId: string): Promise<void> {
  const code = await otc.issueEmailCode({
    purpose: "account_deletion",
    subject: tenantUserId,
    ttlSec: DELETE_CODE_TTL_SEC,
  })
  await sendEmail({
    to: email,
    subject: "Confirm your Mentra account deletion",
    html: `<p>Your account deletion code is <b>${code}</b>. It expires in 15 minutes. If you did not request this, ignore this email.</p>`,
  })
}

/**
 * Confirm the deletion of the signed-in person's account with the emailed code.
 *
 * Deletion is durable and forward-only. Confirming sets the tombstone
 * (`supportTelemetryDeletedAt`), once, and nothing ever lifts it: from then on
 * the account is deleted and no principal (`isDeletedAccount`). Sign-in, token
 * exchange and refresh, portal sessions, identity-provider tokens and the keys
 * it created are refused, and nothing can give it workspace access again. It
 * also stops new support writes before the profile is removed; a PostHog
 * capture already in flight may still deliver, and delivered analytics data is
 * governed by that project's retention/deletion policy.
 *
 * The rest (`finishAccountDeletion`) runs right away and, should any step fail
 * or the process stop, again from Core's own sweep (`startAccountDeletionCompletion`)
 * until it is recorded as complete. The person never signs in again to retry,
 * so a failure there does not fail the confirmation: the deletion is accepted.
 *
 * OPEN DECISION (deferred, revisit in a future PR): the Mongo users row
 * ({mentraUserId, tenantId, tenantUserId}) is intentionally kept as a tombstone
 * for identifier stability and audit lineage. If we want gone-means-gone,
 * hard-delete it once the deletion is complete.
 *
 * Cloud V1 is a different system with its own database; its data lifecycle is
 * not a cloud-v2 concern and no code here talks to it.
 */
export async function confirmAccountDeletion(mentraUserId: string, tenantUserId: string, code: string): Promise<void> {
  await otc.consumeCode({code, purpose: "account_deletion", expectSubject: tenantUserId})
  await acceptDeletion(mentraUserId)
}

/**
 * Delete a company account's Mentra data (an `entra:<tid>` account, which company sign-in made). It is the
 * deletion of a Mentra account, step for step (`confirmAccountDeletion`), except that there's no email code: a
 * company person may have no mailbox, and their Microsoft account is their company's, which Mentra never deletes.
 * Instead the phone confirms with a Microsoft token for the same person, issued in the last ten minutes, which it
 * asks Microsoft for at that moment: the Core session alone isn't enough, as a code is for a Mentra account.
 *
 * Afterwards the person can sign in to Microsoft again, as anyone of a connected directory can, and gets a new,
 * empty Mentra account (`finishAccountDeletion` moves the deleted one off their key). Their company's workspace
 * adds them as a member again, unless an Owner or Admin had removed them from it: that removal is the workspace's,
 * and stays (`reownRemovals`).
 */
export async function deleteCompanyAccount(mentraUserId: string, microsoftToken: string): Promise<void> {
  const user = await UserModel.findOne({mentraUserId}).lean()
  const tid = user ? directoryOfTenant(user.tenantId) : null
  if (!user || !tid) throw new AccountError("unauthorized_client", "only a company account deletes its data here", 403)
  let person: Awaited<ReturnType<typeof verifySessionToken>>
  try {
    person = await verifySessionToken(microsoftToken)
  } catch (err) {
    if (err instanceof IdentityProviderUnavailableError) throw err
    throw new AccountError("invalid_grant", "the Microsoft sign-in was refused", 400)
  }
  if (person.tid !== tid || person.oid !== user.tenantUserId) {
    throw new AccountError("invalid_grant", "the Microsoft sign-in is someone else's", 403)
  }
  // When the person last actually signed in: `auth_time`, which Mentra's app registration asks Microsoft for and a
  // silent renewal doesn't change. A token without it proves no new sign-in, so it's refused like an old one.
  const age = person.authTime === null ? Infinity : Date.now() / 1000 - person.authTime
  if (age > COMPANY_DELETION_SIGN_IN_MAX_AGE_SEC) {
    throw new AccountError("invalid_grant", "the Microsoft sign-in is too old; sign in again", 400)
  }
  await withTransaction(async session => {
    await assertNotLastOwnerOfConnectedWorkspace(session, mentraUserId)
    await setDeletionTombstone(mentraUserId, session)
  })
  logger.info({mentraUserId, tenantId: user.tenantId}, "company account deletion confirmed")
  await finishNowOrFromSweep(mentraUserId)
}

/**
 * Refuse when the person is the only live Owner of a workspace with a connected Microsoft directory. Deleting them
 * would leave the directory's people signing in to a workspace that nobody can manage or disconnect, and the
 * directory's admin can't connect it anywhere else while it's connected. So a company account is asked to hand over
 * first. A Mentra account's deletion is never refused for a workspace (`account-deletion.service.ts`), and a
 * company account's otherwise isn't either.
 *
 * Run in the transaction that sets the tombstone, and it writes each of those workspaces (`touchWorkspace`), as every
 * membership change does: a concurrent demotion, removal or other Owner's deletion conflicts with it, and whichever
 * retries sees the other and is refused (`assertNotLastOwner` counts a tombstoned account as no Owner).
 */
async function assertNotLastOwnerOfConnectedWorkspace(session: ClientSession, mentraUserId: string): Promise<void> {
  const owned = await WorkspaceMembershipModel.distinct("workspaceId", {mentraUserId, status: "active", role: "owner"}).session(session)
  if (owned.length === 0) return
  const connected: string[] = await CompanyConnectionModel.distinct("workspaceId", {workspaceId: {$in: owned}, status: "connected"}).session(session)
  if (connected.length === 0) return
  const owners = await countActiveOwnersOf(connected, session)
  // The person is still a live Owner here: someone else has to be one too.
  if (connected.some(workspaceId => (owners.get(workspaceId) ?? 0) <= 1)) {
    throw new AccountError(
      "last_owner",
      "you are the only Owner of a workspace a Microsoft directory is connected to: make someone else an Owner, or delete the workspace, first",
      409,
    )
  }
  for (const workspaceId of connected) await touchWorkspace(session, workspaceId)
}

/** Set the tombstone (only the first confirmation sets the time), then finish the deletion now or from the sweep. */
async function acceptDeletion(mentraUserId: string): Promise<void> {
  await setDeletionTombstone(mentraUserId)
  await finishNowOrFromSweep(mentraUserId)
}

async function setDeletionTombstone(mentraUserId: string, session?: ClientSession): Promise<void> {
  await UserModel.updateOne({mentraUserId, supportTelemetryDeletedAt: null}, {$set: {supportTelemetryDeletedAt: new Date()}}, {session})
}

async function finishNowOrFromSweep(mentraUserId: string): Promise<void> {
  try {
    await finishAccountDeletion(mentraUserId)
  } catch (err) {
    logger.warn({err, mentraUserId}, "account deletion will be finished by the deletion sweep")
  }
}

/**
 * Run every step of a confirmed deletion and record its completion. Each step is
 * idempotent, so a repeat (a retry, a concurrent confirmation, the sweep) is
 * harmless, and completion is recorded once. Order:
 *  1. end V2 sessions, portal sessions and the identity provider's sessions;
 *  2. end workspace memberships, and revoke what the person created
 *     (`removeDeletedUserFromWorkspaces`), before the account directory is
 *     asked: a deleted account must never be left holding workspace access;
 *  3. remove the operational support profile/outbox and the person's sign-in
 *     identity, and clear Core's copy of their email (`account_emails`, whose
 *     emptied row stays as a fence against a lookup still in flight);
 *  4. on hosted Core, delete the account in the account directory (GoTrue).
 *     Everything else human-identifying (email, password, name) lives there.
 *     A company account (`entra:<tid>`) has none there: instead its row moves
 *     off the person's key in their directory (`tenantUserId`, their `oid`) to
 *     `deleted_<ulid>`, so Core keeps no link to them and their next sign-in
 *     makes a new account, as a new sign-up does after a Mentra account's
 *     deletion. A phone's silent renewal is no sign-in and makes none
 *     (`recordCompanyAccountDeletion`, a hash of the key, kept 90 days).
 * Throws when a step fails; the deletion stays pending and the sweep retries it.
 * A users row without a tombstone is no deletion and is left alone.
 */
export async function finishAccountDeletion(mentraUserId: string): Promise<"completed" | "not_deleted"> {
  const user = await UserModel.findOne({mentraUserId}).lean()
  if (!user?.supportTelemetryDeletedAt) return "not_deleted"
  if (user.accountDeletionCompletedAt) return "completed"
  await revokeAllSessionsForUser({mentraUserId})
  await removeDeletedUserFromWorkspaces(mentraUserId)
  await SupportProfileModel.deleteOne({mentraUserId})
  // How the person last signed in to Core's sign-in server, email included.
  await SigninIdentityModel.deleteOne({mentraUserId})
  // Core's copy of the account's email: cleared, and fenced against a lookup still in flight.
  await forgetAccountEmail(mentraUserId)
  if (user.tenantId === MENTRA_TENANT_ID) await gotrue.deleteUser(user.tenantUserId)
  if (directoryOfTenant(user.tenantId) && !user.tenantUserId.startsWith(DELETED_COMPANY_KEY_PREFIX)) {
    // Before the row leaves the key: from then on a silent renewal would look like a first sign-in.
    await recordCompanyAccountDeletion(user.tenantId, user.tenantUserId, user.supportTelemetryDeletedAt)
    await UserModel.updateOne(
      {mentraUserId, tenantUserId: user.tenantUserId},
      {$set: {tenantUserId: `${DELETED_COMPANY_KEY_PREFIX}${ulid()}`}},
    )
  }
  // The age the person declared goes with the rest of their account.
  await UserModel.updateOne(
    {mentraUserId, accountDeletionCompletedAt: null},
    {$set: {accountDeletionCompletedAt: new Date(), declaredAge: null, declaredAgeAt: null}},
  )
  return "completed"
}

/**
 * Finish deletions that were confirmed but not completed, oldest first, at most
 * `limit` per call. One account's failure is logged and does not stop the others.
 */
export async function finishPendingAccountDeletions(limit = 25): Promise<{completed: string[]; failed: string[]}> {
  const pending = await UserModel.find({
    supportTelemetryDeletedAt: {$gt: new Date(0)},
    accountDeletionCompletedAt: null,
  })
    .sort({supportTelemetryDeletedAt: 1})
    .limit(limit)
    .select({mentraUserId: 1})
    .lean()
  const completed: string[] = []
  const failed: string[] = []
  for (const {mentraUserId} of pending) {
    try {
      await finishAccountDeletion(mentraUserId)
      completed.push(mentraUserId)
    } catch (err) {
      failed.push(mentraUserId)
      logger.warn({err, mentraUserId}, "account deletion is not finished yet; the next sweep retries")
    }
  }
  return {completed, failed}
}

/**
 * Sweep for unfinished deletions, and for sessions a new password still has to
 * end, once now and then every `intervalMs`, so what a crash or an outage
 * interrupted completes on its own. Returns a stop function that waits for a sweep in progress.
 */
export function startAccountDeletionCompletion(intervalMs = 60_000): () => Promise<void> {
  let stopped = false
  let active: Promise<unknown> | undefined
  const tick = () => {
    if (stopped || active) return
    active = Promise.all([
      finishPendingAccountDeletions().catch(err => logger.warn({err}, "account deletion sweep failed; it runs again shortly")),
      finishDueSessionEnds().catch(err => logger.warn({err}, "session end sweep failed; it runs again shortly")),
    ])
      .finally(() => {
        active = undefined
      })
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  tick()
  return async () => {
    stopped = true
    clearInterval(timer)
    await active
  }
}

export {gotrue, otc}
