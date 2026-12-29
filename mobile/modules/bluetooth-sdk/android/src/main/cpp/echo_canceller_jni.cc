// JNI glue for com.mentra.bluetoothsdk.utils.audio.EchoCancellerNative.
#include <jni.h>

#include <cstdint>
#include <vector>

#include "mentra_echo_canceller.h"

namespace {
MentraAec* Aec(jlong handle) { return reinterpret_cast<MentraAec*>(handle); }
}  // namespace

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_mentra_bluetoothsdk_utils_audio_EchoCancellerNative_create(JNIEnv*, jclass) {
  return reinterpret_cast<jlong>(mentra_aec_create());
}

JNIEXPORT void JNICALL Java_com_mentra_bluetoothsdk_utils_audio_EchoCancellerNative_setEnabled(
    JNIEnv*, jclass, jlong handle, jboolean enabled) {
  mentra_aec_set_enabled(Aec(handle), enabled ? 1 : 0);
}

// pcm: little-endian 16-bit interleaved bytes, as AudioTrack takes them.
JNIEXPORT void JNICALL Java_com_mentra_bluetoothsdk_utils_audio_EchoCancellerNative_render(
    JNIEnv* env, jclass, jlong handle, jint stream_id, jbyteArray pcm, jint offset, jint length,
    jint sample_rate, jint channels, jlong playout_time_us) {
  if (channels <= 0 || length < 2 * channels) return;
  const jint frames = length / (2 * channels);
  std::vector<int16_t> samples(static_cast<size_t>(frames) * channels);
  env->GetByteArrayRegion(pcm, offset, frames * channels * 2,
                          reinterpret_cast<jbyte*>(samples.data()));
  if (env->ExceptionCheck()) return;
  mentra_aec_render(Aec(handle), stream_id, samples.data(), frames, sample_rate, channels,
                    playout_time_us);
}

JNIEXPORT void JNICALL Java_com_mentra_bluetoothsdk_utils_audio_EchoCancellerNative_renderEnd(
    JNIEnv*, jclass, jlong handle, jint stream_id) {
  mentra_aec_render_end(Aec(handle), stream_id);
}

JNIEXPORT void JNICALL
Java_com_mentra_bluetoothsdk_utils_audio_EchoCancellerNative_processCapture(
    JNIEnv* env, jclass, jlong handle, jshortArray pcm, jshortArray linear, jint frames,
    jlong capture_time_us) {
  if (frames <= 0 || frames > env->GetArrayLength(pcm)) return;
  if (linear && frames > env->GetArrayLength(linear)) return;
  std::vector<int16_t> samples(static_cast<size_t>(frames));
  std::vector<int16_t> linear_samples(linear ? static_cast<size_t>(frames) : 0);
  env->GetShortArrayRegion(pcm, 0, frames, reinterpret_cast<jshort*>(samples.data()));
  if (env->ExceptionCheck()) return;
  mentra_aec_process_capture(Aec(handle), samples.data(), linear ? linear_samples.data() : nullptr,
                             frames, capture_time_us);
  env->SetShortArrayRegion(pcm, 0, frames, reinterpret_cast<const jshort*>(samples.data()));
  if (linear) {
    env->SetShortArrayRegion(linear, 0, frames, reinterpret_cast<const jshort*>(linear_samples.data()));
  }
}

// out: [cancelling, aec delay ms, reference lead ms, echo reduction in hundredths of a dB,
//       blocks cancelled, blocks passed through, removing echo, delay changes,
//       reference resyncs]
JNIEXPORT void JNICALL Java_com_mentra_bluetoothsdk_utils_audio_EchoCancellerNative_getStats(
    JNIEnv* env, jclass, jlong handle, jlongArray out) {
  MentraAecStats stats;
  mentra_aec_get_stats(Aec(handle), &stats);
  const jlong values[9] = {stats.cancelling,
                           stats.aec_delay_ms,
                           stats.reference_lead_ms,
                           static_cast<jlong>(stats.erle_db * 100.0),
                           stats.blocks_cancelled,
                           stats.blocks_passed_through,
                           stats.removing_echo,
                           stats.delay_changes,
                           stats.reference_resyncs};
  if (env->GetArrayLength(out) < 9) return;
  env->SetLongArrayRegion(out, 0, 9, values);
}

}  // extern "C"
