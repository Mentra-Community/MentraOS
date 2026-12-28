package com.mentra.bluetoothsdk.services

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import com.mentra.bluetoothsdk.DeviceStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ForegroundServiceNotificationTest {
    private val notifications =
        RuntimeEnvironment.getApplication().getSystemService(NotificationManager::class.java)
    private val controller = Robolectric.buildService(ForegroundService::class.java)

    @Before
    fun startDisconnected() {
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.BLUETOOTH_CONNECT)
        setConnected(false)
    }

    @After
    fun resetStore() = setConnected(false)

    @Test
    fun `does not claim a connection before glasses connect`() {
        controller.create().startCommand(0, 1)

        assertEquals("Mentra" to "Glasses not connected", shown())
        controller.destroy()
    }

    @Test
    fun `follows glasses connecting and disconnecting`() {
        controller.create().startCommand(0, 1)

        setConnected(true)
        assertEquals("Mentra Connected" to "Smart glasses connected", shown())

        setConnected(false)
        assertEquals("Mentra" to "Glasses not connected", shown())
        controller.destroy()
    }

    @Test
    fun `starts with the connected text when glasses are already connected`() {
        setConnected(true)
        controller.create().startCommand(0, 1)

        assertEquals("Mentra Connected" to "Smart glasses connected", shown())
        controller.destroy()
    }

    @Test
    fun `does not post again after the service is destroyed`() {
        controller.create().startCommand(0, 1)
        controller.destroy()
        notifications.cancelAll()

        setConnected(true)

        assertNull(shadowOf(notifications).getNotification(ForegroundService.NOTIFICATION_ID))
    }

    private fun setConnected(connected: Boolean) {
        DeviceStore.store.set("glasses", "connected", connected)
        ShadowLooper.runUiThreadTasksIncludingDelayedTasks()
    }

    private fun shown(): Pair<String?, String?> {
        val extras = shadowOf(notifications).getNotification(ForegroundService.NOTIFICATION_ID).extras
        return extras.getString(Notification.EXTRA_TITLE) to extras.getString(Notification.EXTRA_TEXT)
    }
}
