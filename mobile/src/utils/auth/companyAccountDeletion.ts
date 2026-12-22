import {AuthExpiredError, CoreRequestError, SessionChangedError} from "@mentra/cloud-client"
import {cloudClientService} from "@mentra/engine-host-internal"

import {SignInChangedError} from "@/services/deployment/auth/DeploymentAuthProvider"
import {companySignInProvider} from "@/services/deployment/auth/createDeploymentAuthProvider"

/**
 * `deleted`: Core deleted the data. `ended`: Core's answer was lost and the account's session is over since, which
 * the deletion does, but so does the company disconnecting or removing the person at that moment: it may have been
 * deleted. `unknown`: Core's answer was lost and the phone couldn't find out anything: it may have been deleted.
 */
export type DeletionOutcome = "deleted" | "ended" | "unknown"

/**
 * Delete the signed-in company account's Mentra data, not its Microsoft account, which is the person's company's.
 * Core asks for a Microsoft sign-in of the same person from the last ten minutes rather than an emailed code (a
 * company account may have no mailbox). So Microsoft asks the person to sign in again now (`confirmSignIn`), and its
 * token goes to Core. The person can sign in with Microsoft again afterwards, as a new Mentra account.
 *
 * Rejects without deleting when they cancel Microsoft's page (`ENTRA_CANCELLED`), when another account signs in
 * (`SignInChangedError`), or when Core refuses (`CoreRequestError`, `last_owner` among its codes). When Core's answer
 * is lost, it asks Core as the same account (`afterLostAnswer`) rather than report a failure it doesn't know of.
 */
export async function deleteCompanyAccountData(): Promise<DeletionOutcome> {
  const microsoftToken = await companySignInProvider().confirmSignIn()
  const account = cloudClientService.getCoreSession()?.mentraUserId ?? undefined
  const opts = account ? {expectedAccount: account} : undefined
  try {
    await cloudClientService.core.account.deleteCompanyAccount(microsoftToken, opts)
    return "deleted"
  } catch (error) {
    if (!isLostAnswer(error)) throw error
    return afterLostAnswer(error, opts)
  }
}

/** Nothing answered, or something between the phone and Core did: Core may have deleted the data before that. */
function isLostAnswer(error: unknown): boolean {
  return error instanceof CoreRequestError && (error.status === 0 || error.status >= 500)
}

/**
 * The deletion ended the account's Core session and moved the account off the person's key. So an ordinary call as
 * the same account says what happened:
 *  - it works: the account is there, the deletion didn't happen, and the first error stands;
 *  - the session renewed into another account (`SessionChangedError`, `other_account`): the same Microsoft sign-in
 *    made a new account, which happens only once the old one was deleted;
 *  - the session is over (`AuthExpiredError`, a 401, `signed_out`): the deletion does that, but so does the company
 *    disconnecting or removing the person, so Core's answer doesn't prove it;
 *  - anything else can't tell.
 */
async function afterLostAnswer(lost: unknown, opts: {expectedAccount: string} | undefined): Promise<DeletionOutcome> {
  try {
    await cloudClientService.core.account.declaredAge(opts)
  } catch (error) {
    if (error instanceof SessionChangedError && error.reason === "other_account") return "deleted"
    if (error instanceof SessionChangedError || error instanceof AuthExpiredError) return "ended"
    if (error instanceof CoreRequestError && error.status === 401) return "ended"
    return "unknown"
  }
  throw lost
}

/** Why a deletion didn't happen, for what Profile tells the person. Nothing was deleted in any of these. */
export type DeletionRefusal = "cancelled" | "sign_in_changed" | "last_owner" | "failed"

export function deletionRefusal(error: unknown): DeletionRefusal {
  if (error instanceof SignInChangedError) return "sign_in_changed"
  const code = error && typeof error === "object" ? (error as {code?: unknown}).code : undefined
  if (code === "ENTRA_CANCELLED") return "cancelled"
  if (code === "last_owner") return "last_owner"
  return "failed"
}
