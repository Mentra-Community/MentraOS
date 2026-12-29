package com.mentra.bluetoothsdk.sgcs

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

// coreTokenOwner decodes with android.util.Base64, which skips characters outside the alphabet
// where java.util.Base64 throws; Robolectric runs the real Android decoder.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class MentraLiveIncidentPolicyTest {
    private val ownership = MentraLiveIncidentPolicy.INCIDENT_RELAY_OWNERSHIP_MS

    @Test
    fun anotherReportCannotTakeARelayNameWhileItsOwnerHoldsIt() {
        assertTrue(MentraLiveIncidentPolicy.relayBusy("rep_a", 1_000L, "rep_b", 1_000L + ownership - 1))
        assertFalse(MentraLiveIncidentPolicy.relayBusy("rep_a", 1_000L, "rep_b", 1_000L + ownership))
    }

    @Test
    fun theSameReportCanAlwaysTakeItsOwnRelayName() {
        assertFalse(MentraLiveIncidentPolicy.relayBusy("rep_a", 1_000L, "rep_a", 1_000L))
    }

    @Test
    fun coreTokenOwnerIsTheIssuerAndSubject() {
        val claims = "{\"iss\":\"https://core\",\"sub\":\"user/42?\"}"
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString(claims.toByteArray())
        assertEquals("https://core|user/42?", MentraLiveIncidentPolicy.coreTokenOwner("h.$payload.s"))
    }

    @Test
    fun coreTokenOwnerIsNullForUnreadableTokens() {
        assertNull(MentraLiveIncidentPolicy.coreTokenOwner(null))
        assertNull(MentraLiveIncidentPolicy.coreTokenOwner("no-dots"))
        assertNull(MentraLiveIncidentPolicy.coreTokenOwner("h.bm90IGpzb24.s"))
    }

    @Test
    fun heldBesFileNamesKeepOnlySafeCharacters() {
        assertEquals("rep_1.a-b.json", MentraLiveIncidentPolicy.besHeldFileName("rep_1.a-b"))
        assertEquals("rep__x_y.json", MentraLiveIncidentPolicy.besHeldFileName("rep/:x y"))
    }
}
