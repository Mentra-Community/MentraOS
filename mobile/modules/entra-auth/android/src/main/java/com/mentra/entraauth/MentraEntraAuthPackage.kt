package com.mentra.entraauth

import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/** Starts Intune's app protection with the Application, which the SDK needs before any token is asked for. */
class MentraEntraAuthPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(
      object : ApplicationLifecycleListener {
        override fun onCreate(application: Application) = Intune.onApplicationCreate(application)
      },
    )
}
