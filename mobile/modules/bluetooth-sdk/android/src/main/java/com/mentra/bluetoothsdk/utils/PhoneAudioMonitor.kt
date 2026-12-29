package com.mentra.bluetoothsdk.utils

import android.content.Context
import android.media.AudioManager
import com.mentra.bluetoothsdk.Bridge

/**
 * Whether the Mentra App itself is playing audio, for the glasses mic watchdog.
 *
 * React Native's AudioPlaybackService signals its own playback through [setOwnAppAudioPlaying].
 * Android's isMusicActive confirms it once the codec transition's hold-off is over.
 */
class PhoneAudioMonitor private constructor(private val context: Context) {

    companion object {
        private const val TAG = "PhoneAudioMonitor"
        private const val AUDIO_START_HOLDOFF_MS = 1000L

        @Volatile
        private var instance: PhoneAudioMonitor? = null

        internal fun shouldKeepOwnAppAudioSignal(
            signalledPlaying: Boolean,
            systemAudioPlaying: Boolean,
            nowMs: Long,
            holdoffUntilMs: Long,
        ): Boolean =
            signalledPlaying && (systemAudioPlaying || nowMs < holdoffUntilMs)

        @JvmStatic
        fun getInstance(context: Context): PhoneAudioMonitor {
            return instance ?: synchronized(this) {
                instance ?: PhoneAudioMonitor(context.applicationContext).also {
                    instance = it
                }
            }
        }
    }

    private val audioManager: AudioManager =
        context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    // Set explicitly by AudioPlaybackService; limited to Mentra's own playback.
    @Volatile
    private var ownAppAudioPlaying = false

    // When the app signals it's about to play, Android can briefly report no playback while the
    // codec switches; the signal holds for this long regardless.
    private var audioStartHoldoffUntil = 0L

    /**
     * Return the explicit React Native playback hint, reconciling it with
     * Android's actual media state.
     *
     * Expo can miss a completion callback while its Activity is backgrounded,
     * leaving the explicit hint stuck at PLAYING. The hint only protects the
     * short A2DP codec transition; after that hold-off, Android's
     * isMusicActive is authoritative. Clearing a stale hint lets the glasses
     * mic watchdog recover instead of suppressing recovery forever.
     */
    @Synchronized
    fun isOwnAppAudioPlaying(): Boolean {
        if (
            shouldKeepOwnAppAudioSignal(
                ownAppAudioPlaying,
                audioManager.isMusicActive,
                System.currentTimeMillis(),
                audioStartHoldoffUntil,
            )
        ) {
            return true
        }

        if (ownAppAudioPlaying) {
            ownAppAudioPlaying = false
            Bridge.log("$TAG: Cleared stale own-app audio flag (system audio is inactive)")
        }
        return false
    }

    /** Our own app started or stopped playing audio, from React Native's AudioPlaybackService. */
    @Synchronized
    fun setOwnAppAudioPlaying(playing: Boolean) {
        ownAppAudioPlaying = playing
        audioStartHoldoffUntil = if (playing) System.currentTimeMillis() + AUDIO_START_HOLDOFF_MS else 0L
        Bridge.log("$TAG: Own app audio -> ${if (playing) "PLAYING" else "STOPPED"}")
    }
}
