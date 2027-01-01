package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.simulated.SimulatedAudioStreamMode
import com.mentra.bluetoothsdk.simulated.SimulatedConnectionTiming
import com.mentra.bluetoothsdk.simulated.SimulatedScanOutcome

/** Kind of a recorded simulated display command. */
enum class SimulatedDisplayEventKind {
    CLEAR,
    TEXT,
    TEXT_WALL,
    DOUBLE_TEXT_WALL,
    BITMAP,
}

/** One display command in call order, as the simulated glasses would have rendered it. */
data class SimulatedDisplayEvent(
    val kind: SimulatedDisplayEventKind,
    val text: String? = null,
    val top: String? = null,
    val bottom: String? = null,
    val base64ImageData: String? = null,
)

/**
 * Scriptable handle for the built-in simulated glasses.
 *
 * [MentraBluetoothSdk.connectSimulated] returns this handle after connecting the simulated device.
 * Injected events flow through the same [Bridge] event sinks as real hardware events, so listeners
 * observe the same mic, touch, head-up, and connection signals as they would for a physical pair.
 */
interface SimulatedGlasses {
    /** Display commands recorded since the last [clearDisplayTranscript], in call order. */
    fun displayTranscript(): List<SimulatedDisplayEvent>

    fun clearDisplayTranscript()

    /** Deliver a PCM frame using the profile's microphone source. */
    fun injectMicPcm(pcm: ByteArray)

    /** Deliver a PCM frame with an explicit microphone source. */
    fun injectMicPcm(
        source: String,
        pcm: ByteArray,
    )

    /** Deliver an LC3 frame through the synthetic audio path. */
    fun injectMicLc3(frames: ByteArray)

    fun injectTouch(gesture: TouchGesture)

    fun injectHeadUp(headUp: Boolean)

    fun injectError(
        error: String,
        code: String? = null,
    )

    fun setScanOutcome(outcome: SimulatedScanOutcome)

    fun setBluetoothReady(ready: Boolean)

    fun setConnectionTiming(timing: SimulatedConnectionTiming)

    fun setAudioStreamMode(mode: SimulatedAudioStreamMode)

    /**
     * Flip the observable connection state to disconnected without tearing down this handle.
     * A null reason uses the profile's configured disconnect reason.
     */
    fun simulateDisconnect(reason: String? = null)

    fun simulateReconnect()
}
