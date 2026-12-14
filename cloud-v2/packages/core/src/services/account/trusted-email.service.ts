/**
 * @fileoverview Verified Mentra account email for a user, from the account directory.
 *
 * Only first-party (`tenantId: "mentra"`) users store a GoTrue id in
 * `tenantUserId`. An OEM sub is a different identifier space, so a stray
 * collision would resolve some unrelated account's email; OEM users resolve to
 * null instead. Unverified addresses also resolve to null, so every caller can
 * treat a non-null result as an email the user has proven they own. A deleted
 * account resolves to null too: it is no longer anyone's.
 *
 * Null means the account has no verified email. A directory that cannot answer
 * (an outage, a rate limit, a timeout, `signal`) throws instead, so a caller
 * that keeps the answer (`account-email.service.ts`) never keeps an outage as
 * "no email".
 *
 * `trustedAccount` also gives the account's full name from the same lookup,
 * when it has one (Google sign-in sets it; an email and password account has
 * none): what a miniapp token names the person by.
 */
import {UserModel} from "../../models/user.model"
import {isDeletedAccount} from "../user.service"
import {findAccountById} from "./gotrue.client"

const MENTRA_TENANT_ID = "mentra"

export async function trustedAccountEmail(
  mentraUserId: string,
  options: {signal?: AbortSignal} = {},
): Promise<string | null> {
  return (await trustedAccount(mentraUserId, options)).email
}

/** The account's verified email and its full name, each null when it has none; throws as `trustedAccountEmail`. */
export async function trustedAccount(
  mentraUserId: string,
  options: {signal?: AbortSignal} = {},
): Promise<{email: string | null; name: string | null}> {
  const none = {email: null, name: null}
  const user = await UserModel.findOne({mentraUserId}).lean()
  if (!user || user.tenantId !== MENTRA_TENANT_ID || isDeletedAccount(user)) return none
  // Deployments without an account directory (private clouds) have no
  // trusted email source.
  if (!process.env.SUPABASE_URL?.trim()) return none
  const identity = await findAccountById(user.tenantUserId, undefined, options.signal)
  if (!identity) return none
  return {
    email: identity.emailVerified && identity.email ? identity.email : null,
    name: identity.name?.trim() || null,
  }
}
