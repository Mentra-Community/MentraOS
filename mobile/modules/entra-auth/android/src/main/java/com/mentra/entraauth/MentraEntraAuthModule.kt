package com.mentra.entraauth

import android.content.Context
import android.content.RestrictionsManager
import android.util.Log
import com.microsoft.identity.client.AcquireTokenParameters
import com.microsoft.identity.client.AcquireTokenSilentParameters
import com.microsoft.identity.client.AuthenticationCallback
import com.microsoft.identity.client.IAccount
import com.microsoft.identity.client.IAuthenticationResult
import com.microsoft.identity.client.ISingleAccountPublicClientApplication
import com.microsoft.identity.client.Prompt
import com.microsoft.identity.client.SilentAuthenticationCallback
import com.microsoft.identity.client.exception.MsalException
import com.microsoft.identity.client.exception.MsalUiRequiredException
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.AbstractMap
import java.util.concurrent.atomic.AtomicBoolean

class MentraEntraAuthModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("MentraEntraAuth")

    AsyncFunction("getAccount") { configuration: Map<String, String>, promise: Promise ->
      withApplication(configuration, promise) { app ->
        withCurrentAccount(app, promise) { account ->
          // Registering again is a no-op for Intune; it covers an account signed in before the SDK was built in.
          account?.let { signedIn(configuration, it) }
          promise.resolve(account?.let(::accountMap))
        }
      }
    }

    AsyncFunction("signIn") {
        configuration: Map<String, String>, scopes: List<String>, hints: Map<String, String>?, promise: Promise ->
      withApplication(configuration, promise) { app ->
        val activity = appContext.currentActivity
        if (activity == null) {
          promise.reject("ENTRA_NO_ACTIVITY", "No foreground activity is available", null)
          return@withApplication
        }
        val builder = AcquireTokenParameters.Builder()
          .startAuthorizationFromActivity(activity)
          .withScopes(scopes)
          .withCallback(interactiveCallback(app, configuration, scopes, promise))
        // The work email typed fills Microsoft's page in; its domain sends a federated company straight on to its own
        // sign-in. They only route the request: the account is whoever signs in.
        hints?.get("loginHint")?.takeIf { it.isNotBlank() }?.let { builder.withLoginHint(it) }
        hints?.get("domainHint")?.takeIf { it.isNotBlank() }?.let {
          builder.withAuthorizationQueryStringParameters(listOf(AbstractMap.SimpleEntry("domain_hint", it)))
        }
        // `prompt: login` asks for the password again even when the account is signed in, to confirm it's the person.
        if (hints?.get("prompt") == "login") builder.withPrompt(Prompt.LOGIN)
        app.acquireToken(builder.build())
      }
    }

    AsyncFunction("acquireToken") {
        configuration: Map<String, String>, scopes: List<String>, forceRefresh: Boolean?, promise: Promise ->
      withApplication(configuration, promise) { app ->
        withCurrentAccount(app, promise) { account ->
          acquireSilent(app, configuration, account, scopes, forceRefresh == true, promise)
        }
      }
    }

    // What the company's device management set for sign-in (`res/xml/mentra_app_restrictions.xml`); empty when none.
    AsyncFunction("getManagedSignInConfiguration") { promise: Promise ->
      val context = appContext.reactContext?.applicationContext
      val manager = context?.getSystemService(Context.RESTRICTIONS_SERVICE) as? RestrictionsManager
      val restrictions = manager?.applicationRestrictions
      if (restrictions == null) {
        promise.resolve(emptyMap<String, Any?>())
        return@AsyncFunction
      }
      val configuration = mutableMapOf<String, Any?>()
      restrictions.getString("workEmail")?.takeIf { it.isNotBlank() }?.let { configuration["workEmail"] = it }
      restrictions.getString("organizationAddress")?.takeIf { it.isNotBlank() }?.let {
        configuration["organizationAddress"] = it
      }
      if (restrictions.containsKey("hidePersonalSignIn")) {
        configuration["hidePersonalSignIn"] = restrictions.getBoolean("hidePersonalSignIn")
      }
      promise.resolve(configuration)
    }

    AsyncFunction("signOut") { configuration: Map<String, String>, promise: Promise ->
      withApplication(configuration, promise) { app ->
        val context = appContext.reactContext?.applicationContext
        SignOutFlow.run<IAccount>(
          currentAccount = { found, failed -> currentAccount(app, found, failed) },
          // Intune unenrolls the account and, if it was managed, wipes the app's data.
          unregister = Intune::unregister,
          signOut = { signedOut, failed ->
            app.signOut(object : ISingleAccountPublicClientApplication.SignOutCallback {
              override fun onSignOut() = signedOut()

              override fun onError(exception: MsalException) = failed(exception)
            })
          },
          forget = { context?.let(EntraClient::forget) },
          warn = { message, exception -> Log.w(TAG, "$message: ${exception.javaClass.simpleName}") },
          resolve = { promise.resolve(null) },
          reject = { exception ->
            if (exception is MsalException) reject(promise, exception)
            else promise.reject("ENTRA_SIGN_OUT_FAILED", exception.message ?: "Microsoft sign-out failed", exception)
          },
        )
      }
    }

    // Intune app protection for the signed-in Microsoft account: whether the SDK is in this build, whether the
    // company manages the app for the account, and its enrollment as Microsoft names it.
    AsyncFunction("getAppProtection") { configuration: Map<String, String>, promise: Promise ->
      if (!Intune.available) {
        promise.resolve(mapOf("sdk" to false, "managed" to false, "enrollment" to null, "companyPortal" to false))
        return@AsyncFunction
      }
      withApplication(configuration, promise) { app ->
        withCurrentAccount(app, promise) { account ->
          promise.resolve(
            mapOf(
              "sdk" to true,
              "managed" to (account?.let(Intune::isManaged) ?: false),
              "enrollment" to account?.let(Intune::enrollmentStatus),
              "companyPortal" to Intune.isCompanyPortalInstalled(),
            ),
          )
        }
      }
    }

    // "Save copies of org data": false when the company's policy keeps work data out of the photo library.
    AsyncFunction("isSaveToPhotoLibraryAllowed") { -> Intune.isSaveToPhotoLibraryAllowed() }

    // "Open data into org documents": false when the company's policy keeps files from `files` (the phone's storage)
    // or `camera` out of the app.
    AsyncFunction("isOpenFromAllowed") { location: String -> Intune.isOpenFromAllowed(location) }

    // Microsoft's message for a save, an open or a share the policy blocked.
    AsyncFunction("showSharingBlockedDialog") {
      appContext.currentActivity?.let(Intune::showSharingBlockedDialog)
    }.runOnQueue(Queues.MAIN)
  }

  /** A Microsoft account is signed in: keep its configuration for Intune's token requests, and register it. */
  private fun signedIn(configuration: Map<String, String>, account: IAccount) {
    remember(configuration)
    Intune.register(account)
  }

  private fun remember(configuration: Map<String, String>) {
    val context = appContext.reactContext?.applicationContext ?: return
    EntraClient.remember(context, configuration.getValue("clientId"), configuration.getValue("authorityUrl"))
  }

  /**
   * MSAL may report both the initially loaded account and a subsequent account
   * change through the same callback. An Expo promise/token request is one-shot,
   * so accept only the first terminal callback for this invocation.
   */
  private fun withCurrentAccount(
    app: ISingleAccountPublicClientApplication,
    promise: Promise,
    block: (IAccount?) -> Unit,
  ) = currentAccount(app, block) { exception -> reject(promise, exception) }

  private fun currentAccount(
    app: ISingleAccountPublicClientApplication,
    found: (IAccount?) -> Unit,
    failed: (MsalException) -> Unit,
  ) {
    val completed = AtomicBoolean(false)
    app.getCurrentAccountAsync(object : ISingleAccountPublicClientApplication.CurrentAccountCallback {
      private fun deliver(account: IAccount?) {
        if (completed.compareAndSet(false, true)) found(account)
      }

      override fun onAccountLoaded(activeAccount: IAccount?) = deliver(activeAccount)

      override fun onAccountChanged(priorAccount: IAccount?, currentAccount: IAccount?) = deliver(currentAccount)

      override fun onError(exception: MsalException) {
        if (completed.compareAndSet(false, true)) failed(exception)
      }
    })
  }

  private fun withApplication(
    configuration: Map<String, String>,
    promise: Promise,
    block: (ISingleAccountPublicClientApplication) -> Unit,
  ) {
    val context = appContext.reactContext?.applicationContext
    if (context == null) {
      promise.reject("ENTRA_NO_CONTEXT", "Application context is unavailable", null)
      return
    }
    val clientId = configuration["clientId"]
    val authorityUrl = configuration["authorityUrl"]
    if (clientId.isNullOrBlank() || authorityUrl.isNullOrBlank()) {
      promise.reject("ENTRA_INVALID_CONFIG", "clientId and authorityUrl are required", null)
      return
    }
    EntraClient.get(context, clientId, authorityUrl, block) { exception -> reject(promise, exception) }
  }

  private fun interactiveCallback(
    app: ISingleAccountPublicClientApplication,
    configuration: Map<String, String>,
    scopes: List<String>,
    promise: Promise,
  ) = object : AuthenticationCallback {
    override fun onSuccess(authenticationResult: IAuthenticationResult) {
      signedIn(configuration, authenticationResult.account)
      promise.resolve(tokenMap(authenticationResult))
    }

    override fun onError(exception: MsalException) {
      // Conditional Access wants the app managed first: once Intune has enrolled it, the token comes silently.
      // On a first sign-in nothing is remembered yet, and the SDK's token request needs this configuration. If
      // remediation fails it stays, harmlessly: the SDK's request also needs this account signed in.
      val remediating = Intune.remediate(exception, starting = { remember(configuration) }) { compliant ->
        if (!compliant) {
          promise.reject(APP_PROTECTION_REQUIRED, exception.message ?: "App protection is required", exception)
          return@remediate
        }
        withCurrentAccount(app, promise) { account ->
          account?.let { signedIn(configuration, it) }
          acquireSilent(app, configuration, account, scopes, false, promise, retryAfterRemediation = false)
        }
      }
      if (!remediating) reject(promise, exception)
    }

    override fun onCancel() {
      promise.reject("ENTRA_CANCELLED", "Microsoft sign-in was cancelled", null)
    }
  }

  private fun acquireSilent(
    app: ISingleAccountPublicClientApplication,
    configuration: Map<String, String>,
    account: IAccount?,
    scopes: List<String>,
    forceRefresh: Boolean,
    promise: Promise,
    retryAfterRemediation: Boolean = true,
  ) {
    if (account == null) {
      promise.reject("ENTRA_NO_ACCOUNT", "No Microsoft account is signed in", null)
      return
    }
    val parameters = AcquireTokenSilentParameters.Builder()
      .forAccount(account)
      .withScopes(scopes)
      .fromAuthority(EntraClient.silentAuthority(configuration.getValue("authorityUrl"), account))
      .forceRefresh(forceRefresh)
      .withCallback(object : SilentAuthenticationCallback {
        override fun onSuccess(authenticationResult: IAuthenticationResult) {
          promise.resolve(tokenMap(authenticationResult))
        }

        override fun onError(exception: MsalException) {
          val remediating = retryAfterRemediation && Intune.remediate(exception) { compliant ->
            if (compliant) {
              acquireSilent(app, configuration, account, scopes, forceRefresh, promise, retryAfterRemediation = false)
            } else {
              promise.reject(APP_PROTECTION_REQUIRED, exception.message ?: "App protection is required", exception)
            }
          }
          if (!remediating) reject(promise, exception)
        }
      })
      .build()
    app.acquireTokenSilentAsync(parameters)
  }

  private fun tokenMap(result: IAuthenticationResult): Map<String, Any?> =
    accountMap(result.account) + mapOf(
      "accessToken" to result.accessToken,
      "expiresAt" to result.expiresOn.time,
      "scopes" to result.scope.toList(),
    )

  private fun accountMap(account: IAccount): Map<String, Any?> {
    val claims = account.claims ?: emptyMap()
    return mapOf(
      "accountId" to account.id,
      "subject" to (claims["oid"]?.toString() ?: account.id),
      "tenantId" to (claims["tid"]?.toString() ?: account.tenantId),
      "username" to account.username,
      "displayName" to claims["name"]?.toString(),
    )
  }

  private fun reject(promise: Promise, exception: MsalException) {
    // A directory that hasn't approved the scopes: AADSTS65001 or 65004 (no consent), 90094 or 90095 (an admin has
    // to approve). MSAL reports these as invalid_grant with Microsoft's reason in the message. Any other silent
    // request Microsoft answers only with the person present (a revoked or expired sign-in, a password change,
    // Conditional Access asking again) is ENTRA_INTERACTION_REQUIRED; offline and the like keep MSAL's own code.
    val code = when {
      CONSENT_REQUIRED.containsMatchIn(exception.message ?: "") -> "ENTRA_CONSENT_REQUIRED"
      exception is MsalUiRequiredException -> "ENTRA_INTERACTION_REQUIRED"
      else -> exception.errorCode ?: "ENTRA_ERROR"
    }
    promise.reject(code, exception.message ?: "Microsoft authentication failed", exception)
  }

  private companion object {
    /** Conditional Access requires app protection and the app couldn't be made compliant (yet). */
    const val APP_PROTECTION_REQUIRED = "ENTRA_APP_PROTECTION_REQUIRED"
    const val TAG = "MentraEntraAuth"
    val CONSENT_REQUIRED = Regex("""\bAADSTS(65001|65004|90094|90095)\b|consent_required""")
  }
}
