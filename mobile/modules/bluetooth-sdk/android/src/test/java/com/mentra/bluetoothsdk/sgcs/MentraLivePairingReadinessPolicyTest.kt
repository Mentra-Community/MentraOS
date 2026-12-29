package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothDevice
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.sgcs.MentraLivePairingReadinessPolicy.Readiness
import com.mentra.bluetoothsdk.sgcs.MentraLivePairingReadinessPolicy.ReadinessOutcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLivePairingReadinessPolicyTest {
    @Test
    fun nothingIsPromotedBeforeGlassesReady() {
        assertEquals(ReadinessOutcome.AWAIT_GLASSES_READY, outcome(glassesReady = false, alreadyReady = true, awaitingPairingInfo = true, ownerCommitPending = true))
        assertEquals(ReadinessOutcome.AWAIT_GLASSES_READY, outcome(glassesReady = false))
    }

    @Test
    fun anAlreadyReadySessionWinsOverEveryWait() {
        assertEquals(ReadinessOutcome.ALREADY_READY, outcome(alreadyReady = true, awaitingPairingInfo = true, ownerCommitPending = true))
    }

    @Test
    fun pairingInfoIsAwaitedBeforeTheOwnerCommit() {
        assertEquals(ReadinessOutcome.AWAIT_PAIRING_INFO, outcome(awaitingPairingInfo = true, ownerCommitPending = true))
        assertEquals(ReadinessOutcome.AWAIT_OWNER_COMMIT, outcome(ownerCommitPending = true))
    }

    @Test
    fun glassesReadyWithNothingPendingPromotes() {
        assertEquals(ReadinessOutcome.READY, outcome())
    }

    private fun outcome(
            glassesReady: Boolean = true,
            alreadyReady: Boolean = false,
            awaitingPairingInfo: Boolean = false,
            ownerCommitPending: Boolean = false,
    ) = MentraLivePairingReadinessPolicy.readinessOutcome(glassesReady, alreadyReady, awaitingPairingInfo, ownerCommitPending)

    private val bonded = BluetoothDevice.BOND_BONDED
    private val unbonded = BluetoothDevice.BOND_NONE

    @Test
    fun `constants match the spec`() {
        assertEquals(5_000L, MentraLivePairingReadinessPolicy.UNKNOWN_CAPABILITY_PAIRING_INFO_WAIT_MS)
        assertEquals(15_000L, MentraLivePairingReadinessPolicy.SECURE_FIRMWARE_REFRESH_MS)
    }

    @Test
    fun `the selected row decides and session pairing_info only fills an unknown row`() {
        val policy = MentraLivePairingReadinessPolicy
        assertTrue(policy.isSecurePairingTarget(true, null))
        assertTrue(policy.isSecurePairingTarget(true, false))
        // A row listed as legacy stays legacy (a rolled-back unit is never re-read as secure).
        assertFalse(policy.isSecurePairingTarget(false, true))
        assertFalse(policy.isSecurePairingTarget(false, null))
        assertTrue(policy.isSecurePairingTarget(null, true))
        assertFalse(policy.isSecurePairingTarget(null, false))
        assertFalse(policy.isSecurePairingTarget(null, null))
    }

    @Test
    fun `automatic reconnects are never gated`() {
        for (selected in listOf(true, false, null)) for (session in listOf(true, false, null)) {
            assertEquals(
                    Readiness.READY,
                    readiness(explicit = false, selected = selected, session = session, bond = unbonded),
            )
        }
    }

    @Test
    fun `unknown capability waits for pairing_info, then is legacy and ready without one`() {
        assertEquals(Readiness.AWAIT_PAIRING_INFO, readiness(selected = null, session = null))
        assertEquals(Readiness.READY, readiness(selected = null, session = null, expired = true))
    }

    @Test
    fun `unknown capability with a secure pairing_info follows the secure rule`() {
        assertEquals(Readiness.AWAIT_OWNER_COMMIT, readiness(selected = null, session = true, bond = unbonded))
        assertEquals(
                Readiness.AWAIT_OWNER_COMMIT,
                readiness(selected = null, session = true, bond = bonded, committed = false),
        )
        assertEquals(Readiness.READY, readiness(selected = null, session = true, bond = bonded, committed = true))
        // A late secure report after the wait expired still applies the secure rule.
        assertEquals(
                Readiness.AWAIT_OWNER_COMMIT,
                readiness(selected = null, session = true, expired = true, bond = unbonded),
        )
    }

    @Test
    fun `unknown capability with a legacy pairing_info is ready at once`() {
        assertEquals(Readiness.READY, readiness(selected = null, session = false, bond = unbonded))
    }

    @Test
    fun `known rows never wait for pairing_info`() {
        assertEquals(Readiness.AWAIT_OWNER_COMMIT, readiness(selected = true, session = null, bond = unbonded))
        assertEquals(Readiness.READY, readiness(selected = true, session = null, bond = bonded, committed = true))
        assertEquals(Readiness.READY, readiness(selected = false, session = null, bond = unbonded))
        assertEquals(Readiness.READY, readiness(selected = false, session = true, bond = unbonded))
    }

    @Test
    fun `the pairing_info wait is bounded`() {
        for (explicit in listOf(true, false)) for (selected in listOf(true, false, null)) {
            for (session in listOf(true, false, null)) {
                for (bond in listOf(bonded, unbonded, BluetoothDevice.BOND_BONDING, null)) {
                    for (committed in listOf(true, false)) {
                        // Once it expired it never applies.
                        assertNotEquals(
                                Readiness.AWAIT_PAIRING_INFO,
                                readiness(explicit, selected, session, true, bond, committed),
                        )
                    }
                }
            }
        }
    }

    @Test
    fun `an explicit pair reads bonding while Android's prompts wait on the person`() {
        fun state(explicit: Boolean = true, ready: Boolean = false, bond: Int, current: String) =
                MentraLivePairingReadinessPolicy.connectionStateForBond(explicit, ready, bond, current)
        assertEquals(ConnTypes.BONDING, state(bond = BluetoothDevice.BOND_BONDING, current = ConnTypes.CONNECTING))
        assertEquals(ConnTypes.CONNECTING, state(bond = bonded, current = ConnTypes.BONDING))
        assertEquals(ConnTypes.CONNECTING, state(bond = unbonded, current = ConnTypes.BONDING))
        assertNull(state(bond = bonded, current = ConnTypes.CONNECTING))
        // Ready glasses and automatic reconnects keep their state.
        assertNull(state(ready = true, bond = BluetoothDevice.BOND_BONDING, current = ConnTypes.CONNECTED))
        assertNull(state(explicit = false, bond = BluetoothDevice.BOND_BONDING, current = ConnTypes.CONNECTING))
    }

    @Test
    fun `a ready session without pairing_info clears the secure firmware memory`() {
        assertEquals(false, MentraLivePairingReadinessPolicy.secureFirmwareAfterReadySession(pairingInfoSeen = false))
        assertNull(MentraLivePairingReadinessPolicy.secureFirmwareAfterReadySession(pairingInfoSeen = true))
    }

    @Test
    fun `secure trailer memory starts empty with each scan`() {
        val memory = MentraLiveSecureTrailerScanMemory()
        memory.noteSecureTrailer("AA:BB:CC:DD:EE:01")
        assertTrue(memory.contains("AA:BB:CC:DD:EE:01"))
        assertFalse(memory.contains("AA:BB:CC:DD:EE:02"))
        assertFalse(memory.contains(null))
        memory.onScanStart()
        assertFalse(memory.contains("AA:BB:CC:DD:EE:01"))
    }

    private fun readiness(
            explicit: Boolean = true,
            selected: Boolean?,
            session: Boolean?,
            expired: Boolean = false,
            bond: Int? = unbonded,
            committed: Boolean = false,
    ): Readiness =
            MentraLivePairingReadinessPolicy.readiness(
                    explicitPairing = explicit,
                    selectedCapability = selected,
                    sessionPairingInfoSecure = session,
                    unknownCapabilityWaitExpired = expired,
                    bondState = bond,
                    ownerCommitted = committed,
            )
}
