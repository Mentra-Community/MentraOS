package com.mentra.entraauth

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Base64
import com.microsoft.identity.client.IAccount
import com.microsoft.identity.client.IPublicClientApplication
import com.microsoft.identity.client.ISingleAccountPublicClientApplication
import com.microsoft.identity.client.PublicClientApplication
import com.microsoft.identity.client.exception.MsalException
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/**
 * The app's one MSAL client, for the JavaScript module and for Intune's token requests, which arrive on the SDK's
 * own threads with no JavaScript running. The configuration the app last signed in with is kept, so Intune can get
 * a token for the signed-in account after the app restarts.
 */
object EntraClient {
  private const val PREFERENCES = "com.mentra.entraauth"
  private const val CLIENT_ID = "clientId"
  private const val AUTHORITY_URL = "authorityUrl"

  private var application: ISingleAccountPublicClientApplication? = null
  private var applicationKey: String? = null

  @Synchronized
  private fun cached(key: String): ISingleAccountPublicClientApplication? =
    application?.takeIf { applicationKey == key }

  @Synchronized
  private fun cache(key: String, created: ISingleAccountPublicClientApplication) {
    application = created
    applicationKey = key
  }

  private fun key(context: Context, clientId: String, authorityUrl: String) =
    "$clientId|$authorityUrl|${context.packageName}"

  /** The client for this configuration, created once. */
  fun get(
    context: Context,
    clientId: String,
    authorityUrl: String,
    onReady: (ISingleAccountPublicClientApplication) -> Unit,
    onError: (MsalException) -> Unit,
  ) {
    val key = key(context, clientId, authorityUrl)
    cached(key)?.let {
      onReady(it)
      return
    }
    PublicClientApplication.createSingleAccountPublicClientApplication(
      context,
      writeConfiguration(context, clientId, authorityUrl),
      object : IPublicClientApplication.ISingleAccountApplicationCreatedListener {
        override fun onCreated(created: ISingleAccountPublicClientApplication) {
          cache(key, created)
          onReady(created)
        }

        override fun onError(exception: MsalException) = onError(exception)
      },
    )
  }

  /** Keep the configuration an account signed in with, for [remembered]. */
  fun remember(context: Context, clientId: String, authorityUrl: String) {
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
      .putString(CLIENT_ID, clientId)
      .putString(AUTHORITY_URL, authorityUrl)
      .apply()
  }

  fun forget(context: Context) {
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().clear().apply()
  }

  /** The configuration last signed in with, if any. */
  fun rememberedConfiguration(context: Context): Pair<String, String>? {
    val preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    val clientId = preferences.getString(CLIENT_ID, null) ?: return null
    val authorityUrl = preferences.getString(AUTHORITY_URL, null) ?: return null
    return clientId to authorityUrl
  }

  /**
   * The client for the configuration last signed in with. Blocks, so never on the main thread: for callers that
   * are on a background thread already, like Intune's token requests.
   */
  fun rememberedBlocking(context: Context): ISingleAccountPublicClientApplication? {
    val (clientId, authorityUrl) = rememberedConfiguration(context) ?: return null
    val key = key(context, clientId, authorityUrl)
    cached(key)?.let { return it }
    val created = PublicClientApplication.createSingleAccountPublicClientApplication(
      context,
      writeConfiguration(context, clientId, authorityUrl),
    )
    cache(key, created)
    return created
  }

  /** The authority a silent request for this account goes to: at `organizations`, the account's own directory. */
  fun silentAuthority(authorityUrl: String, account: IAccount): String {
    val tenant = Uri.parse(authorityUrl).pathSegments.firstOrNull()
    if (!tenant.equals("organizations", ignoreCase = true)) return authorityUrl
    return account.authority?.takeIf { it.isNotBlank() } ?: authorityUrl
  }

  private fun writeConfiguration(context: Context, clientId: String, authorityUrl: String): File {
    val tenantId = Uri.parse(authorityUrl).pathSegments.firstOrNull()
      ?: throw IllegalArgumentException("authorityUrl must include a tenant")
    val redirectUri = "msauth://${context.packageName}/${Uri.encode(signatureHash(context))}"
    val json = configuration(clientId, redirectUri, tenantId, protectedApp = Intune.available)
    val file = File(context.cacheDir, "mentra-entra-${clientId}.json")
    file.writeText(json.toString())
    return file
  }

  /**
   * MSAL's configuration. `organizations` is Mentra's multitenant app (company sign-in): any work account; otherwise
   * one directory. A build with Intune's SDK ([protectedApp]) tells Microsoft it can take app protection, so Conditional
   * Access's "Require app protection policy" answers with remediation instead of refusing the app outright.
   */
  internal fun configuration(clientId: String, redirectUri: String, tenantId: String, protectedApp: Boolean): JSONObject {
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
    // As Microsoft's Intune guide writes it: a string, which MSAL reads as a comma-separated list.
    if (protectedApp) json.put("client_capabilities", "protapp")
    return json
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
}
