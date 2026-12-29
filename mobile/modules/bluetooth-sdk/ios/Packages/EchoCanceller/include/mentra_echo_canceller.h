// Cancels the echo of the app's own speech on the phone's own microphone.
//
// One implementation for Android (JNI) and iOS (Swift): WebRTC's AEC3, fed with
// what the app plays from the phone speaker as its reference. The OS's own echo
// canceller can't do this outside phone-call mode: on a Galaxy S23 in
// MODE_NORMAL the platform canceller gets no reference for media playback.
//
// Times are microseconds on one monotonic clock shared by playback and capture
// (Android: System.nanoTime / AudioTimestamp; iOS: host time).
//
// Thread safety: mentra_aec_render* may be called from any thread, concurrently
// with mentra_aec_process_capture, which must be called from one thread at a time.

#ifndef MENTRA_ECHO_CANCELLER_H_
#define MENTRA_ECHO_CANCELLER_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** The rate of the audio mentra_aec_process_capture takes and gives: 16 kHz mono. */
#define MENTRA_AEC_SAMPLE_RATE 16000
/**
 * How far the output trails the input while enabled, in frames: 18 ms. The
 * canceller works on 10 ms blocks, and AEC3 adds 8 ms of its own (its 4 ms
 * blocks and their overlap); audio passed through unchanged is delayed as
 * much, so the stream never jumps when cancelling starts or stops.
 */
#define MENTRA_AEC_OUTPUT_DELAY_FRAMES 288

typedef struct MentraAec MentraAec;

typedef struct MentraAecStats {
  /** 1 while the output is echo-cancelled: the app's own speech plays, or just did. */
  int32_t cancelling;
  /** The delay AEC3 found between the reference it was given and the echo, in ms. */
  int32_t aec_delay_ms;
  /** The reference's lead over its estimated playout time, in ms (see the .cc). */
  int32_t reference_lead_ms;
  /**
   * 1 once AEC3 removes the echo of what plays now: it has cancelled this
   * playback for kRemovingAfterBlocks, and over the last half second its output
   * was at least kRemovingReductionDb below the capture (`erle_db`, see the
   * .cc). It stays 1 until the playback and its tail end. Speech
   * whose echo is removed doesn't reach the wake-word detector, so it needn't
   * be held back there, and the user can interrupt it.
   */
  int32_t removing_echo;
  /**
   * How far the output is below the capture over this playback's last half
   * second, in dB: what the canceller takes out of what the mic sends. Measured,
   * not AEC3's ERLE estimate, which carries over from the last playback.
   */
  double erle_db;
  /** 10 ms capture blocks processed by AEC3, and passed through unchanged. */
  int64_t blocks_cancelled;
  int64_t blocks_passed_through;
  /**
   * Times the delay AEC3 found changed. AEC3 starts learning the echo path over
   * at each change, so on a phone whose playout and capture times are steady it
   * changes once, when AEC3 first finds the delay.
   */
  int64_t delay_changes;
  /**
   * Times a player's playout time jumped (by more than 20 ms) from where its
   * audio so far ended, moving its reference against the echo.
   */
  int64_t reference_resyncs;
} MentraAecStats;

MentraAec* mentra_aec_create(void);
void mentra_aec_destroy(MentraAec* aec);

/**
 * Start (enabled != 0) or stop cancelling: on while the phone's own mic records.
 * Either way, the reference and the capture stream start over; AEC3 keeps what
 * it learned of the echo path, so the next recording cancels from its start.
 */
void mentra_aec_set_enabled(MentraAec* aec, int32_t enabled);

/**
 * PCM the app hands to the phone speaker: interleaved 16-bit, any rate and
 * channel count, with the time its first frame is heard. stream_id tells
 * players apart; a stream's chunks are contiguous. Ignored while disabled.
 */
void mentra_aec_render(MentraAec* aec, int32_t stream_id, const int16_t* pcm, int32_t frames,
                       int32_t sample_rate, int32_t channels, int64_t playout_time_us);

/** The stream ended: forget its resampler and any partial block. */
void mentra_aec_render_end(MentraAec* aec, int32_t stream_id);

/**
 * Cancel echo in place: 16 kHz mono 16-bit, any length, with the time its first
 * sample was captured. While enabled the output is
 * MENTRA_AEC_OUTPUT_DELAY_FRAMES behind the input; while disabled the audio is
 * left as it is.
 *
 * `linear`, if not NULL, gets `frames` samples of the same output before AEC3's
 * suppressor: its linear filter's output, aligned with `pcm`. It keeps more of
 * the echo, but all of a voice talking over it: where the echo is as loud as
 * the voice, the suppressor also takes out the voice's quiet parts, enough to
 * turn "Hey Mentra" into a phrase the wake-word verifier doesn't recognize. It
 * is for a detector listening for the user over the app's own speech; `pcm`
 * stays what anything transcribing hears.
 */
void mentra_aec_process_capture(MentraAec* aec, int16_t* pcm, int16_t* linear, int32_t frames,
                                int64_t capture_time_us);

void mentra_aec_get_stats(MentraAec* aec, MentraAecStats* stats);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // MENTRA_ECHO_CANCELLER_H_
