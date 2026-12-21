package com.mentra.bluetoothsdk

/** Whether the glasses are on the person's face, as their wear sensor reports it. */
enum class WearState(val value: String) {
    WORN("worn"),
    NOT_WORN("not_worn"),
    /**
     * Not known: no glasses connected, glasses without a wear sensor, no report since connect, or
     * a report from a sensor that isn't sensing or hasn't settled yet.
     */
    UNKNOWN("unknown");

    internal companion object {
        fun fromValue(value: String?): WearState = values().firstOrNull { it.value == value } ?: UNKNOWN
    }
}

/** The wear state and when it last changed. */
data class WearStatus(
    val state: WearState,
    /** Milliseconds since epoch of the last change of [state]; null if it never changed. */
    val changedAt: Long?,
) {
    internal fun toMap(): Map<String, Any> =
        buildMap {
            put("state", state.value)
            changedAt?.let { put("changedAt", it) }
        }
}

/** What the connected glasses can do with wear detection. */
data class WearSupport(
    /** The connected glasses have a wear sensor (Mentra Live and Mentra Live 2). */
    val wearSensor: Boolean,
    /** The connected glasses take [MentraBluetoothSdk.setUnwornPowerOffTimeout]. */
    val unwornPowerOffTimeout: Boolean,
) {
    internal fun toMap(): Map<String, Any> =
        mapOf("wearSensor" to wearSensor, "unwornPowerOffTimeout" to unwornPowerOffTimeout)
}

/** The wear settings the SDK holds and the glasses report. */
data class WearSettings(
    /** The value the SDK holds and sends on every connection ([MentraBluetoothSdk.setWearDetectionEnabled]). */
    val wearDetectionEnabled: Boolean,
    /** The value the SDK holds and sends on every connection ([MentraBluetoothSdk.setUnwornPowerOffEnabled]). */
    val unwornPowerOffEnabled: Boolean,
    /** The unworn power-off timeout the glasses last reported, in milliseconds; null if not reported this connection. */
    val unwornPowerOffTimeoutMs: Int?,
    val supported: WearSupport,
) {
    internal fun toMap(): Map<String, Any> =
        buildMap {
            put("wearDetectionEnabled", wearDetectionEnabled)
            put("unwornPowerOffEnabled", unwornPowerOffEnabled)
            unwornPowerOffTimeoutMs?.let { put("unwornPowerOffTimeoutMs", it) }
            put("supported", supported.toMap())
        }
}

/**
 * The wear state's one home: the glasses' reports land here, in the `glasses` store, and the
 * public [WearStatus] and [WearSettings] are read from here.
 */
internal object WearStore {
    const val STATE = "wearState"
    const val CHANGED_AT = "wearStateChangedAt"
    const val SENSOR = "wearSensor"
    /** 0: not reported this connection. */
    const val TIMEOUT_MS = "unwornPowerOffTimeoutMs"
    const val TIMEOUT_SUPPORTED = "unwornPowerOffTimeoutSupported"

    /** Glasses keys whose change can change [settings]. */
    val SETTINGS_GLASSES_KEYS = setOf(SENSOR, TIMEOUT_MS, TIMEOUT_SUPPORTED)
    /** Bluetooth keys whose change can change [settings]. */
    val SETTINGS_BLUETOOTH_KEYS = setOf("wear_detection_enabled", "unworn_power_off_enabled")

    /** Accepted range of the unworn power-off timeout, in milliseconds (one minute to one day). */
    const val TIMEOUT_MIN_MS = 60_000
    const val TIMEOUT_MAX_MS = 86_400_000

    /**
     * The state a report says. A sensor that isn't [sensing], or whose debounce hasn't [confirmed]
     * a state since boot, says nothing; firmware without those fields is taken at its word.
     */
    fun derive(on: Boolean, sensing: Boolean?, confirmed: Boolean?): WearState =
        when {
            sensing == false || confirmed == false -> WearState.UNKNOWN
            on -> WearState.WORN
            else -> WearState.NOT_WORN
        }

    /**
     * Whether [current] is news to listeners that last saw [previous]: only a change of state is.
     * [applyState] stores the time of a change before the state, and each store write can reach
     * the SDK's dispatch, so comparing whole statuses would announce the new time with the old state.
     */
    fun isNewState(previous: WearStatus?, current: WearStatus): Boolean =
        previous != null && previous.state != current.state

    fun applyState(state: WearState, now: Long = System.currentTimeMillis()) {
        if (WearState.fromValue(DeviceStore.get("glasses", STATE) as? String) == state) return
        DeviceStore.apply("glasses", CHANGED_AT, now)
        DeviceStore.apply("glasses", STATE, state.value)
    }

    /** A wear report: `sr_wrst` on Mentra Live, `worn` on Mentra Live 2. */
    fun applyReport(on: Boolean, sensing: Boolean?, confirmed: Boolean?, timeoutMs: Int?) {
        if (timeoutMs != null && timeoutMs > 0) DeviceStore.apply("glasses", TIMEOUT_MS, timeoutMs)
        applyState(derive(on, sensing, confirmed))
    }

    fun setSensor(present: Boolean) = DeviceStore.apply("glasses", SENSOR, present)

    fun setTimeoutSupported(supported: Boolean) = DeviceStore.apply("glasses", TIMEOUT_SUPPORTED, supported)

    fun setTimeoutMs(ms: Int) = DeviceStore.apply("glasses", TIMEOUT_MS, ms)

    /**
     * Whether a timeout answer settles a set of [requestedMs]. A read's answer (ok, with the
     * value held) can come in while a set waits; a refusal or a failure always answers the set.
     */
    fun answersTimeoutSet(answer: Map<String, Any?>, requestedMs: Int): Boolean =
        answer["ok"] != true || (answer["ms"] as? Number)?.toInt() == requestedMs

    /** The glasses are gone: nothing about them is known. */
    fun clear() {
        setSensor(false)
        setTimeoutSupported(false)
        setTimeoutMs(0)
        applyState(WearState.UNKNOWN)
    }

    fun status(): WearStatus =
        WearStatus(
            state = WearState.fromValue(DeviceStore.get("glasses", STATE) as? String),
            changedAt = (DeviceStore.get("glasses", CHANGED_AT) as? Number)?.toLong()?.takeIf { it > 0 },
        )

    fun settings(): WearSettings =
        WearSettings(
            wearDetectionEnabled =
                DeviceStore.get("bluetooth", "wear_detection_enabled") as? Boolean
                    ?: BluetoothSdkDefaults.WEAR_DETECTION_ENABLED,
            unwornPowerOffEnabled =
                DeviceStore.get("bluetooth", "unworn_power_off_enabled") as? Boolean
                    ?: BluetoothSdkDefaults.UNWORN_POWER_OFF_ENABLED,
            unwornPowerOffTimeoutMs = (DeviceStore.get("glasses", TIMEOUT_MS) as? Number)?.toInt()?.takeIf { it > 0 },
            supported =
                WearSupport(
                    wearSensor = DeviceStore.get("glasses", SENSOR) as? Boolean ?: false,
                    unwornPowerOffTimeout = DeviceStore.get("glasses", TIMEOUT_SUPPORTED) as? Boolean ?: false,
                ),
        )
}
