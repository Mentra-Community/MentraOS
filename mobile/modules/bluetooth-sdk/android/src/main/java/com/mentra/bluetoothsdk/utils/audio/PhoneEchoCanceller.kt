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
     *
     * [linear], if given, gets the same audio before AEC3's suppressor, lined up with [pcm]: it
     * keeps more of the echo, but all of a voice talking over it, which the suppressor partly takes
     * out with the echo. It is what the wake-word detector hears, so that "Hey Mentra" said over
     * the app's own speech stays "Hey Mentra"; [pcm] is what everything else hears.
     */
    fun processCapture(pcm: ShortArray, frames: Int, captureTimeUs: Long, linear: ShortArray? = null) {
        if (!isEnabled) {
            linear?.let { pcm.copyInto(it, 0, 0, frames) }
            return
        }
        EchoCancellerNative.processCapture(handle, pcm, linear, frames, captureTimeUs)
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
            /** Times AEC3's delay changed, each one starting its learning of the echo path over. */
            val delayChanges: Long,
            /** Times a player's playout time jumped from where its audio so far ended. */
            val referenceResyncs: Long,
    ) {
        override fun toString(): String =
                "cancelling=$cancelling removing=$removingEcho aecDelayMs=$aecDelayMs (lead $referenceLeadMs) " +
                        "erleDb=${"%.1f".format(erleDb)} blocks cancelled=$blocksCancelled " +
                        "passed=$blocksPassedThrough delayChanges=$delayChanges resyncs=$referenceResyncs " +
                        "outputLatencyMs=${EchoCancellerTiming.outputLatencyUs / 1000}"
    }

    fun stats(): Stats? {
        val h = handle
        if (h == 0L) return null
        val out = LongArray(9)
        EchoCancellerNative.getStats(h, out)
        return Stats(out[0] != 0L, out[1].toInt(), out[2].toInt(), out[3] / 100.0, out[4], out[5], out[6] != 0L, out[7], out[8])
    }

    /**
     * Whether the phone mic's audio is free of the echo of what plays now: AEC3 has cancelled
     * this playback long enough, and taken enough of its echo out, to say so (`removing_echo`
     * in the native stats). Speech whose echo is removed needn't be held back from the wake-word detector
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
     * When frame [framePosition] of [track] is heard. From the track's latest timestamp while the
     * track plays; when it has none yet (it gets one shortly after it starts) or the timestamp
     * stopped (the track ran dry), from the frames still ahead of the playback head plus the
     * speaker's output latency, learned from earlier timestamps ([EchoCancellerTiming]).
     */
    internal fun playoutTimeUs(
            track: AudioTrack,
            framePosition: Long,
            sampleRate: Int,
            timestamp: AudioTimestamp,
            tally: EchoCancellerTiming.PlayoutTally? = null,
    ): Long {
        val nowNs = System.nanoTime()
        val hasTimestamp =
                try {
                    track.getTimestamp(timestamp)
                } catch (_: Exception) {
                    false
                }
        val head = track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
        return EchoCancellerTiming.heardAtUs(
                if (hasTimestamp) timestamp.framePosition else null,
                timestamp.nanoTime,
                head,
                framePosition,
                sampleRate,
                nowNs,
                tally,
        )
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

    /** Longest output latency past the playback head taken from a timestamp. */
    private const val MAX_OUTPUT_LATENCY_US = 500_000L

    /** A timestamp this far behind what the playback head says is a stopped one (the track ran dry). */
    private const val STOPPED_TIMESTAMP_US = 10_000L

    /**
     * How long the phone speaker takes to play a frame once the track's playback head has passed
     * it, learned from track timestamps (0 until the first one). The canceller places the
     * reference by when it is heard; were the frames before a track's first timestamp, or after it
     * ran dry, placed without this latency, the reference would move against its echo by it
     * whenever a track starts or stops and starts again, and AEC3 would start learning the echo
     * path over each time. Only the phone speaker's tracks are timed, so it is the speaker's.
     */
    @Volatile
    var outputLatencyUs = 0L
        private set

    @Volatile private var learnedOutputLatency = false

    internal fun forgetOutputLatency() {
        outputLatencyUs = 0L
        learnedOutputLatency = false
    }

    /**
     * When frame [frame], about to be written, is heard. [headFrame] is the track's playback head
     * at [nowNs]; [timestampFrame] was heard at [timestampNs], or is null without a timestamp.
     * The frames up to [frame] play from the head on, then the speaker's output latency passes:
     * the timestamp says how long that is while the track plays, and stands. A timestamp from
     * before the track ran dry would put the frame in the past; then, and before the first
     * timestamp, the latency learned from earlier timestamps does.
     */
    fun heardAtUs(
            timestampFrame: Long?,
            timestampNs: Long,
            headFrame: Long,
            frame: Long,
            sampleRate: Int,
            nowNs: Long,
            tally: PlayoutTally? = null,
    ): Long {
        val fromHead = frameTimeUs(headFrame, nowNs, frame, sampleRate)
        if (timestampFrame == null) {
            tally?.let { it.beforeTimestamp++ }
            return fromHead + outputLatencyUs
        }
        val fromTimestamp = frameTimeUs(timestampFrame, timestampNs, frame, sampleRate)
        val latency = fromTimestamp - fromHead
        if (latency < -STOPPED_TIMESTAMP_US || latency > MAX_OUTPUT_LATENCY_US) {
            tally?.let { it.afterStop++ }
            return fromHead + outputLatencyUs
        }
        tally?.noteTimestamp(latency)
        if (latency >= 0) {
            // The head moves in mixer periods: average over the timestamps.
            outputLatencyUs = if (learnedOutputLatency) (outputLatencyUs * 7 + latency) / 8 else latency
            learnedOutputLatency = true
        }
        return fromTimestamp
    }

    /** How a stream's reference was placed: its log line says, when the stream ends. */
    internal class PlayoutTally {
        var byTimestamp = 0
        var beforeTimestamp = 0
        var afterStop = 0
        private var minLatencyUs = Long.MAX_VALUE
        private var maxLatencyUs = Long.MIN_VALUE

        fun noteTimestamp(latencyUs: Long) {
            byTimestamp++
            minLatencyUs = minOf(minLatencyUs, latencyUs)
            maxLatencyUs = maxOf(maxLatencyUs, latencyUs)
        }

        val slices: Int
            get() = byTimestamp + beforeTimestamp + afterStop

        override fun toString(): String {
            val range = if (byTimestamp > 0) "${minLatencyUs / 1000} to ${maxLatencyUs / 1000} ms" else "none"
            return "$slices slices placed: $byTimestamp by the track's timestamp (speaker latency past the head " +
                    "$range), $beforeTimestamp before its first timestamp, $afterStop after it stopped; " +
                    "learned speaker latency ${EchoCancellerTiming.outputLatencyUs / 1000} ms"
        }
    }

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

    @JvmStatic
    external fun processCapture(handle: Long, pcm: ShortArray, linear: ShortArray?, frames: Int, captureTimeUs: Long)

    @JvmStatic external fun getStats(handle: Long, out: LongArray)
}
