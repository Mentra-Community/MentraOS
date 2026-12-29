package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveFileNamesTest {
    @Test
    fun baseNameDropsOnlyTheLastExtension() {
        assertEquals("I123456789", MentraLiveFileNames.baseName("I123456789.avif"))
        assertEquals("photo.v2", MentraLiveFileNames.baseName("photo.v2.jpg"))
        assertEquals("I123456789", MentraLiveFileNames.baseName("I123456789"))
    }

    @Test
    fun aLeadingDotIsPartOfTheName() {
        assertEquals(".hidden", MentraLiveFileNames.baseName(".hidden"))
        assertEquals("", MentraLiveFileNames.baseName(""))
    }
}
