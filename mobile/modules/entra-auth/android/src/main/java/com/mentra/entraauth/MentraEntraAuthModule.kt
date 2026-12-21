package com.mentra.entraauth

import android.content.Context
import android.content.RestrictionsManager
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import android.net.Uri
import com.microsoft.identity.client.AcquireTokenParameters
import com.microsoft.identity.client.AcquireTokenSilentParameters
import com.microsoft.identity.client.AuthenticationCallback
import com.microsoft.identity.client.IAccount
import com.microsoft.identity.client.IAuthenticationResult
import com.microsoft.identity.client.IPublicClientApplication
import com.microsoft.identity.client.ISingleAccountPublicClientApplication
import com.microsoft.identity.client.PublicClientApplication
import com.microsoft.identity.client.SilentAuthenticationCallback
import com.microsoft.identity.client.exception.MsalException
import com.microsoft.identity.client.exception.MsalUiRequiredException
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.AbstractMap
import java.util.concurrent.atomic.AtomicBoolean

class MentraEntraAuthModule : Module() {
  private var application: ISingleAccountPublicClientApplication? = null
  private var applicationKey: String? = null

  override fun definition() = ModuleDefinition {
    Name("MentraEntraAuth")

    AsyncFunction("getAccount") { configuration: Map<String, String>, promise: Promise ->
      withApplication(configuration, promise) { app ->
        withCurrentAccount(app, promise) { account -> promise.resolve(account?.let(::accountMap)) }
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
          .withCallback(interactiveCallback(promise))
        // The work email typed fills Microsoft's page in; its domain sends a federated company straight on to its own
        // sign-in. They only route the request: the account is whoever signs in.
        hints?.get("loginHint")?.takeIf { it.isNotBlank() }?.let { builder.withLoginHint(it) }
        hints?.get("domainHint")?.takeIf { it.isNotBlank() }?.let {
          builder.withAuthorizationQueryStringParameters(listOf(AbstractMap.SimpleEntry("domain_hint", it)))
        }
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
        app.signOut(object : ISingleAccountPublicClientApplication.SignOutCallback {
          override fun onSignOut() {
            promise.resolve(null)
          }

          override fun onError(exception: MsalException) {
            reject(promise, exception)
          }
        })
      }
    }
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
  ) {
    val completed = AtomicBoolean(false)
    app.getCurrentAccountAsync(object : ISingleAccountPublicClientApplication.CurrentAccountCallback {
      private fun deliver(account: IAccount?) {
        if (completed.compareAndSet(false, true)) block(account)
      }

      override fun onAccountLoaded(activeAccount: IAccount?) = deliver(activeAccount)

      override fun onAccountChanged(priorAccount: IAccount?, currentAccount: IAccount?) = deliver(currentAccount)

      override fun onError(exception: MsalException) {
        if (completed.compareAndSet(false, true)) reject(promise, exception)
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
    val key = "$clientId|$authorityUrl|${context.packageName}"
    val cached = application
    if (cached != null && applicationKey == key) {
      block(cached)
      return
    }

    val configFile = writeConfiguration(context, clientId, authorityUrl)
    PublicClientApplication.createSingleAccountPublicClientApplication(
      context,
      configFile,
      object : IPublicClientApplication.ISingleAccountApplicationCreatedListener {
        override fun onCreated(created: ISingleAccountPublicClientApplication) {
          application = created
          applicationKey = key
          block(created)
        }

        override fun onError(exception: MsalException) {
          reject(promise, exception)
        }
      },
    )
  }

  private fun writeConfiguration(context: Context, clientId: String, authorityUrl: String): File {
    val tenantId = Uri.parse(authorityUrl).pathSegments.firstOrNull()
      ?: throw IllegalArgumentException("authorityUrl must include a tenant")
    val redirectUri = "msauth://${context.packageName}/${Uri.encode(signatureHash(context))}"
    // `organizations` is Mentra's multitenant app (company sign-in): any work account. Otherwise one directory.
    val audience = if (tenantId.equals("organizations", ignoreCase = true)) {
      JSONObject().put("type", "AzureADMultipleOrgs")
    } else {
      JSONObject()
        .put("type", "AzureADMyOrg")
        .put("tenant_id", tenantId)
    }
    val authority = JSONObject()
      .put("type", "AAD")
      .put("audience", audience)
      .put("default", true)
    val json = JSONObject()
      .put("client_id", clientId)
      .put("redirect_uri", redirectUri)
      .put("account_mode", "SINGLE")
      .put("authorization_user_agent", "DEFAULT")
      .put("broker_redirect_uri_registered", true)
      .put("authorities", JSONArray().put(authority))
    val file = File(context.cacheDir, "mentra-entra-${clientId}.json")
    file.writeText(json.toString())
    return file
  }

  private fun signatureHash(context: Context): String {
    val packageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
    } else {
      @Suppress("DEPRECATION")
      context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES)
    }
    val signature = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      packageInfo.signingInfo?.apkContentsSigners?.firstOrNull()
    } else {
      @Suppress("DEPRECATION")
      packageInfo.signatures?.firstOrNull()
    } ?: throw IllegalStateException("Unable to read the application signing certificate")
    val digest = MessageDigest.getInstance("SHA").digest(signature.toByteArray())
    return Base64.encodeToString(digest, Base64.NO_WRAP)
  }

  private fun interactiveCallback(promise: Promise) = object : AuthenticationCallback {
    override fun onSuccess(authenticationResult: IAuthenticationResult) {
      promise.resolve(tokenMap(authenticationResult))
    }

    override fun onError(exception: MsalException) {
      reject(promise, exception)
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
  ) {
    if (account == null) {
      promise.reject("ENTRA_NO_ACCOUNT", "No Microsoft account is signed in", null)
      return
    }
    val parameters = AcquireTokenSilentParameters.Builder()
      .forAccount(account)
      .withScopes(scopes)
      .fromAuthority(silentAuthority(configuration.getValue("authorityUrl"), account))
      .forceRefresh(forceRefresh)
      .withCallback(object : SilentAuthenticationCallback {
        override fun onSuccess(authenticationResult: IAuthenticationResult) {
          promise.resolve(tokenMap(authenticationResult))
        }

        override fun onError(exception: MsalException) {
          reject(promise, exception)
        }
      })
      .build()
    app.acquireTokenSilentAsync(parameters)
  }

  /**
   * A silent request asks the account's own directory. At `organizations` that is the directory it signed in to,
   * which is also where the company's Conditional Access and a disabled account are checked.
   */
  private fun silentAuthority(authorityUrl: String, account: IAccount): String {
    val tenant = Uri.parse(authorityUrl).pathSegments.firstOrNull()
    if (!tenant.equals("organizations", ignoreCase = true)) return authorityUrl
    return account.authority?.takeIf { it.isNotBlank() } ?: authorityUrl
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
    val CONSENT_REQUIRED = Regex("""\bAADSTS(65001|65004|90094|90095)\b|consent_required""")
  }
}
