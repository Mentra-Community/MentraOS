package com.mentra.entraauth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class EntraClientConfigurationTest {
  private fun configuration(tenantId: String = "organizations", protectedApp: Boolean = false) =
    EntraClient.configuration("client", "msauth://com.mentra.mentra/hash", tenantId, protectedApp)

  @Test
  fun `a build without Intune's SDK declares no client capabilities`() {
    assertFalse(configuration().has("client_capabilities"))
  }

  @Test
  fun `a build with Intune's SDK declares app protection`() {
    assertEquals("protapp", configuration(protectedApp = true).getString("client_capabilities"))
  }

  @Test
  fun `the audience follows the tenant`() {
    val multi = configuration().getJSONArray("authorities").getJSONObject(0).getJSONObject("audience")
    assertEquals("AzureADMultipleOrgs", multi.getString("type"))
    val one = configuration(tenantId = "tenant-id").getJSONArray("authorities").getJSONObject(0).getJSONObject("audience")
    assertEquals("AzureADMyOrg", one.getString("type"))
    assertEquals("tenant-id", one.getString("tenant_id"))
  }
}
