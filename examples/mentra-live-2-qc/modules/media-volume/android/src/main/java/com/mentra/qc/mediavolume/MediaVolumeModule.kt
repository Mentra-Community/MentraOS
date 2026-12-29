package com.mentra.qc.mediavolume

import android.content.Context
import android.media.AudioManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** The phone's media volume, which also sets a Bluetooth headset's through absolute volume. */
class MediaVolumeModule : Module() {
  private val audio: AudioManager
    get() = appContext.reactContext!!.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  override fun definition() = ModuleDefinition {
    Name("MediaVolume")

    // Use a consistent fraction of the route's available media levels. Android's volume limits still apply.
    Function("setFraction") { fraction: Double ->
      val before = audio.getStreamVolume(AudioManager.STREAM_MUSIC)
      val maximum = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
      audio.setStreamVolume(AudioManager.STREAM_MUSIC, (maximum * fraction.coerceIn(0.0, 1.0)).toInt(), 0)
      before
    }

    Function("set") { volume: Int ->
      audio.setStreamVolume(AudioManager.STREAM_MUSIC, volume, 0)
    }
  }
}
