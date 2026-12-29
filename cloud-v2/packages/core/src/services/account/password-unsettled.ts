/**
 * @fileoverview Whether an account's password change is still open
 * (`account-lock.ts`). A file of its own, without imports: account deletion
 * reaches it through `signin/idp-tokens.ts` and must not load the sign-in server.
 */

export type PasswordChange = {credentialLock?: {until?: Date | null; passwordUnclear?: boolean | null} | null}

/** Whether a password change got no clear answer and may still land: a sign-in may rest on the old password until then. */
export function passwordUnsettled(person: PasswordChange): boolean {
  const {passwordUnclear, until} = person.credentialLock ?? {}
  return Boolean(passwordUnclear && until && until.getTime() > Date.now())
}
