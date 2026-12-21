package com.mentra.entraauth

import org.junit.Assert.assertEquals
import org.junit.Test

class SignOutFlowTest {
  private val events = mutableListOf<String>()

  private fun signOut(
    lookup: Result<String?> = Result.success("bob"),
    unregisterFails: Boolean = false,
    signOutFails: Boolean = false,
  ) = SignOutFlow.run<String>(
    currentAccount = { found, failed -> lookup.fold(found, { failed(it as Exception) }) },
    unregister = { account ->
      events += "unregister $account"
      if (unregisterFails) throw IllegalStateException("no SDK")
    },
    signOut = { signedOut, failed ->
      events += "msal sign-out"
      if (signOutFails) failed(IllegalStateException("broker")) else signedOut()
    },
    forget = { events += "forget" },
    warn = { message, _ -> events += "warn $message" },
    resolve = { events += "resolved" },
    reject = { events += "rejected ${it.message}" },
  )

  @Test
  fun `MSAL signs out first, then the configuration is forgotten and the account unregistered`() {
    signOut()
    assertEquals(listOf("msal sign-out", "forget", "unregister bob", "resolved"), events)
  }

  @Test
  fun `a failed account lookup still signs out of MSAL`() {
    signOut(lookup = Result.failure(IllegalStateException("cache")))
    assertEquals(listOf("warn account lookup failed before sign-out", "msal sign-out", "forget", "resolved"), events)
  }

  @Test
  fun `a failed Intune unregistration still signs out of MSAL`() {
    signOut(unregisterFails = true)
    assertEquals(
      listOf("msal sign-out", "forget", "unregister bob", "warn Intune unregistration failed", "resolved"),
      events,
    )
  }

  @Test
  fun `a failed MSAL sign-out keeps the account registered and remembered`() {
    signOut(signOutFails = true)
    assertEquals(listOf("msal sign-out", "rejected broker"), events)
  }

  @Test
  fun `with nobody signed in, MSAL still signs out`() {
    signOut(lookup = Result.success(null))
    assertEquals(listOf("msal sign-out", "forget", "resolved"), events)
  }
}
