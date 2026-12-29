package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.utils.DeviceTypes

internal data class MentraLivePairingAdvertisement(
    val pairingMode: Boolean,
    val pairingCode: String,
    /**
     * The glasses' `window_id`: moves on each pairing-mode entry. Null when the byte is absent.
     */
    val pairingGeneration: Int? = null,
    /**
     * Trailer flag `OWNER_CHANGED`: the window [pairingGeneration] committed a different phone.
     * Unauthenticated, so it only triggers one verification reconnect.
     */
    val ownerChanged: Boolean = false,
    /** Trailer byte 7 when the MODEL_ID flag is set: 1 Mentra Live, 2 Mentra Live 2. Null on older firmware. */
    val modelId: Int? = null,
    /**
     * True when the firmware set the MODEL_ID flag, including a truncated trailer that never
     * carried the byte. A missing flag is older firmware; a set flag with no byte is malformed.
     */
    val modelIdAdvertised: Boolean = false,
)

internal object MentraLivePairingAdvertisementParser {
    /** The company ID Mentra's manufacturer data is advertised under. */
    const val MANUFACTURER_ID = 0xB822
    private const val PAIRING_FLAG_OFFSET = 5
    private const val PAIRING_DISCOVERABLE: Byte = 0x01
    private const val PROTOCOL_VERSION_OFFSET = PAIRING_FLAG_OFFSET + 1
    private const val CAPABILITY_OFFSET = PROTOCOL_VERSION_OFFSET + 1
    private const val CODE_LOW_OFFSET = CAPABILITY_OFFSET + 1
    private const val CODE_HIGH_OFFSET = CODE_LOW_OFFSET + 1
    private const val MAGIC_FIRST_OFFSET = CODE_HIGH_OFFSET + 1
    private const val MAGIC_SECOND_OFFSET = MAGIC_FIRST_OFFSET + 1
    private const val PAIRING_GENERATION_OFFSET = MAGIC_SECOND_OFFSET + 1
    private const val MODEL_ID_OFFSET = PAIRING_GENERATION_OFFSET + 1
    private const val PROTOCOL_VERSION_MIN = 2
    private const val PROTOCOL_VERSION_MAX = 15
    private const val SECURE_PAIRING_CAPABILITY = 0x01
    private const val OWNER_CHANGED_FLAG = 0x04
    /** Firmware sets this when trailer byte 7 is the model ID; older firmware has a MAC byte there. */
    private const val MODEL_ID_FLAG = 0x08
    const val MODEL_ID_LIVE = 1
    const val MODEL_ID_LIVE_2 = 2
    private const val MAGIC_FIRST = 0x4D // M
    private const val MAGIC_SECOND = 0x50 // P

    /**
     * Parses company-id-stripped 0xB822 manufacturer data.
     *
     * Legacy firmware stores an XOR'd Classic MAC where the original pairing implementation
     * expected version and capability bytes. Requiring the `MP` marker makes the formats
     * unambiguous instead of probabilistically classifying MAC bytes as a secure trailer.
     */
    fun parse(manufacturerData: ByteArray?): MentraLivePairingAdvertisement? {
        if (manufacturerData == null || manufacturerData.size <= MAGIC_SECOND_OFFSET) {
            return null
        }

        val version = manufacturerData[PROTOCOL_VERSION_OFFSET].toInt() and 0xFF
        val capability = manufacturerData[CAPABILITY_OFFSET].toInt() and 0xFF
        val magicFirst = manufacturerData[MAGIC_FIRST_OFFSET].toInt() and 0xFF
        val magicSecond = manufacturerData[MAGIC_SECOND_OFFSET].toInt() and 0xFF
        if (version !in PROTOCOL_VERSION_MIN..PROTOCOL_VERSION_MAX ||
            (capability and SECURE_PAIRING_CAPABILITY) == 0 ||
            magicFirst != MAGIC_FIRST ||
            magicSecond != MAGIC_SECOND
        ) {
            return null
        }

        val codeLow = manufacturerData[CODE_LOW_OFFSET].toInt() and 0xFF
        val codeHigh = manufacturerData[CODE_HIGH_OFFSET].toInt() and 0xFF
        val pairingGeneration =
                if (manufacturerData.size > PAIRING_GENERATION_OFFSET) {
                    manufacturerData[PAIRING_GENERATION_OFFSET].toInt() and 0xFF
                } else {
                    null
                }
        val modelIdAdvertised = (capability and MODEL_ID_FLAG) != 0
        return MentraLivePairingAdvertisement(
            pairingMode = manufacturerData[PAIRING_FLAG_OFFSET] == PAIRING_DISCOVERABLE,
            pairingCode = String.format("%02X%02X", codeHigh, codeLow),
            pairingGeneration = pairingGeneration,
            ownerChanged = (capability and OWNER_CHANGED_FLAG) != 0,
            modelId =
                    if (modelIdAdvertised && manufacturerData.size > MODEL_ID_OFFSET) {
                        manufacturerData[MODEL_ID_OFFSET].toInt() and 0xFF
                    } else {
                        null
                    },
            modelIdAdvertised = modelIdAdvertised,
        )
    }

    /** True when the advertisement carries a secure-pairing trailer with the pairing flag set. */
    fun isPairingDiscoverable(manufacturerData: ByteArray?): Boolean =
            parse(manufacturerData)?.pairingMode == true

    /** True when the advertisement carries a secure-pairing trailer, whatever its pairing flag. */
    fun advertisesPairingFlag(manufacturerData: ByteArray?): Boolean = parse(manufacturerData) != null
}

/**
 * What one advertisement says about which Mentra product this is.
 *
 * Manufacturer data decides. The Bluetooth name is used only for confirmed legacy hardware,
 * and only when that data has arrived and does not carry a model ID. A name-only packet is
 * [MentraDiscoveryKind.INCOMPLETE]: the model ID travels in the scan response and may show up
 * on the next callback. See `mentra_live/bes/docs/mentra-discovery.md`.
 */
internal enum class MentraDiscoveryKind {
    /** Model ID 1 or 2. The name is irrelevant. */
    SUPPORTED,
    /** A model ID this app does not implement. Show it; do not pair it or send it firmware. */
    UNSUPPORTED,
    /** Pre-model-ID firmware whose name is a known Mentra Live name. */
    LEGACY,
    /** No Mentra manufacturer data yet. Do not classify, and do not drop a previous decision. */
    INCOMPLETE,
    /** Mentra bytes that do not identify a product. Do not fall back to the name. */
    MALFORMED,
}

internal data class MentraDiscovery(
    val kind: MentraDiscoveryKind,
    val model: String? = null,
    val modelId: Int? = null,
) {
    companion object {
        fun isLegacyName(name: String?): Boolean {
            if (name.isNullOrEmpty()) return false
            return name == "Xy_A" ||
                    name.startsWith("XyBLE_") ||
                    name.startsWith("XyBT_") ||
                    name.startsWith("MENTRA_LIVE_BLE") ||
                    name.startsWith("MENTRA_LIVE_BT") ||
                    name.lowercase().startsWith("mentra_live_")
        }

        /**
         * A paired device recovered with no advertisement. MentraLive2_ is the name this app stored
         * for Live 2; legacy prefixes are Live 1. Any other name is not a product.
         */
        fun knownNameModel(name: String?): String? {
            if (name.isNullOrBlank()) return null
            if (name.lowercase().startsWith("mentralive2_")) return DeviceTypes.LIVE_2
            if (isLegacyName(name)) return DeviceTypes.LIVE
            return null
        }

        /** Any name a Mentra Live or Mentra Live 2 has advertised or been stored under. */
        fun isMentraLiveBluetoothName(name: String?): Boolean {
            if (name.isNullOrEmpty()) {
                return false
            }
            return name == "Xy_A" ||
                    name.startsWith("XyBLE_") ||
                    name.startsWith("MENTRA_LIVE_BLE") ||
                    name.startsWith("MENTRA_LIVE_BT") ||
                    name.lowercase().startsWith("mentra_live") ||
                    // Mentra Live 2 (MentraLive2_XXXX): a name older app versions don't list.
                    name.lowercase().startsWith("mentralive2_")
        }

        fun classify(name: String?, manufacturerData: ByteArray?, sawManufacturerData: Boolean): MentraDiscovery {
            if (!sawManufacturerData) return MentraDiscovery(MentraDiscoveryKind.INCOMPLETE)
            val parsed = MentraLivePairingAdvertisementParser.parse(manufacturerData)
            if (parsed == null) {
                return if (isLegacyName(name)) {
                    MentraDiscovery(MentraDiscoveryKind.LEGACY, DeviceTypes.LIVE)
                } else {
                    MentraDiscovery(MentraDiscoveryKind.MALFORMED)
                }
            }
            if (!parsed.modelIdAdvertised) {
                return if (isLegacyName(name)) {
                    MentraDiscovery(MentraDiscoveryKind.LEGACY, DeviceTypes.LIVE)
                } else {
                    MentraDiscovery(MentraDiscoveryKind.MALFORMED)
                }
            }
            val modelId = parsed.modelId ?: return MentraDiscovery(MentraDiscoveryKind.MALFORMED)
            return when (modelId) {
                MentraLivePairingAdvertisementParser.MODEL_ID_LIVE ->
                    MentraDiscovery(
                        MentraDiscoveryKind.SUPPORTED,
                        DeviceTypes.LIVE,
                        modelId,
                    )
                MentraLivePairingAdvertisementParser.MODEL_ID_LIVE_2 ->
                    MentraDiscovery(
                        MentraDiscoveryKind.SUPPORTED,
                        DeviceTypes.LIVE_2,
                        modelId,
                    )
                0 -> MentraDiscovery(MentraDiscoveryKind.MALFORMED, modelId = 0)
                else -> MentraDiscovery(MentraDiscoveryKind.UNSUPPORTED, modelId = modelId)
            }
        }
    }
}
