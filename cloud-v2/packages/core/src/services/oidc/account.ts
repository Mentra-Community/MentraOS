/**
 * @fileoverview The person behind a provider session or token.
 *
 * Core's sign-in server, its access tokens and its userinfo accept a person
 * only while Core still does: the account exists and is not deleted, the
 * sign-in (or token) is not from before their `webSignInsRevokedAt`, and the
 * sign-in source they used is still configured.
 *
 * A company person (`entra:<tid>`) is accepted for an hour after they signed
 * in with Microsoft (`COMPANY_SESSION_MAX_AGE_MS`), as on the phone: after
 * that, the sign-in server's session asks for a new sign-in, which goes back
 * to Microsoft, and their tokens and Portal sessions stop with it. They stop
 * sooner, as soon as their directory is disconnected (`directory-access.ts`).
 */

import {SigninIdentityModel} from "../../models/signin-identity.model"
import {UserModel} from "../../models/user.model"
import {tenantDirectoryConnected} from "../microsoft/directory-access"
import {COMPANY_SESSION_MAX_AGE_MS, directoryOfTenant} from "../microsoft/tokens"
import {isSourceEnabled} from "../signin/config"
import {isDeletedAccount} from "../user.service"

/**
 * Whether a sign-in or token at `authTimeSec` (whole seconds, as tokens carry
 * it) came before the person's revocation. Read strictly: anything from the
 * revocation's own second is treated as before it.
 */
export function signedInBeforeRevocation(revokedAt: Date | null | undefined, authTimeSec: number): boolean {
  return Boolean(revokedAt) && authTimeSec * 1000 < revokedAt!.getTime()
}

/**
 * Whether a company person's sign-in at `authTimeSec` is over at `now`. Without a sign-in time it is: a company
 * sign-in is never accepted without a bound.
 */
export function companySignInOver(tenantId: string, authTimeSec: number | undefined, now: number = Date.now()): boolean {
  if (!directoryOfTenant(tenantId)) return false
  return typeof authTimeSec !== "number" || authTimeSec * 1000 + COMPANY_SESSION_MAX_AGE_MS <= now
}

/**
 * The person behind a provider session or token, or undefined when Core no
 * longer accepts them. `authTime` is when they signed in (seconds); for a
 * token without one, when it was issued.
 */
export async function loadAccount(mentraUserId: string, authTime: number | undefined) {
  const user = await UserModel.findOne({mentraUserId}, {supportTelemetryDeletedAt: 1, webSignInsRevokedAt: 1}).lean()
  if (!user || isDeletedAccount(user)) return undefined
  if (typeof authTime === "number" && signedInBeforeRevocation(user.webSignInsRevokedAt, authTime)) return undefined
  const identity = await SigninIdentityModel.findOne({mentraUserId}).lean()
  if (!identity || !isSourceEnabled(identity.tenantId, identity.sourceId)) return undefined
  if (companySignInOver(identity.tenantId, authTime)) return undefined
  // A company person's sign-in ends with their directory's connection, not an hour later.
  if (!(await tenantDirectoryConnected(identity.tenantId))) return undefined
  return identity
}
