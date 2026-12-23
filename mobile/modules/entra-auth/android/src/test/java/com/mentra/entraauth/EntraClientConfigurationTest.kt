package com.mentra.entraauth

import org.junit.Assert.assertEquals
import org.junit.Test

class EntraClientConfigurationTest {
  private fun configuration(tenantId: String = "organizations") =
    EntraClient.configuration("client", "msauth://com.mentra.mentra/hash", tenantId)

  @Test
  fun `the app declares app protection`() {
    assertEquals("protapp", configuration().getString("client_capabilities"))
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
