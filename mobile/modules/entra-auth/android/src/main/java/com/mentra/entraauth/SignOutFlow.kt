package com.mentra.entraauth

/**
 * Sign-out's order. MSAL's sign-out runs first and whatever happens before it: a failed account lookup is only
 * reported. Then the account is unregistered from Intune, best-effort: for a managed account that sets off the
 * wipe, which ends the app's process, so it can't come before MSAL has signed out. The remembered configuration goes
 * only once MSAL has signed out, so a failed sign-out leaves Intune able to reach the account still signed in.
 */
internal object SignOutFlow {
  fun <A> run(
    currentAccount: (found: (A?) -> Unit, failed: (Exception) -> Unit) -> Unit,
    unregister: (A) -> Unit,
    signOut: (signedOut: () -> Unit, failed: (Exception) -> Unit) -> Unit,
    forget: () -> Unit,
    warn: (String, Exception) -> Unit,
    resolve: () -> Unit,
    reject: (Exception) -> Unit,
  ) {
    val finish = { account: A? ->
      signOut({
        forget()
        if (account != null) {
          try {
            unregister(account)
          } catch (exception: Exception) {
            warn("Intune unregistration failed", exception)
          }
        }
        resolve()
      }, reject)
    }
    currentAccount({ account -> finish(account) }, { exception ->
      warn("account lookup failed before sign-out", exception)
      finish(null)
    })
  }
}
