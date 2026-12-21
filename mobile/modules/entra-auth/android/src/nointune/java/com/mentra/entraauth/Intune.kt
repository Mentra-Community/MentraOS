package com.mentra.entraauth

import android.app.Activity
import android.app.Application
import com.microsoft.identity.client.IAccount
import com.microsoft.identity.client.exception.MsalException

/** A build without Microsoft's Intune App SDK (`src/intune` has it): nothing is ever managed. */
object Intune {
  const val available = false

  fun onApplicationCreate(application: Application) = Unit

  fun register(account: IAccount) = Unit

  fun unregister(account: IAccount) = Unit

  fun enrollmentStatus(account: IAccount): String? = null

  fun isManaged(account: IAccount): Boolean = false

  fun isCompanyPortalInstalled(): Boolean = false

  fun isSaveToPhotoLibraryAllowed(): Boolean = true

  fun isOpenFromAllowed(location: String): Boolean = true

  fun showSharingBlockedDialog(activity: Activity) = Unit

  fun remediate(exception: MsalException, starting: () -> Unit = {}, done: (Boolean) -> Unit): Boolean = false
}
