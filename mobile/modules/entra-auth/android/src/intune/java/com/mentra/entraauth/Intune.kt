package com.mentra.entraauth

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.util.Log
import com.microsoft.identity.client.AcquireTokenSilentParameters
import com.microsoft.identity.client.IAccount
import com.microsoft.identity.client.exception.MsalException
import com.microsoft.identity.client.exception.MsalIntuneAppProtectionPolicyRequiredException
import com.microsoft.intune.mam.client.app.MAMComponents
import com.microsoft.intune.mam.client.app.ui.MAMUIHelper
import com.microsoft.intune.mam.client.identity.MAMPolicyManager
import com.microsoft.intune.mam.client.notification.MAMNotificationReceiver
import com.microsoft.intune.mam.client.notification.MAMNotificationReceiverRegistry
import com.microsoft.intune.mam.client.strict.MAMStrictMode
import com.microsoft.intune.mam.policy.MAMCAComplianceStatus
import com.microsoft.intune.mam.policy.MAMComplianceManager
import com.microsoft.intune.mam.policy.MAMEnrollmentManager
import com.microsoft.intune.mam.policy.MAMServiceAuthenticationCallbackExtended
import com.microsoft.intune.mam.policy.OpenLocation
import com.microsoft.intune.mam.policy.SaveLocation
import com.microsoft.intune.mam.policy.notification.MAMComplianceNotification
import com.microsoft.intune.mam.policy.notification.MAMEnrollmentNotification
import com.microsoft.intune.mam.policy.notification.MAMNotificationType

/**
 * Microsoft's Intune App SDK (app protection, in single-identity mode). The SDK lies dormant until a work account
 * signs in through MSAL and is registered here; personal Mentra accounts never reach MSAL, so they never are. Then,
 * if the company targets that account with an app protection policy and Company Portal is on the phone, the whole
 * app is managed: the SDK enforces copy and paste, screen capture, the PIN and conditional launch by itself.
 *
 * Selective wipe is the app's own (WIPE_USER_DATA): the SDK's default deletes only files tagged with the managed
 * account, and the app's stores opened before it was managed can carry no tag. One account's data is all the app's,
 * so the app deletes all of it ([AppDataWipe]) and ends its process, with the Core session held in memory.
 */
object Intune {
  private const val TAG = "MentraIntune"

  const val available = true

  private lateinit var context: Context

  private fun enrollment(): MAMEnrollmentManager? = MAMComponents.get(MAMEnrollmentManager::class.java)

  private fun notifications(): MAMNotificationReceiverRegistry? =
    MAMComponents.get(MAMNotificationReceiverRegistry::class.java)

  /** From the Application's onCreate, in every process the app starts (before any token is asked for). */
  fun onApplicationCreate(application: Application) {
    context = application.applicationContext
    // A wipe that ended the last run: what was written after it goes before anything opens the app's stores, so the
    // app starts fresh at sign-in.
    AppDataWipe.finishPending(application.dataDir, externalFolders(application))?.let { logWipe("finished a selective wipe", it) }
    // Required by Microsoft in development builds: it raises the SDK's integration mistakes as errors.
    if ((application.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) MAMStrictMode.enable()
    enrollment()?.registerAuthenticationCallback(TokenCallback)
    notifications()?.registerReceiver(
      MAMNotificationReceiver { notification ->
        val result = (notification as? MAMEnrollmentNotification)?.enrollmentResult
        Log.i(TAG, "enrollment result: $result")
        true
      },
      MAMNotificationType.MAM_ENROLLMENT_RESULT,
    )
    // Never on the main thread; the SDK waits for the answer before it reports the wipe.
    notifications()?.registerReceiver(
      MAMNotificationReceiver {
        val left = AppDataWipe.wipe(application.dataDir, externalFolders(application))
        logWipe("selective wipe", left)
        // Ends the app once the SDK has its answer, so nothing it held in memory outlives the wipe.
        Thread {
          Thread.sleep(200)
          android.os.Process.killProcess(android.os.Process.myPid())
        }.start()
        left.isEmpty()
      },
      MAMNotificationType.WIPE_USER_DATA,
    )
  }

  /** How many entries are left, not their names: a name can say whose data it was. */
  private fun logWipe(what: String, left: List<String>) {
    if (left.isEmpty()) Log.i(TAG, "$what: all data removed") else Log.e(TAG, "$what: ${left.size} entries left")
  }

  private fun externalFolders(application: Application) =
    listOfNotNull(application.getExternalFilesDir(null), application.externalCacheDir)

  /** After a Microsoft sign-in, and when the app finds the account signed in: the SDK enrolls it if it's targeted. */
  fun register(account: IAccount) {
    val username = account.username ?: return
    enrollment()?.registerAccountForMAM(username, account.id, account.tenantId, account.authority)
  }

  /** At sign-out. If the account was enrolled, the SDK unenrolls it and wipes its data. */
  fun unregister(account: IAccount) {
    val username = account.username ?: return
    enrollment()?.unregisterAccountForMAM(username, account.id)
  }

  /** The account's enrollment, as Microsoft names it (`ENROLLMENT_SUCCEEDED`, `NOT_LICENSED`...), or null. */
  fun enrollmentStatus(account: IAccount): String? {
    val username = account.username ?: return null
    return enrollment()?.getRegisteredAccountStatus(username, account.id)?.name
  }

  fun isManaged(account: IAccount): Boolean = MAMPolicyManager.getIsIdentityOIDManaged(account.id)

  fun isCompanyPortalInstalled(): Boolean = MAMComponents.isCompanyPortalInstalled(context)

  /** Whether the company's policy lets the app save to the phone's photo library ("Save copies of org data"). */
  fun isSaveToPhotoLibraryAllowed(): Boolean =
    MAMPolicyManager.getPolicy(context).getIsSaveToLocationAllowedForOID(SaveLocation.PHOTO_LIBRARY, null)

  /**
   * Whether the company's policy lets a file into the app from [location] ("Open data into org documents"): `files`,
   * the phone's storage (picked files carry no account, so no OID), or `camera`.
   */
  fun isOpenFromAllowed(location: String): Boolean {
    val from = when (location) {
      "files" -> OpenLocation.LOCAL
      "camera" -> OpenLocation.CAMERA
      else -> OpenLocation.OTHER
    }
    return MAMPolicyManager.getPolicy(context).getIsOpenFromLocationAllowedForOID(from, null)
  }

  /** Microsoft's own message for a save, an open or a share the policy blocked. */
  fun showSharingBlockedDialog(activity: Activity) = MAMUIHelper.showSharingBlockedDialog(activity)

  /**
   * Conditional Access "Require app protection policy": Microsoft won't hand out a token until the app is managed
   * for the account. The SDK enrolls it (asking for Company Portal if it isn't there), and [done] says whether the
   * app is now compliant, so the token request can be retried. False when [exception] isn't that refusal.
   * [starting] runs before the SDK starts, which asks for a token for the account right away (TokenCallback).
   */
  fun remediate(exception: MsalException, starting: () -> Unit = {}, done: (Boolean) -> Unit): Boolean {
    if (exception !is MsalIntuneAppProtectionPolicyRequiredException) return false
    val registry = notifications()
    val compliance = MAMComponents.get(MAMComplianceManager::class.java)
    if (registry == null || compliance == null) return false
    // Registered before remediating, so the result can't be missed.
    val receiver = object : MAMNotificationReceiver {
      override fun onReceive(notification: com.microsoft.intune.mam.policy.notification.MAMNotification): Boolean {
        val result = notification as? MAMComplianceNotification ?: return true
        if (!result.userOid.equals(exception.accountUserId, ignoreCase = true)) return true
        registry.unregisterReceiver(this, MAMNotificationType.COMPLIANCE_STATUS)
        Log.i(TAG, "app protection compliance: ${result.complianceStatus}")
        done(result.complianceStatus == MAMCAComplianceStatus.COMPLIANT)
        return true
      }
    }
    registry.registerReceiver(receiver, MAMNotificationType.COMPLIANCE_STATUS)
    starting()
    compliance.remediateCompliance(
      exception.accountUpn,
      exception.accountUserId,
      exception.tenantId,
      exception.authorityUrl,
      true,
    )
    return true
  }

  /**
   * The SDK asks for a token for the Intune service (its resource ID) on its own threads, including at startup
   * before any JavaScript runs: a silent MSAL request for the signed-in account.
   */
  private object TokenCallback : MAMServiceAuthenticationCallbackExtended {
    override fun acquireToken(
      upn: String,
      aadId: String,
      tenantId: String?,
      authority: String?,
      resourceId: String,
    ): String? {
      if (resourceId.isBlank()) return null
      return try {
        val app = EntraClient.rememberedBlocking(context) ?: return null
        val account = app.currentAccount?.currentAccount ?: return null
        if (!account.id.equals(aadId, ignoreCase = true)) return null
        val (_, authorityUrl) = EntraClient.rememberedConfiguration(context) ?: return null
        val parameters = AcquireTokenSilentParameters.Builder()
          .forAccount(account)
          .fromAuthority(EntraClient.silentAuthority(authorityUrl, account))
          .withScopes(listOf("$resourceId/.default"))
          .build()
        app.acquireTokenSilent(parameters).accessToken
      } catch (exception: Exception) {
        Log.w(TAG, "no token for the Intune service: ${exception.javaClass.simpleName}")
        null
      }
    }
  }
}
