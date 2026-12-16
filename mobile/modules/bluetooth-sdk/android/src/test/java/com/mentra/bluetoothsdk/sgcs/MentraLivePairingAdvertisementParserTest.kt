package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MentraLivePairingAdvertisementParserTest {
    @Test
    fun connectedPairingRecoveryRequiresExplicitPendingTarget() {
        assertFalse(
                isPendingMentraLivePairingTarget(
                        connectedName = "MENTRA_LIVE_BLE_OWNER",
                        connectedAddress = "AA:BB:CC:DD:EE:FF",
                        pendingName = "",
                        pendingAddress = "",
                )
        )
        assertTrue(
                isPendingMentraLivePairingTarget(
                        connectedName = "MENTRA_LIVE_BLE_TARGET",
                        connectedAddress = "AA:BB:CC:DD:EE:FF",
                        pendingName = "MENTRA_LIVE_BLE_TARGET",
                        pendingAddress = "",
                )
        )
        assertTrue(
                isPendingMentraLivePairingTarget(
                        connectedName = "MENTRA_LIVE_BLE_TARGET",
                        connectedAddress = "AA:BB:CC:DD:EE:FF",
                        pendingName = "OTHER",
                        pendingAddress = "aa:bb:cc:dd:ee:ff",
                )
        )
        assertFalse(
                isPendingMentraLivePairingTarget(
                        connectedName = "MENTRA_LIVE_BLE_TARGET",
                        connectedAddress = "AA:BB:CC:DD:EE:FF",
                        pendingName = "MENTRA_LIVE_BLE_TARGET",
                        pendingAddress = "11:22:33:44:55:66",
                )
        )
    }

    @Test
    fun connectedPairingRecoveryRequiresActiveGattConnection() {
        assertFalse(
                shouldRecoverConnectedMentraLivePairingTarget(
                        isConnected = false,
                        connectedName = "MENTRA_LIVE_BLE_TARGET",
                        connectedAddress = "AA:BB:CC:DD:EE:FF",
                        pendingName = "MENTRA_LIVE_BLE_TARGET",
                        pendingAddress = "AA:BB:CC:DD:EE:FF",
                )
        )
        assertTrue(
                shouldRecoverConnectedMentraLivePairingTarget(
                        isConnected = true,
                        connectedName = "MENTRA_LIVE_BLE_TARGET",
                        connectedAddress = "AA:BB:CC:DD:EE:FF",
                        pendingName = "MENTRA_LIVE_BLE_TARGET",
                        pendingAddress = "AA:BB:CC:DD:EE:FF",
                )
        )
    }

    @Test
    fun parsesMarkedSecurePairingAdvertisement() {
        val result = MentraLivePairingAdvertisementParser.parse(securePayload(pairingFlag = 1))

        assertEquals("1234", result?.pairingCode)
        assertTrue(result?.pairingMode == true)
    }

    @Test
    fun parsesMarkedOwnedAdvertisement() {
        val result = MentraLivePairingAdvertisementParser.parse(securePayload(pairingFlag = 0))

        assertEquals("1234", result?.pairingCode)
        assertFalse(result?.pairingMode == true)
    }

    @Test
    fun readsTheOwnerChangedFlagAndWindowIdFromTheV4Trailer() {
        val payload = securePayload(pairingFlag = 0)
        payload[6] = 4
        payload[7] = 0x05
        payload[12] = 0xC8.toByte()
        val result = MentraLivePairingAdvertisementParser.parse(payload)

        assertTrue(result?.ownerChanged == true)
        assertEquals(200, result?.pairingGeneration)
        assertFalse(result?.pairingMode == true)
    }

    @Test
    fun ownerChangedIsFalseWithoutTheFlag() {
        val result = MentraLivePairingAdvertisementParser.parse(securePayload(pairingFlag = 1))

        assertFalse(result?.ownerChanged == true)
    }

    @Test
    fun rejectsLegacyPayloadThatMatchesOldVersionCapabilityHeuristic() {
        val legacyPayload = ByteArray(27)
        legacyPayload[5] = 0
        legacyPayload[6] = 1
        legacyPayload[7] = 1
        legacyPayload[8] = 0x34
        legacyPayload[9] = 0x12

        assertNull(MentraLivePairingAdvertisementParser.parse(legacyPayload))
    }

    @Test
    fun rejectsUnmarkedFirstGenerationSecureTrailer() {
        val unmarkedPayload = securePayload(pairingFlag = 1)
        unmarkedPayload[10] = 0x11
        unmarkedPayload[11] = 0x22

        assertNull(MentraLivePairingAdvertisementParser.parse(unmarkedPayload))
    }

    @Test
    fun rejectsEveryLegacyVersionAndCapabilityCombination() {
        for (version in 0..255) {
            for (capability in 0..255) {
                val legacyPayload = ByteArray(27)
                legacyPayload[5] = 1
                legacyPayload[6] = version.toByte()
                legacyPayload[7] = capability.toByte()
                legacyPayload[10] = 0x4D
                // Offset 11 is padding in the legacy format, so it cannot contain the second
                // non-zero marker byte.
                legacyPayload[11] = 0
                assertNull(MentraLivePairingAdvertisementParser.parse(legacyPayload))
            }
        }
    }

    @Test
    fun modelIdIsReadOnlyWhenTheFirmwareFlagsIt() {
        val live2 = securePayload(0x01).also {
            it[7] = (0x01 or 0x08).toByte()
            it[12] = 7
            it[13] = 2
        }
        assertEquals(2, MentraLivePairingAdvertisementParser.parse(live2)?.modelId)

        // Older firmware: no MODEL_ID flag, and byte 13 is an XOR'd MAC byte that happens to be 2.
        val older = securePayload(0x01).also {
            it[12] = 7
            it[13] = 2
        }
        assertNull(MentraLivePairingAdvertisementParser.parse(older)?.modelId)
    }

    @Test
    fun advertisementModelIdIsAuthoritative() {
        assertEquals("Mentra Live", MentraLiveBase.modelForAdvertisement(1, "MentraLive2_03BE"))
        assertEquals("Mentra Live 2", MentraLiveBase.modelForAdvertisement(2, "Mentra_Live_03BE"))
        // A future product keeps its name from deciding the model.
        assertNull(MentraLiveBase.modelForAdvertisement(3, "Mentra_Live_03BE"))
        assertNull(MentraLiveBase.modelForAdvertisement(3, "MentraLive2_03BE"))
        // No advertisement: a stored name can still be recovered. A scan packet is classified separately.
        assertEquals("Mentra Live", MentraLiveBase.modelForAdvertisement(null, "Mentra_Live_03BE"))
        assertEquals("Mentra Live 2", MentraLiveBase.modelForAdvertisement(null, "MentraLive2_03BE"))
        assertNull(MentraLiveBase.modelForAdvertisement(null, "FutureGlasses"))
    }

    @Test
    fun manufacturerDataClassifiesBeforeTheName() {
        assertEquals(
                MentraDiscoveryKind.SUPPORTED,
                MentraDiscovery.classify("FutureGlasses", withModelId(1), true).kind,
        )
        assertEquals("Mentra Live", MentraDiscovery.classify("MentraLive2_03BE", withModelId(1), true).model)
        assertEquals("Mentra Live 2", MentraDiscovery.classify("Whatever", withModelId(2), true).model)

        val live3 = MentraDiscovery.classify("Mentra_Live_03BE", withModelId(3), true)
        assertEquals(MentraDiscoveryKind.UNSUPPORTED, live3.kind)
        assertEquals(3, live3.modelId)
        assertNull(live3.model)
        assertEquals(MentraDiscoveryKind.UNSUPPORTED, MentraDiscovery.classify("MentraLive2_99", withModelId(99), true).kind)

        assertEquals(MentraDiscoveryKind.MALFORMED, MentraDiscovery.classify("MentraLive2_03BE", withModelId(0), true).kind)
        assertEquals(
                MentraDiscoveryKind.MALFORMED,
                MentraDiscovery.classify("Mentra_Live_03BE", flaggedWithoutModelByte(), true).kind,
        )
        // A present trailer without a model ID is legacy only for a known legacy name.
        assertEquals(
                MentraDiscoveryKind.LEGACY,
                MentraDiscovery.classify("Mentra_Live_03BE", securePayload(1), true).kind,
        )
        assertEquals(
                MentraDiscoveryKind.MALFORMED,
                MentraDiscovery.classify("MentraLive2_03BE", securePayload(1), true).kind,
        )
        assertEquals(
                MentraDiscoveryKind.MALFORMED,
                MentraDiscovery.classify("FutureGlasses", securePayload(1), true).kind,
        )
        // The pre-marker payload is confirmed legacy only when the name is too.
        assertEquals(
                MentraDiscoveryKind.LEGACY,
                MentraDiscovery.classify("XyBLE_3008", ByteArray(8), true).kind,
        )
        assertEquals(
                MentraDiscoveryKind.MALFORMED,
                MentraDiscovery.classify("FutureGlasses", ByteArray(8), true).kind,
        )
        // The name packet can arrive before the scan response. Do not classify it yet.
        assertEquals(
                MentraDiscoveryKind.INCOMPLETE,
                MentraDiscovery.classify("Mentra_Live_03BE", null, false).kind,
        )
        assertEquals(
                MentraDiscoveryKind.INCOMPLETE,
                MentraDiscovery.classify("MentraLive2_03BE", null, false).kind,
        )
    }

    @Test
    fun bluetoothNameSaysWhichMentraLive() {
        assertEquals("Mentra Live 2", MentraLiveBase.modelForName("MentraLive2_03BE"))
        assertEquals("Mentra Live", MentraLiveBase.modelForName("Mentra_Live_03BE"))
        assertEquals("Mentra Live", MentraLiveBase.modelForName("MENTRA_LIVE_BLE_E511"))
        assertNull(MentraLiveBase.modelForName(null))
        assertNull(MentraLiveBase.modelForName("FutureGlasses"))
    }

    @Test
    fun mentraLive2NameIsListedHereButNotByOlderApps() {
        assertTrue(MentraLiveBase.isMentraLiveBluetoothName("MentraLive2_03BE"))
        assertTrue(MentraLiveBase.isMentraLiveBluetoothName("Mentra_Live_03BE"))
        // The rule older app versions apply: any name starting with mentra_live, any case.
        assertFalse("MentraLive2_03BE".lowercase().startsWith("mentra_live"))
    }

    private fun withModelId(modelId: Int): ByteArray {
        return securePayload(1).also {
            it[7] = (0x01 or 0x08).toByte()
            it[13] = modelId.toByte()
        }
    }

    /** Flag set, but the buffer ends before trailer byte 7. */
    private fun flaggedWithoutModelByte(): ByteArray {
        val full = withModelId(2)
        return full.copyOf(13)
    }

    private fun securePayload(pairingFlag: Int): ByteArray {
        return ByteArray(27).also {
            it[5] = pairingFlag.toByte()
            it[6] = 2
            it[7] = 1
            it[8] = 0x34
            it[9] = 0x12
            it[10] = 0x4D
            it[11] = 0x50
        }
    }
}
