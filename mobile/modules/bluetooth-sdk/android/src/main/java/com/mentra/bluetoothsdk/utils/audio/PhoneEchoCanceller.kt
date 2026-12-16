package com.mentra.bluetoothsdk.utils.audio

import android.media.AudioDeviceInfo
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.AudioTrack
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import java.util.concurrent.atomic.AtomicInteger

/**
 * Cancels the echo of the app's own speech on the phone's own microphone.
 *
 * While the phone mic records ([setEnabled]), each [PcmStreamPlayer] that plays from the phone's
 * built-in speaker hands what it plays to [render], and [PhoneMic] passes every capture buffer
 * through [processCapture] before anything else hears it. The canceller is WebRTC's AEC3, the same
 * native code as on iOS (`ios/Packages/EchoCanceller`).
 *
 * Android's own echo canceller can't do this here: outside call mode (MODE_IN_COMMUNICATION) the
 * platform's canceller gets no playback reference, so on a Galaxy S23 it was attached, enabled
 * and cancelled nothing. Call mode would change the volume, routing and quality of every app's
 * audio, so the app cancels its own echo instead and stays in MODE_NORMAL with media playback.
 *
 * Times are microseconds on CLOCK_MONOTONIC ([System.nanoTime], [AudioTimestamp.nanoTime]).
 * Every method is a no-op when the native library isn't there.
 */
object PhoneEchoCanceller {
    private const val TAG = "PhoneEchoCanceller"

    /** The rate [processCapture] takes: 16 kHz mono, the phone mic's own. */
    const val SAMPLE_RATE = 16000

    /** How far the output trails the input while enabled: 18 ms (MENTRA_AEC_OUTPUT_DELAY_FRAMES). */
    const val OUTPUT_DELAY_FRAMES = 288

    private val handle: Long by lazy {
        try {
            System.loadLibrary("mentra_echo_canceller_jni")
            EchoCancellerNative.create()
        } catch (e: Throwable) {
            Log.e(TAG, "echo canceller unavailable; the phone mic records without it", e)
            0L
        }
    }

    private val nextStreamId = AtomicInteger(1)

    @Volatile
    var isEnabled = false
        private set

    /** An id that tells this player's audio apart from every other's. */
    fun newStreamId(): Int = nextStreamId.getAndIncrement()

    /** On while the phone's own mic records; either way the canceller starts over. */
    fun setEnabled(enabled: Boolean) {
        val h = handle
        if (h == 0L) return
        isEnabled = enabled
        EchoCancellerNative.setEnabled(h, enabled)
        Log.d(TAG, if (enabled) "enabled for the phone mic" else "disabled")
    }

    /**
     * 16-bit LE PCM that a player hands to the phone speaker, whose first frame is heard at
     * [playoutTimeUs]. A stream's calls are contiguous. Ignored while disabled.
     */
    fun render(
            streamId: Int,
            pcm: ByteArray,
            offset: Int,
            length: Int,
            sampleRate: Int,
            channels: Int,
            playoutTimeUs: Long,
    ) {
        if (!isEnabled) return
        EchoCancellerNative.render(handle, streamId, pcm, offset, length, sampleRate, channels, playoutTimeUs)
    }

    /** The stream stopped playing. (Disabling forgets every stream already.) */
    fun renderEnd(streamId: Int) {
        if (!isEnabled) return
        EchoCancellerNative.renderEnd(handle, streamId)
    }

    /**
     * Cancel echo in [pcm]'s first [frames] samples, in place: 16 kHz mono captured from
     * [captureTimeUs] on. Call from the recording thread only.
     */
    fun processCapture(pcm: ShortArray, frames: Int, captureTimeUs: Long) {
        if (!isEnabled) return
        EchoCancellerNative.processCapture(handle, pcm, frames, captureTimeUs)
    }

    data class Stats(
            val cancelling: Boolean,
            /** The delay AEC3 found between the reference and its echo, lead included. */
            val aecDelayMs: Int,
            val referenceLeadMs: Int,
            val erleDb: Double,
            val blocksCancelled: Long,
            val blocksPassedThrough: Long,
            /** AEC3 removes the echo of what plays now (see [removesEcho]). */
            val removingEcho: Boolean,
    ) {
        override fun toString(): String =
                "cancelling=$cancelling removing=$removingEcho aecDelayMs=$aecDelayMs (lead $referenceLeadMs) " +
                        "erleDb=${"%.1f".format(erleDb)} blocks cancelled=$blocksCancelled " +
                        "passed=$blocksPassedThrough"
    }

    fun stats(): Stats? {
        val h = handle
        if (h == 0L) return null
        val out = LongArray(7)
        EchoCancellerNative.getStats(h, out)
        return Stats(out[0] != 0L, out[1].toInt(), out[2].toInt(), out[3] / 100.0, out[4], out[5], out[6] != 0L)
    }

    /**
     * Whether the phone mic's audio is free of the echo of what plays now: AEC3 has cancelled
     * this playback long enough, with enough ERLE, to say so (`removing_echo` in the native
     * stats). Speech whose echo is removed needn't be held back from the wake-word detector
     * ([OwnSpeechPlayback]), so the user can interrupt it by voice.
     */
    fun removesEcho(): Boolean = isEnabled && stats()?.removingEcho == true

    /** Whether [track] plays from the phone's own speaker, the only output the phone mic hears. */
    fun playsFromBuiltInSpeaker(track: AudioTrack): Boolean =
            try {
                track.routedDevice?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
            } catch (_: Exception) {
                false
            }

    /**
     * When frame [framePosition] of [track] is heard, from the track's latest timestamp. Falls back
     * to the frames still ahead of the playback head when the track has no timestamp yet (it gets
     * one shortly after it starts); the canceller's delay estimator covers the output latency that
     * leaves out.
     */
    fun playoutTimeUs(track: AudioTrack, framePosition: Long, sampleRate: Int, timestamp: AudioTimestamp): Long {
        val nowNs = System.nanoTime()
        val hasTimestamp =
                try {
                    track.getTimestamp(timestamp)
                } catch (_: Exception) {
                    false
                }
        if (hasTimestamp) {
            return EchoCancellerTiming.heardAtUs(timestamp.framePosition, timestamp.nanoTime, framePosition, sampleRate, nowNs)
        }
        val head = track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
        return EchoCancellerTiming.heardAtUs(head, nowNs, framePosition, sampleRate, nowNs)
    }

    /**
     * When frame [framePosition] of [record] was captured, from the recorder's monotonic
     * timestamp. Without one, the frames read so far are taken to end now.
     */
    fun captureTimeUs(
            record: AudioRecord,
            framePosition: Long,
            framesRead: Long,
            timestamp: AudioTimestamp,
    ): Long {
        val nowNs = System.nanoTime()
        val status =
                try {
                    record.getTimestamp(timestamp, AudioTimestamp.TIMEBASE_MONOTONIC)
                } catch (_: Exception) {
                    AudioRecord.ERROR
                }
        if (status == AudioRecord.SUCCESS) {
            return EchoCancellerTiming.frameTimeUs(timestamp.framePosition, timestamp.nanoTime, framePosition, SAMPLE_RATE)
        }
        return EchoCancellerTiming.frameTimeUs(framesRead, nowNs, framePosition, SAMPLE_RATE)
    }
}

/** The timing arithmetic, apart from the platform so it is unit-tested. */
internal object EchoCancellerTiming {
    /** Longest slice of a chunk handed to the canceller at once, so its timeline never runs far ahead. */
    const val MAX_RENDER_SLICE_MS = 100

    /** The time of frame [frame], given that frame [anchorFrame] was at [anchorNs]. */
    fun frameTimeUs(anchorFrame: Long, anchorNs: Long, frame: Long, sampleRate: Int): Long =
            anchorNs / 1000 + (frame - anchorFrame) * 1_000_000L / sampleRate

    /**
     * When frame [frame], about to be written, is heard: from the anchor, but never before
     * [nowNs]. After the track ran dry its timestamp stops, and extrapolating from it would put the
     * next frames in the past.
     */
    fun heardAtUs(anchorFrame: Long, anchorNs: Long, frame: Long, sampleRate: Int, nowNs: Long): Long =
            maxOf(frameTimeUs(anchorFrame, anchorNs, frame, sampleRate), nowNs / 1000)

    /** Bytes in one render slice of whole frames. */
    fun renderSliceBytes(sampleRate: Int, bytesPerFrame: Int): Int =
            maxOf(1, sampleRate * MAX_RENDER_SLICE_MS / 1000) * bytesPerFrame
}

/** The native canceller (android/src/main/cpp/echo_canceller_jni.cc). */
internal object EchoCancellerNative {
    @JvmStatic external fun create(): Long

    @JvmStatic external fun setEnabled(handle: Long, enabled: Boolean)

    @JvmStatic
    external fun render(
            handle: Long,
            streamId: Int,
            pcm: ByteArray,
            offset: Int,
            length: Int,
            sampleRate: Int,
            channels: Int,
            playoutTimeUs: Long,
    )

    @JvmStatic external fun renderEnd(handle: Long, streamId: Int)

    @JvmStatic external fun processCapture(handle: Long, pcm: ShortArray, frames: Int, captureTimeUs: Long)

    @JvmStatic external fun getStats(handle: Long, out: LongArray)
}
