package com.mentra.bluetoothsdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class GlassesStatusDeferredPhotosTest {
    @Test
    fun `deferred photos are unknown until the glasses say, and none is a known 0`() {
        val unknown = GlassesStatus.fromMap(emptyMap())
        assertNull(unknown.deferredPhotosVersion)
        assertFalse(unknown.toMap().containsKey("deferredPhotosVersion"))
        val none = GlassesStatus.fromMap(mapOf("deferredPhotosVersion" to 0))
        assertEquals(0, none.deferredPhotosVersion)
        assertEquals(0, none.toMap()["deferredPhotosVersion"])
    }
}
