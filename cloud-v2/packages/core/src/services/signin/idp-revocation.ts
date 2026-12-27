/**
 * @fileoverview Ending a person's sessions at their identity provider, as part
 * of an account-wide revocation.
 *
 * For a Mentra account (tenant `mentra`), every Supabase session of the person
 * ends (`signOutAllSessions`), so the sign-in page, the Developer Console and
 * the CLI cannot refresh their way back in. A Private Cloud provider's
 * sessions belong to the customer, so Core does nothing there; Core still
 * refuses that provider's earlier tokens through `webSignInsRevokedAt`.
 *
 * Failures are logged and never block the revocation (or an account
 * deletion); the next revocation tries again. Success is recorded on the
 * person (`idpSessionsEndedFor`), for the revocation it belongs to.
 */

import {createLogger} from "@mentra/cloud-shared"

import {AccountError} from "../account/account-error"
import {isGotrueAdminConfigured, signOutAllSessions} from "../account/gotrue.client"
import {UserModel} from "../../models/user.model"
import {MENTRA_TENANT_ID} from "./config"

const logger = createLogger("core").child({service: "idp-revocation"})

export async function endIdentityProviderSessions(user: {
  mentraUserId: string
  tenantId: string
  tenantUserId: string
  webSignInsRevokedAt?: Date | null
}): Promise<void> {
  if (user.tenantId !== MENTRA_TENANT_ID || !isGotrueAdminConfigured()) return
  try {
    await signOutAllSessions(user.tenantUserId)
    const revokedAt = user.webSignInsRevokedAt
    if (revokedAt) {
      await UserModel.updateOne(
        {mentraUserId: user.mentraUserId, webSignInsRevokedAt: revokedAt},
        {$set: {idpSessionsEndedFor: revokedAt}},
      )
    }
  } catch (err) {
    const reason = err instanceof AccountError ? err.message : undefined
    logger.warn({mentraUserId: user.mentraUserId, errorName: (err as Error)?.name, reason}, "could not end the person's Supabase sessions")
  }
}
