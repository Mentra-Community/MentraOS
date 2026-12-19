package com.mentra.acsmeeting.audio

import com.azure.android.communication.calling.LiveOutgoingAudioFilters
import com.azure.android.communication.calling.NoiseSuppressionMode
import com.azure.android.communication.calling.OutgoingAudioFilters

/**
 * What ACS's send-side voice processing does to the audio we hand it, per source.
 *
 * `RawOutgoingAudioStream` is not a bypass. In the 2.16.1-beta.7 SDK it is a virtual capture device
 * in front of the same voice chain a microphone feeds (`RtcPalExtendedVirtualAudioCaptureDeviceImpl`,
 * "Enabling virtual analogue AGC" in libRtmMediaManagerDyn.so): echo cancellation, noise
 * suppression, analog and digital AGC, then Opus with silence suppression. `OutgoingAudioFilters`
 * at join and `CommonCall.getLiveOutgoingAudioFilters` once connected are the knobs the SDK
 * exposes for that chain.
 *
 * Glasses audio has already been captured, gain-staged and gated on the glasses. On 2026-12-17
 * (run A2) Teams received no audio packets at all for 1–3.5 s at speech and tone onsets (14 runs,
 * 13.2 s in 5 minutes) while the phone was handing ACS real audio: noise suppression took quiet
 * onsets and steady tones for noise. So for glasses audio:
 *
 * - noise suppression off;
 * - analog and digital AGC off: the glasses set the gain.
 *
 * Echo cancellation keeps the SDK's default (on): Live 2 plays the meeting on its own speaker, and
 * the glasses' speaker gate doesn't catch quiet far-end speech or its own edges. Music mode keeps
 * its default (off): it was only ever measured together with other changes, it raises the bitrate
 * for audio that is 16 kHz mono, and a tenant can refuse it.
 *
 * The phone microphone keeps ACS's defaults.
 */
object OutgoingAudioProcessing {
  data class Settings(
    val noiseSuppression: NoiseSuppressionMode?,
    val analogAgc: Boolean?,
    val digitalAgc: Boolean?,
  ) {
    /** Null fields keep ACS's default. */
    val isDefault: Boolean
      get() = noiseSuppression == null && analogAgc == null && digitalAgc == null

    fun describe(): String = "ns=${noiseSuppression?.toString()?.lowercase() ?: "default"} " +
      "aagc=${onOff(analogAgc)} dagc=${onOff(digitalAgc)}"
  }

  /** Captured on the glasses (Bluetooth LC3 or the WHIP track): already a processed voice signal. */
  val GLASSES = Settings(noiseSuppression = NoiseSuppressionMode.OFF, analogAgc = false, digitalAgc = false)

  /** The phone's own microphone: ACS's voice processing is what it needs. */
  val PHONE = Settings(null, null, null)

  fun forSource(source: AudioSourceKind): Settings =
    if (source == AudioSourceKind.PHONE) PHONE else GLASSES

  /** The join-time knobs of ACS's `OutgoingAudioFilters` that [Settings] uses. */
  interface JoinFilters {
    fun setNoiseSuppression(mode: NoiseSuppressionMode)
    fun setAnalogAgc(on: Boolean)
    fun setDigitalAgc(on: Boolean)
  }

  /**
   * A connected call's `LiveOutgoingAudioFilters`: noise suppression to set, and what is in force
   * to read back. Any of them may throw.
   */
  interface LiveFilters {
    fun noiseSuppression(): NoiseSuppressionMode?
    fun setNoiseSuppression(mode: NoiseSuppressionMode)
    fun musicMode(): Boolean
    fun echoCancellation(): Boolean
  }

  /**
   * Writes the join-time filters, and returns whether there were any to write (false leaves ACS's
   * defaults, and the caller sets no filters at all).
   */
  fun applyJoin(settings: Settings, filters: JoinFilters): Boolean {
    if (settings.isDefault) return false
    settings.noiseSuppression?.let { filters.setNoiseSuppression(it) }
    settings.analogAgc?.let { filters.setAnalogAgc(it) }
    settings.digitalAgc?.let { filters.setDigitalAgc(it) }
    return true
  }

  /** What [applyLive] did: the setters ACS refused (`name:Exception(message)`), and what is in force after. */
  data class LiveResult(val refused: List<String>, val inForce: String)

  /**
   * On the connected call, sets noise suppression again only if what is in force differs (the SDK
   * has been seen to throw, with no message, on a live setter asked for the value already in force),
   * then reads back what is in force. AGC has no live setter.
   */
  fun applyLive(settings: Settings, live: LiveFilters): LiveResult {
    val refused = mutableListOf<String>()
    settings.noiseSuppression?.let { mode ->
      if (runCatching { live.noiseSuppression() }.getOrNull() != mode) {
        runCatching { live.setNoiseSuppression(mode) }
          .onFailure { refused += "ns:${it.javaClass.simpleName}${it.message?.let { m -> "($m)" } ?: ""}" }
      }
    }
    return LiveResult(refused, readBack(live))
  }

  /** The live filters as ACS reports them, e.g. `ns=off music=off aec=on`. */
  fun readBack(live: LiveFilters): String {
    fun <T> read(name: String, get: () -> T, show: (T) -> String) =
      runCatching { "$name=${show(get())}" }.getOrElse { "$name=error:${it.javaClass.simpleName}" }
    return listOf(
      read("ns", live::noiseSuppression) { it?.toString()?.lowercase() ?: "null" },
      read("music", live::musicMode) { if (it) "on" else "off" },
      read("aec", live::echoCancellation) { if (it) "on" else "off" },
    ).joinToString(" ")
  }

  /** [JoinFilters] over the SDK's join-time property bag. */
  class AcsJoinFilters(val filters: OutgoingAudioFilters) : JoinFilters {
    override fun setNoiseSuppression(mode: NoiseSuppressionMode) { filters.setNoiseSuppressionMode(mode) }
    override fun setAnalogAgc(on: Boolean) { filters.setAnalogAutomaticGainControlEnabled(on) }
    override fun setDigitalAgc(on: Boolean) { filters.setDigitalAutomaticGainControlEnabled(on) }
  }

  /** [LiveFilters] over a connected call's `LiveOutgoingAudioFilters`. */
  class AcsLiveFilters(private val live: LiveOutgoingAudioFilters) : LiveFilters {
    override fun noiseSuppression(): NoiseSuppressionMode? = live.noiseSuppressionMode
    override fun setNoiseSuppression(mode: NoiseSuppressionMode) { live.setNoiseSuppressionMode(mode) }
    override fun musicMode(): Boolean = live.isMusicModeEnabled
    override fun echoCancellation(): Boolean = live.isAcousticEchoCancellationEnabled
  }

  private fun onOff(v: Boolean?) = when (v) {
    null -> "default"
    true -> "on"
    false -> "off"
  }
}
