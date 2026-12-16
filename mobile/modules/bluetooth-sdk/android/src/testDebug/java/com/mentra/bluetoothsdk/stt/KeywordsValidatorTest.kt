package com.mentra.bluetoothsdk.stt

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class KeywordsValidatorTest {
    private val symbols = KeywordsValidator.symbols("<blk> 0\nHH 1\nEY1 2\nM 3\nEH1 4\nN 5\nT 6\nR 7\nAH0 8\n")

    @Test
    fun readsSymbols() {
        assertEquals(setOf("<blk>", "HH", "EY1", "M", "EH1", "N", "T", "R", "AH0"), symbols)
    }

    @Test
    fun acceptsTheBuiltInForm() {
        assertNull(KeywordsValidator.problem("HH EY1 M EH1 N T R AH0 :3.2 #0.02 @HEY_MENTRA\n\nHH EY1 M EH1 N T R AH0\n", symbols))
    }

    @Test
    fun rejectsAnUnknownToken() {
        val problem = KeywordsValidator.problem("HH EY1 M EH1 N T R AH0 :3.2\nHH EY M EH1 N T R AH0", symbols)
        assertNotNull(problem)
        assertEquals(true, problem!!.startsWith("line 2:"))
    }

    @Test
    fun rejectsMalformedNumbers() {
        assertNotNull(KeywordsValidator.problem("HH EY1 :3.2x", symbols))
        assertNotNull(KeywordsValidator.problem("HH EY1 #", symbols))
        assertNotNull(KeywordsValidator.problem("HH EY1 #NaN", symbols))
        assertNotNull(KeywordsValidator.problem("HH EY1 :Infinity", symbols))
    }

    @Test
    fun rejectsLinesWithoutTokensAndEmptyFiles() {
        assertNotNull(KeywordsValidator.problem(":3.2 #0.02 @HEY_MENTRA", symbols))
        assertNotNull(KeywordsValidator.problem("HH EY1 @", symbols))
        assertNotNull(KeywordsValidator.problem("\n \n", symbols))
    }
}
