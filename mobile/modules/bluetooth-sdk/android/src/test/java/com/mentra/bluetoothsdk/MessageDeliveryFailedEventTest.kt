package com.mentra.bluetoothsdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MessageDeliveryFailedEventTest {
    @Test
    fun `a failed delivery names the message, the reason and its mId when it had one`() {
        val event = MessageDeliveryFailedEvent(mapOf("commandType" to "take_photo", "reason" to "no_ack", "mId" to 42))
        assertEquals("take_photo", event.commandType)
        assertEquals(42L, event.messageId)
        assertEquals(mapOf("commandType" to "take_photo", "reason" to "no_ack", "mId" to 42L), event.values)
        assertNull(MessageDeliveryFailedEvent(mapOf("commandType" to "request_version", "reason" to "no_version_info")).messageId)
    }
}
