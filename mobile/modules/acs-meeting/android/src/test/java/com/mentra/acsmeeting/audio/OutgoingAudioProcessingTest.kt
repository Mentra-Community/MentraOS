package com.mentra.acsmeeting.audio

import com.azure.android.communication.calling.NoiseSuppressionMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OutgoingAudioProcessingTest {
  private class RecordingJoin : OutgoingAudioProcessing.JoinFilters {
    val calls = mutableListOf<String>()
    override fun setNoiseSuppression(mode: NoiseSuppressionMode) { calls += "ns=$mode" }
    override fun setAnalogAgc(on: Boolean) { calls += "aagc=$on" }
    override fun setDigitalAgc(on: Boolean) { calls += "dagc=$on" }
  }

  /**
   * A connected call's live filters, starting at ACS's documented defaults (noise suppression high,
   * music mode off, echo cancellation on); [refuse] makes the noise suppression setter throw.
   */
  private class FakeLive(
    var ns: NoiseSuppressionMode = NoiseSuppressionMode.HIGH,
    val music: Boolean = false,
    val aec: Boolean = true,
    val refuse: Boolean = false,
  ) : OutgoingAudioProcessing.LiveFilters {
    val sets = mutableListOf<NoiseSuppressionMode>()
    override fun noiseSuppression() = ns
    override fun setNoiseSuppression(mode: NoiseSuppressionMode) {
      sets += mode
      if (refuse) throw IllegalStateException("ns refused")
      ns = mode
    }
    override fun musicMode() = music
    override fun echoCancellation() = aec
  }

  @Test
  fun glassesAudioTurnsNoiseSuppressionAndAgcOff() {
    assertEquals("ns=off aagc=off dagc=off", OutgoingAudioProcessing.forSource(AudioSourceKind.GLASSES).describe())
  }

  @Test
  fun thePhoneMicrophoneKeepsAcsDefaults() {
    val phone = OutgoingAudioProcessing.forSource(AudioSourceKind.PHONE)
    assertTrue(phone.isDefault)
    val join = RecordingJoin()
    assertFalse(OutgoingAudioProcessing.applyJoin(phone, join))
    assertEquals(emptyList<String>(), join.calls)
    val live = FakeLive()
    val result = OutgoingAudioProcessing.applyLive(phone, live)
    assertEquals(emptyList<NoiseSuppressionMode>(), live.sets)
    assertEquals("ns=high music=off aec=on", result.inForce)
  }

  @Test
  fun theJoinSetsNoiseSuppressionAndAgcOnly() {
    val join = RecordingJoin()
    assertTrue(OutgoingAudioProcessing.applyJoin(OutgoingAudioProcessing.GLASSES, join))
    // Echo cancellation and music mode are left at the SDK's defaults.
    assertEquals(listOf("ns=OFF", "aagc=false", "dagc=false"), join.calls)
  }

  @Test
  fun liveLeavesWhatTheJoinTookAndReadsBack() {
    // The SDK has thrown on a live setter asked for the value already in force.
    val live = FakeLive(ns = NoiseSuppressionMode.OFF)
    val result = OutgoingAudioProcessing.applyLive(OutgoingAudioProcessing.GLASSES, live)
    assertEquals(emptyList<NoiseSuppressionMode>(), live.sets)
    assertEquals(OutgoingAudioProcessing.LiveResult(emptyList(), "ns=off music=off aec=on"), result)
  }

  @Test
  fun liveSetsNoiseSuppressionTheJoinDidNotTake() {
    val live = FakeLive()
    val result = OutgoingAudioProcessing.applyLive(OutgoingAudioProcessing.GLASSES, live)
    assertEquals(listOf(NoiseSuppressionMode.OFF), live.sets)
    assertEquals("ns=off music=off aec=on", result.inForce)
  }

  @Test
  fun aRefusalIsReportedWithWhatIsInForce() {
    val live = FakeLive(refuse = true)
    val result = OutgoingAudioProcessing.applyLive(OutgoingAudioProcessing.GLASSES, live)
    assertEquals(listOf("ns:IllegalStateException(ns refused)"), result.refused)
    assertEquals("ns=high music=off aec=on", result.inForce)
  }

  @Test
  fun aReadBackThatThrowsIsReportedNotRaised() {
    val live = object : OutgoingAudioProcessing.LiveFilters {
      override fun noiseSuppression(): NoiseSuppressionMode? = throw IllegalStateException()
      override fun setNoiseSuppression(mode: NoiseSuppressionMode) = Unit
      override fun musicMode() = false
      override fun echoCancellation() = true
    }
    assertEquals("ns=error:IllegalStateException music=off aec=on", OutgoingAudioProcessing.readBack(live))
  }
}
