/**
 * @fileoverview Whether a Mentra account is blocked in Supabase.
 *
 * Core asks Supabase when it opens or refreshes a session
 * (`session.service.ts`) and when its sign-in server issues or refreshes a
 * website's or the CLI's tokens (`oidc/provider.ts`).
 */

import {createLogger} from "@mentra/cloud-shared"

import {MENTRA_TENANT_ID} from "../signin/config"
import {findAccountById, isGotrueAdminConfigured} from "./gotrue.client"

const logger = createLogger("core").child({service: "blocked-account"})

// How long a sign-in or a refresh waits for Supabase's answer. Past it, the person is let through.
const BLOCKED_CHECK_TIMEOUT_MS = 1_000

/**
 * Only a clear answer blocks anyone: when Supabase is not configured, fails or
 * takes longer than BLOCKED_CHECK_TIMEOUT_MS this is false, so an outage there
 * never signs people out. Other tenants have no Supabase account.
 */
export async function isBlockedAccount(user: {
  mentraUserId: string
  tenantId: string
  supabaseUserId: string
}): Promise<boolean> {
  if (user.tenantId !== MENTRA_TENANT_ID || !isGotrueAdminConfigured()) return false
  let blocked: boolean
  try {
    blocked = Boolean((await findAccountById(user.supabaseUserId, BLOCKED_CHECK_TIMEOUT_MS))?.blocked)
  } catch (err) {
    logger.warn(
      {mentraUserId: user.mentraUserId, reason: (err as Error).message},
      "could not check whether the account is blocked; letting it through",
    )
    return false
  }
  if (blocked) logger.warn({mentraUserId: user.mentraUserId}, "blocked account refused")
  return blocked
}
