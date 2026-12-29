// See mentra_echo_canceller.h.
//
// How it fits together:
//  - The reference: each player's PCM is mixed down to mono, resampled to
//    16 kHz and added to a timeline indexed by the time it is heard.
//  - Each 10 ms capture block captured at time T takes the reference heard at
//    T + kReferenceLeadUs. The reference therefore always leads its echo by
//    about kReferenceLeadUs, whatever error the playout and capture time
//    estimates have within that margin, and AEC3's delay estimator finds the
//    remaining delay.
//  - The capture block goes through WebRTC's high-pass filter and AEC3, the
//    way WebRTC's AudioProcessing runs them. The output is AEC3's while the
//    app's own speech plays and for kCancelTailUs after, and the unchanged
//    capture otherwise.
//  - AEC3 is made once and kept: what it learned of the echo path (its filter
//    and the delay it found) stays across playbacks and across recordings, so
//    each answer after the first is cancelled from its first syllable. A new
//    AEC3 needs a few seconds of the app's speech to learn it again.

#include "mentra_echo_canceller.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <optional>
#include <unordered_map>
#include <vector>

#include "api/audio/audio_processing.h"
#include "api/audio/echo_canceller3_config.h"
#include "common_audio/resampler/push_sinc_resampler.h"
#include "modules/audio_processing/aec3/echo_canceller3.h"
#include "modules/audio_processing/audio_buffer.h"
#include "modules/audio_processing/high_pass_filter.h"

namespace {

constexpr int kRate = MENTRA_AEC_SAMPLE_RATE;
constexpr int kBlock = kRate / 100;  // 10 ms
constexpr int64_t kBlockUs = 10000;
// The delay AEC3 adds to what it outputs: its 64-sample blocks and their
// overlap (measured: the tests check the whole output delay).
constexpr int kAec3Delay = MENTRA_AEC_OUTPUT_DELAY_FRAMES - kBlock;
static_assert(kAec3Delay == 128, "AEC3 at 16 kHz adds two 64-sample blocks");
// AEC3's linear output comes one of those blocks before its output.
constexpr int kLinearLead = 64;

// How far the reference leads the capture it is matched with. A capture time
// estimated late or a playout time estimated early by up to this much still
// leaves the echo after its reference, which is all AEC3 needs.
constexpr int64_t kReferenceLeadUs = 40000;
// Cancel for this long after the app's own speech was last heard: its reverb
// and anything played that the playout estimate put early.
constexpr int64_t kCancelTailUs = 800000;
// Keep AEC3 running for this long after the app's own speech, so a reply a
// little later starts with the echo path it already learned.
constexpr int64_t kKeepRunningUs = 30000000;
// The echo counts as removed once a playback has been cancelled for this many
// 10 ms blocks with the output at least this far below the capture over the
// last of them (kReductionBlocks). Measured on this playback's own audio, not
// taken from AEC3's ERLE estimate: AEC3 keeps that from the last playback until
// this one has taught it otherwise, so after a long answer it said 17 dB while
// a short answer played straight after a barge-in, whose echo came later than
// the last one's, was barely cancelled (a Galaxy S23 in the lab: fast voice
// heard its own "Four." and answered it). A cancelled echo comes out 25-45 dB
// down; one AEC3 hasn't found, less than 10.
constexpr int64_t kRemovingAfterBlocks = 50;
constexpr double kRemovingReductionDb = 20.0;
// The reduction is over about the last half second: each block's energy counts
// for less by this much per block.
constexpr int64_t kReductionBlocks = 50;
constexpr double kReductionDecay = 1.0 - 1.0 / kReductionBlocks;
// How loud AEC3 takes the echo to be, against what plays, until its filter has
// learned the echo path. WebRTC's default, 1, takes it to be as loud as what
// plays, and mutes a user talking over Mentra AI's start sound, which plays
// right after "Hey Mentra" before AEC3 has heard anything (the voice lost 30 dB,
// and the on-device speech model heard "capital of France" as "capable of
// friends"). 0.1 is what WebRTC's field trials
// WebRTC-Aec3UseLow{Early,Late}ReflectionsDefaultGain use.
constexpr float kDefaultEchoPathGain = 0.1f;
// A 16 kHz reference block quieter than this (about -50 dBFS mean) is silence.
constexpr int32_t kAudibleMeanAbs = 100;
// A stream whose next chunk is further than this from where the last one ended
// starts a new run in the timeline.
constexpr int64_t kResyncUs = 20000;

// About 4 s of 16 kHz reference, indexed by playout sample number.
constexpr int64_t kTimelineSize = 1 << 16;
// Reference heard further ahead of the latest capture than this is dropped:
// the timeline would wrap onto audio not yet captured. Players hand over at
// most their buffer (half a second) ahead.
constexpr int64_t kMaxReferenceAheadUs = 3000000;

int64_t SampleIndex(int64_t time_us) {
  // floor(time_us * 16000 / 1e6), for negative times too.
  const int64_t n = time_us * (kRate / 1000);
  return n >= 0 ? n / 1000 : -((-n + 999) / 1000);
}

// Holds memory (about 800 KB) only while the canceller is enabled.
class Timeline {
 public:
  // Empty the timeline; `keep` holds its memory for use, or frees it.
  void Reset(bool keep) {
    if (keep) {
      value_.assign(kTimelineSize, 0);
      stamp_.assign(kTimelineSize, INT64_MIN);
    } else {
      std::vector<int32_t>().swap(value_);
      std::vector<int64_t>().swap(stamp_);
    }
  }

  void Add(int64_t first, const float* samples, int count) {
    if (value_.empty()) return;
    for (int i = 0; i < count; ++i) {
      const int64_t idx = first + i;
      const size_t slot = static_cast<size_t>(idx & (kTimelineSize - 1));
      const int32_t s = static_cast<int32_t>(std::lrintf(samples[i]));
      if (stamp_[slot] != idx) {
        stamp_[slot] = idx;
        value_[slot] = s;
      } else {
        value_[slot] += s;
      }
    }
  }

  void Read(int64_t first, int16_t* out, int count) const {
    if (value_.empty()) {
      std::memset(out, 0, sizeof(int16_t) * count);
      return;
    }
    for (int i = 0; i < count; ++i) {
      const int64_t idx = first + i;
      const size_t slot = static_cast<size_t>(idx & (kTimelineSize - 1));
      const int32_t v = stamp_[slot] == idx ? value_[slot] : 0;
      out[i] = static_cast<int16_t>(std::clamp(v, -32768, 32767));
    }
  }

 private:
  std::vector<int32_t> value_;
  std::vector<int64_t> stamp_;
};

struct RenderStream {
  int rate = 0;
  int channels = 0;
  uint64_t generation = 0;
  std::unique_ptr<webrtc::PushSincResampler> resampler;
  std::vector<float> pending;  // mono, at `rate`
  int64_t pending_start_us = 0;
};

}  // namespace

struct MentraAec {
  // --- Shared between render and capture, under `lock`.
  std::mutex lock;
  bool enabled = false;
  uint64_t generation = 0;
  Timeline timeline;
  std::unordered_map<int32_t, RenderStream> streams;
  int64_t last_audible_end_us = INT64_MIN;  // playout time
  int64_t latest_capture_us = INT64_MIN;    // the last capture chunk's time
  // Times a stream's playout time jumped from where its audio so far ended.
  int64_t reference_resyncs = 0;

  // --- Capture thread only.
  uint64_t capture_generation = 0;
  std::unique_ptr<webrtc::EchoCanceller3> aec3;
  std::unique_ptr<webrtc::HighPassFilter> hpf;
  std::unique_ptr<webrtc::AudioBuffer> render_buffer;
  std::unique_ptr<webrtc::AudioBuffer> capture_buffer;
  std::unique_ptr<webrtc::AudioBuffer> linear_buffer;
  std::vector<int16_t> in_fifo;
  std::vector<int16_t> out_fifo;
  // The same output before AEC3's suppressor: see mentra_aec_process_capture.
  std::vector<int16_t> linear_fifo;
  // The last kLinearLead samples of it, held back to line up with the output.
  std::vector<int16_t> linear_delay;
  // The last kAec3Delay input samples, so audio passed through unchanged is
  // delayed as much as AEC3's output.
  std::vector<int16_t> pass_delay;
  int64_t in_fifo_head_us = 0;  // capture time of in_fifo[0]
  bool capture_started = false;
  // 10 ms blocks cancelled since this playback started (cancelling went on).
  int64_t playback_blocks = 0;
  // This playback's capture and output energy over its last kReductionBlocks.
  double playback_capture_energy = 0;
  double playback_output_energy = 0;

  // --- Stats, written on the capture thread.
  std::atomic<int32_t> cancelling{0};
  std::atomic<int32_t> removing_echo{0};
  std::atomic<int32_t> aec_delay_ms{0};
  // How far the output is below the capture in this playback (see
  // kRemovingReductionDb), in dB.
  std::atomic<double> erle_db{0};
  std::atomic<int64_t> blocks_cancelled{0};
  std::atomic<int64_t> blocks_passed_through{0};
  // Times AEC3's reported delay changed: each change makes it start learning
  // the echo path over.
  std::atomic<int64_t> delay_changes{0};
};

namespace {

const webrtc::StreamConfig& MonoConfig() {
  static const webrtc::StreamConfig config(kRate, 1);
  return config;
}

// A new AEC3, which has learned nothing yet. Made once per canceller.
void CreateAec3(MentraAec* aec) {
  webrtc::EchoCanceller3Config config;
  config.ep_strength.default_gain = kDefaultEchoPathGain;
  // The user talking over the app: AEC3 lets the voice through once it finds
  // the near end dominant. Its defaults want the voice four times (6 dB) the
  // residual echo for 12 blocks (48 ms) in a row, which a voice across the room
  // never is over a phone speaker at full volume: "Hey Mentra" said over a story
  // reached the speech model as ", I did two plus two". As loud as the residual
  // echo for 16 ms is enough; not while AEC3 hasn't learned the echo path, when
  // the residual echo estimate is too uncertain to tell the two apart.
  config.suppressor.dominant_nearend_detection.enr_threshold = 1.f;
  config.suppressor.dominant_nearend_detection.trigger_threshold = 4;
  config.suppressor.dominant_nearend_detection.use_during_initial_phase = false;
  config.filter.export_linear_aec_output = true;
  aec->aec3 = std::make_unique<webrtc::EchoCanceller3>(config, std::nullopt, kRate, 1, 1);
  aec->hpf = std::make_unique<webrtc::HighPassFilter>(kRate, 1);
  aec->render_buffer = std::make_unique<webrtc::AudioBuffer>(kRate, 1, kRate, 1, kRate, 1);
  aec->capture_buffer = std::make_unique<webrtc::AudioBuffer>(kRate, 1, kRate, 1, kRate, 1);
  aec->linear_buffer = std::make_unique<webrtc::AudioBuffer>(kRate, 1, kRate, 1, kRate, 1);
}

// A new recording: its audio starts over, and AEC3 goes on with what it learned.
void ResetCapture(MentraAec* aec, uint64_t generation) {
  aec->capture_generation = generation;
  if (!aec->aec3) CreateAec3(aec);
  aec->in_fifo.clear();
  // One block of the constant output delay; AEC3 (or pass_delay) adds the rest.
  aec->out_fifo.assign(kBlock, 0);
  aec->linear_fifo.assign(kBlock, 0);
  aec->linear_delay.assign(kLinearLead, 0);
  aec->pass_delay.assign(kAec3Delay, 0);
  aec->capture_started = false;
  aec->playback_blocks = 0;
  aec->cancelling = 0;
  aec->removing_echo = 0;
}

// Resample one block of a stream's pending input to 16 kHz and add it to the
// timeline. Called under aec->lock.
void FlushBlock(MentraAec* aec, RenderStream& stream) {
  const int in_frames = stream.rate / 100;
  float out[kBlock];
  if (stream.resampler) {
    stream.resampler->Resample(stream.pending.data(), in_frames, out, kBlock);
  } else {
    std::memcpy(out, stream.pending.data(), sizeof(out));
  }
  stream.pending.erase(stream.pending.begin(), stream.pending.begin() + in_frames);

  if (aec->latest_capture_us != INT64_MIN &&
      stream.pending_start_us > aec->latest_capture_us + kMaxReferenceAheadUs) {
    stream.pending_start_us += kBlockUs;
    return;
  }
  aec->timeline.Add(SampleIndex(stream.pending_start_us), out, kBlock);

  int64_t sum = 0;
  for (float s : out) sum += static_cast<int64_t>(std::fabs(s));
  if (sum / kBlock >= kAudibleMeanAbs) {
    aec->last_audible_end_us =
        std::max(aec->last_audible_end_us, stream.pending_start_us + kBlockUs);
  }
  stream.pending_start_us += kBlockUs;
}

double Energy(const int16_t* block) {
  double sum = 0;
  for (int i = 0; i < kBlock; ++i) sum += static_cast<double>(block[i]) * block[i];
  return sum;
}

void ProcessBlock(MentraAec* aec, const int16_t* in, int16_t* out, int16_t* linear,
                  int64_t time_us) {
  int16_t reference[kBlock];
  int64_t last_audible_end;
  {
    std::lock_guard<std::mutex> guard(aec->lock);
    aec->timeline.Read(SampleIndex(time_us + kReferenceLeadUs), reference, kBlock);
    last_audible_end = aec->last_audible_end_us;
  }

  const bool heard = last_audible_end != INT64_MIN;
  const bool cancel = heard && time_us < last_audible_end + kCancelTailUs;
  const bool run = heard && time_us < last_audible_end + kKeepRunningUs;

  // The input delayed as AEC3 delays it.
  int16_t delayed[kBlock];
  std::memcpy(delayed, aec->pass_delay.data(), sizeof(int16_t) * kAec3Delay);
  std::memcpy(delayed + kAec3Delay, in, sizeof(int16_t) * (kBlock - kAec3Delay));
  std::memcpy(aec->pass_delay.data(), in + (kBlock - kAec3Delay), sizeof(int16_t) * kAec3Delay);

  // A new playback: how the last one was cancelled (another track, maybe
  // another output latency) says nothing about this one yet.
  if (!cancel) {
    aec->playback_blocks = 0;
    aec->removing_echo = 0;
  } else if (aec->playback_blocks == 0) {
    aec->erle_db = 0;
    aec->playback_capture_energy = 0;
    aec->playback_output_energy = 0;
  }

  // The input as the next block's linear output will continue it.
  auto hold_input = [&] {
    std::memcpy(aec->linear_delay.data(), in + (kBlock - kAec3Delay), sizeof(int16_t) * kLinearLead);
  };
  if (!run) {
    std::memcpy(out, delayed, sizeof(int16_t) * kBlock);
    std::memcpy(linear, delayed, sizeof(int16_t) * kBlock);
    hold_input();
    aec->cancelling = 0;
    aec->blocks_passed_through++;
    return;
  }

  webrtc::AudioBuffer& render = *aec->render_buffer;
  // At 16 kHz there is one band: no band split, so the full band is AEC3's
  // split-band data.
  render.CopyFrom(reference, MonoConfig());
  aec->aec3->AnalyzeRender(&render);

  webrtc::AudioBuffer& capture = *aec->capture_buffer;
  capture.CopyFrom(in, MonoConfig());
  aec->aec3->AnalyzeCapture(&capture);
  aec->hpf->Process(&capture, /*use_split_band_data=*/true);
  aec->aec3->ProcessCapture(&capture, aec->linear_buffer.get(), /*level_change=*/false);

  if (cancel) {
    capture.CopyTo(MonoConfig(), out);
    int16_t early[kBlock];
    aec->linear_buffer->CopyTo(MonoConfig(), early);
    std::memcpy(linear, aec->linear_delay.data(), sizeof(int16_t) * kLinearLead);
    std::memcpy(linear + kLinearLead, early, sizeof(int16_t) * (kBlock - kLinearLead));
    std::memcpy(aec->linear_delay.data(), early + (kBlock - kLinearLead), sizeof(int16_t) * kLinearLead);
    aec->blocks_cancelled++;
  } else {
    std::memcpy(out, delayed, sizeof(int16_t) * kBlock);
    std::memcpy(linear, delayed, sizeof(int16_t) * kBlock);
    hold_input();
    aec->blocks_passed_through++;
  }
  aec->cancelling = cancel ? 1 : 0;

  if (cancel) {
    aec->playback_blocks++;
    aec->playback_capture_energy = aec->playback_capture_energy * kReductionDecay + Energy(in);
    aec->playback_output_energy = aec->playback_output_energy * kReductionDecay + Energy(out);
    aec->erle_db = 10.0 * std::log10((aec->playback_capture_energy + 1.0) / (aec->playback_output_energy + 1.0));
  }
  // Every half second: where AEC3 found the echo.
  if ((aec->blocks_cancelled + aec->blocks_passed_through) % 50 == 0) {
    const webrtc::EchoControl::Metrics metrics = aec->aec3->GetMetrics();
    if (aec->aec_delay_ms != 0 && metrics.delay_ms != aec->aec_delay_ms) aec->delay_changes++;
    aec->aec_delay_ms = metrics.delay_ms;
  }
  // Latched for the playback: AEC3's filter doesn't unlearn the echo path when
  // the user talks over it, though the output then holds their voice.
  if (cancel && aec->playback_blocks >= kRemovingAfterBlocks && aec->erle_db >= kRemovingReductionDb) {
    aec->removing_echo = 1;
  }
}

}  // namespace

extern "C" {

MentraAec* mentra_aec_create(void) { return new MentraAec(); }

void mentra_aec_destroy(MentraAec* aec) { delete aec; }

void mentra_aec_set_enabled(MentraAec* aec, int32_t enabled) {
  if (!aec) return;
  std::lock_guard<std::mutex> guard(aec->lock);
  aec->enabled = enabled != 0;
  aec->generation++;
  aec->timeline.Reset(aec->enabled);
  aec->streams.clear();
  aec->last_audible_end_us = INT64_MIN;
  aec->latest_capture_us = INT64_MIN;
}

void mentra_aec_render(MentraAec* aec, int32_t stream_id, const int16_t* pcm, int32_t frames,
                       int32_t sample_rate, int32_t channels, int64_t playout_time_us) {
  if (!aec || !pcm || frames <= 0 || channels <= 0 || sample_rate < 8000 ||
      sample_rate % 100 != 0) {
    return;
  }
  std::lock_guard<std::mutex> guard(aec->lock);
  if (!aec->enabled) return;

  RenderStream& stream = aec->streams[stream_id];
  const bool fresh = stream.generation != aec->generation || stream.rate != sample_rate ||
                     stream.channels != channels;
  const int64_t expected_us =
      stream.pending_start_us +
      static_cast<int64_t>(stream.pending.size()) * 1000000 / std::max(1, stream.rate);
  if (fresh || std::llabs(playout_time_us - expected_us) > kResyncUs) {
    if (!fresh) aec->reference_resyncs++;
    stream.generation = aec->generation;
    stream.rate = sample_rate;
    stream.channels = channels;
    stream.resampler = sample_rate == kRate
                           ? nullptr
                           : std::make_unique<webrtc::PushSincResampler>(sample_rate / 100, kBlock);
    stream.pending.clear();
    stream.pending_start_us = playout_time_us;
  }

  stream.pending.reserve(stream.pending.size() + frames);
  for (int32_t f = 0; f < frames; ++f) {
    float sum = 0;
    for (int32_t c = 0; c < channels; ++c) sum += pcm[f * channels + c];
    stream.pending.push_back(sum / channels);
  }
  const size_t block_in = static_cast<size_t>(sample_rate / 100);
  while (stream.pending.size() >= block_in) FlushBlock(aec, stream);
}

void mentra_aec_render_end(MentraAec* aec, int32_t stream_id) {
  if (!aec) return;
  std::lock_guard<std::mutex> guard(aec->lock);
  aec->streams.erase(stream_id);
}

void mentra_aec_process_capture(MentraAec* aec, int16_t* pcm, int16_t* linear, int32_t frames,
                                int64_t capture_time_us) {
  if (!aec || !pcm || frames <= 0) return;
  uint64_t generation;
  {
    std::lock_guard<std::mutex> guard(aec->lock);
    if (!aec->enabled) {
      if (linear) std::memcpy(linear, pcm, sizeof(int16_t) * frames);
      return;
    }
    generation = aec->generation;
    aec->latest_capture_us = capture_time_us;
  }
  if (!aec->aec3 || aec->capture_generation != generation) ResetCapture(aec, generation);

  // Follow the capture clock: a chunk that doesn't continue the last one moves
  // the queued samples' time with it.
  const int64_t queued = static_cast<int64_t>(aec->in_fifo.size());
  const int64_t chunk_head_us = capture_time_us - queued * 1000000 / kRate;
  if (!aec->capture_started || std::llabs(chunk_head_us - aec->in_fifo_head_us) > kResyncUs) {
    aec->in_fifo_head_us = chunk_head_us;
    aec->capture_started = true;
  }

  aec->in_fifo.insert(aec->in_fifo.end(), pcm, pcm + frames);
  size_t offset = 0;
  int16_t block_out[kBlock];
  int16_t block_linear[kBlock];
  while (aec->in_fifo.size() - offset >= static_cast<size_t>(kBlock)) {
    ProcessBlock(aec, aec->in_fifo.data() + offset, block_out, block_linear, aec->in_fifo_head_us);
    aec->out_fifo.insert(aec->out_fifo.end(), block_out, block_out + kBlock);
    aec->linear_fifo.insert(aec->linear_fifo.end(), block_linear, block_linear + kBlock);
    offset += kBlock;
    aec->in_fifo_head_us += kBlockUs;
  }
  aec->in_fifo.erase(aec->in_fifo.begin(), aec->in_fifo.begin() + offset);

  // out_fifo holds one block more than the input still queued, so it always
  // has `frames` samples.
  std::memcpy(pcm, aec->out_fifo.data(), sizeof(int16_t) * frames);
  aec->out_fifo.erase(aec->out_fifo.begin(), aec->out_fifo.begin() + frames);
  if (linear) std::memcpy(linear, aec->linear_fifo.data(), sizeof(int16_t) * frames);
  aec->linear_fifo.erase(aec->linear_fifo.begin(), aec->linear_fifo.begin() + frames);
}

void mentra_aec_get_stats(MentraAec* aec, MentraAecStats* stats) {
  if (!stats) return;
  std::memset(stats, 0, sizeof(*stats));
  if (!aec) return;
  stats->cancelling = aec->cancelling;
  stats->removing_echo = aec->removing_echo;
  stats->aec_delay_ms = aec->aec_delay_ms;
  stats->reference_lead_ms = static_cast<int32_t>(kReferenceLeadUs / 1000);
  stats->erle_db = aec->erle_db;
  stats->blocks_cancelled = aec->blocks_cancelled;
  stats->blocks_passed_through = aec->blocks_passed_through;
  stats->delay_changes = aec->delay_changes;
  {
    std::lock_guard<std::mutex> guard(aec->lock);
    stats->reference_resyncs = aec->reference_resyncs;
  }
}

}  // extern "C"
