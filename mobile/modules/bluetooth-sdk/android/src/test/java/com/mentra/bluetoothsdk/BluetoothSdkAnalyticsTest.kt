package com.mentra.bluetoothsdk

import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class BluetoothSdkAnalyticsTest {
    private fun connectedAnalytics(): BluetoothSdkAnalytics {
        val analytics = BluetoothSdkAnalytics(
            ApplicationProvider.getApplicationContext(),
            BluetoothSdkAnalyticsConfig(enabled = false),
        )
        analytics.initializeGlassesStatus(
            GlassesStatus.fromMap(
                mapOf(
                    "connected" to true,
                    "fullyBooted" to true,
                    "connectionState" to "CONNECTED",
                    "deviceModel" to "NIMO Simulator",
                ),
            ),
        )
        return analytics
    }

    private fun pendingReason(analytics: BluetoothSdkAnalytics): String? =
        BluetoothSdkAnalytics::class.java.getDeclaredField("pendingDisconnectReason")
            .apply { isAccessible = true }
            .get(analytics) as String?

    @Test
    fun `a simulated disconnect supplies a reason when no explicit request is pending`() {
        val analytics = connectedAnalytics()

        analytics.noteSimulatedDisconnect("profile_link_loss")

        assertEquals("profile_link_loss", pendingReason(analytics))
    }

    @Test
    fun `a simulated disconnect does not replace an explicit user reason`() {
        val analytics = connectedAnalytics()
        analytics.noteDisconnectRequested(BluetoothSdkAnalyticsTracker.DISCONNECT_USER)

        analytics.noteSimulatedDisconnect("profile_link_loss")

        assertEquals(BluetoothSdkAnalyticsTracker.DISCONNECT_USER, pendingReason(analytics))
    }
}
