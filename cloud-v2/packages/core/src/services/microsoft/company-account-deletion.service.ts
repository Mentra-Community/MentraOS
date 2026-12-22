/**
 * @fileoverview Only the person signing in again makes them an account after they deleted their Mentra data.
 *
 * A silent renewal carries the `auth_time` of the sign-in it renews, so any token from before the deletion is
 * refused a new account, whichever phone or app version sends it. A sign-in the person makes afterwards has a newer
 * one. An account the person already has again is no concern of this: only making one is.
 */

import crypto from "node:crypto"

import {CompanyAccountDeletionModel} from "../../models/company-account-deletion.model"

/** The longest a Microsoft sign-in left unused on a phone can still be renewed (Entra's refresh token lifetime). */
const KEPT_MS = 90 * 24 * 60 * 60_000

function keyOf(tenantId: string, tenantUserId: string): string {
  return crypto.createHash("sha256").update(`${tenantId}|${tenantUserId}`).digest("hex")
}

/** Record that `(tenantId, tenantUserId)` deleted their data at `deletedAt`. Safe to repeat; the latest deletion counts. */
export async function recordCompanyAccountDeletion(tenantId: string, tenantUserId: string, deletedAt: Date): Promise<void> {
  await CompanyAccountDeletionModel.updateOne(
    {_id: keyOf(tenantId, tenantUserId)},
    {$max: {deletedAt, expiresAt: new Date(deletedAt.getTime() + KEPT_MS)}},
    {upsert: true},
  )
}

/**
 * Whether a token whose person last signed in at `authTime` (Unix seconds, null when the token doesn't say) is from
 * before that person deleted their data.
 */
export async function signedInBeforeDeletion(tenantId: string, tenantUserId: string, authTime: number | null): Promise<boolean> {
  const row = await CompanyAccountDeletionModel.findById(keyOf(tenantId, tenantUserId)).lean()
  if (!row) return false
  return authTime === null || authTime * 1000 <= row.deletedAt.getTime()
}
