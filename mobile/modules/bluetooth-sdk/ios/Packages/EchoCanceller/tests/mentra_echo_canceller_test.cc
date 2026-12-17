// Host test of the phone mic's echo canceller: the app's speech, played into a
// synthetic room, must leave the capture; the user's voice must stay.
//
//   cmake -S ios/Packages/EchoCanceller -B /tmp/aec -DMENTRA_AEC_TESTS=ON
//   cmake --build /tmp/aec && ctest --test-dir /tmp/aec --output-on-failure
//
// The Swift tests (ios/Tests/PhoneEchoCancellerTests.swift) check the same
// on the code iOS builds.

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <functional>
#include <random>
#include <string>
#include <vector>

#include "mentra_echo_canceller.h"

namespace {

constexpr int kRate = 16000;
constexpr size_t kDelay = MENTRA_AEC_OUTPUT_DELAY_FRAMES;
std::string g_fixtures;
int g_failures = 0;

#define CHECK(cond, ...)                                    \
  do {                                                      \
    if (!(cond)) {                                          \
      std::printf("  FAILED %s:%d: %s\n    ", __FILE__, __LINE__, #cond); \
      std::printf(__VA_ARGS__);                             \
      std::printf("\n");                                    \
      ++g_failures;                                         \
    }                                                       \
  } while (0)

std::vector<float> LoadSpeech(const char* name) {
  std::ifstream f(g_fixtures + "/" + name, std::ios::binary);
  std::vector<char> bytes((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
  if (bytes.empty()) {
    std::fprintf(stderr, "missing fixture %s/%s\n", g_fixtures.c_str(), name);
    std::exit(2);
  }
  std::vector<int16_t> s(bytes.size() / 2);  // 16-bit little-endian
  std::memcpy(s.data(), bytes.data(), s.size() * 2);
  return std::vector<float>(s.begin(), s.end());
}

// A small room: the direct path at half level, then 60 ms of decaying
// reflections, 25 dB down.
std::vector<float> RoomImpulseResponse(int direct_delay_samples) {
  std::mt19937 rng(7);
  std::normal_distribution<float> noise(0.f, 1.f);
  const int tail = kRate * 60 / 1000;
  std::vector<float> h(direct_delay_samples + tail, 0.f);
  h[direct_delay_samples] = 0.5f;
  for (int i = 1; i < tail; ++i) {
    h[direct_delay_samples + i] += 0.056f * noise(rng) * std::exp(-5.f * i / tail) / std::sqrt(tail / 10.f);
  }
  return h;
}

std::vector<float> Convolve(const std::vector<float>& x, const std::vector<float>& h, size_t length) {
  std::vector<float> y(length, 0.f);
  for (size_t n = 0; n < std::min(x.size(), length); ++n) {
    if (x[n] == 0.f) continue;
    for (size_t k = 0; k < h.size() && n + k < length; ++k) y[n + k] += x[n] * h[k];
  }
  return y;
}

double Energy(const std::vector<float>& x, size_t from, size_t to) {
  double e = 1e-9;
  for (size_t i = from; i < std::min(to, x.size()); ++i) e += double(x[i]) * x[i];
  return e;
}

double Db(double ratio) { return 10.0 * std::log10(ratio); }

std::vector<int16_t> ToPcm(const std::vector<float>& x) {
  std::vector<int16_t> out(x.size());
  for (size_t i = 0; i < x.size(); ++i) out[i] = int16_t(std::lround(std::fmax(-32768.f, std::fmin(32767.f, x[i]))));
  return out;
}

struct Scenario {
  // How much later than reported the app's speech is really heard.
  int playout_error_ms = 0;
  int render_rate = kRate;
  int render_channels = 1;
  // Where the user's voice starts in the capture, or -1 for none.
  int near_start_ms = -1;
  bool render = true;
  // When >= 0: the player hands over all its speech in one call at this time,
  // instead of a track buffer's worth at a time.
  int render_all_at_ms = -1;
  // When > 0: the app plays a sound this long, a rising tone as Mentra AI's
  // start sound, instead of speech.
  int tone_ms = 0;
  // A phone's own speaker at full volume: the echo about 13 dB louder than the
  // user's voice, and distorted (soft clipping), so a linear filter can't take
  // it all (AEC3 reports about 9 dB of ERLE, as on a Galaxy S23).
  bool loud_phone_speaker = false;
};

// A rising tone (500 to 1500 Hz) at about -12 dBFS, `ms` long, with 20 ms fades.
std::vector<float> StartSound(int ms) {
  const size_t n = size_t(ms) * kRate / 1000, fade = kRate / 50;
  std::vector<float> out(n);
  double phase = 0;
  for (size_t i = 0; i < n; ++i) {
    const double f = 500.0 + 1000.0 * double(i) / n;
    phase += 2 * M_PI * f / kRate;
    const double env = std::min({1.0, double(i) / fade, double(n - i) / fade});
    out[i] = float(8000.0 * env * std::sin(phase));
  }
  return out;
}

struct Result {
  std::vector<float> echo;      // the app's speech as the mic hears it
  std::vector<float> near;      // the user's voice as the mic hears it
  std::vector<float> capture;   // what the mic records
  std::vector<float> out;       // after the canceller, realigned to the capture
  std::vector<float> linear;    // its linear output, before the suppressor, realigned
  MentraAecStats stats{};
  std::vector<MentraAecStats> stats_every_20ms;  // after each capture chunk

  // Whether the canceller said it removed the echo after the chunk at `ms`.
  bool RemovingAt(int ms) const { return stats_every_20ms[size_t(ms / 20)].removing_echo != 0; }
};

// Plays `far` from "the speaker" starting at 500 ms and records the mic for
// `seconds`, in 20 ms render and capture chunks, on one clock.
Result Run(const Scenario& s, double seconds) {
  const std::vector<float> far = s.tone_ms > 0 ? StartSound(s.tone_ms) : LoadSpeech("far_speech_16k.raw");
  const std::vector<float> near_voice = LoadSpeech("near_speech_16k.raw");
  const size_t n = size_t(seconds * kRate);
  const int64_t start_us = 1'000'000'000;  // an arbitrary monotonic time
  const size_t far_start = kRate / 2;

  // The app's speech as heard, at 16 kHz, from where it is really heard.
  std::vector<float> heard(n, 0.f);
  const int err = s.playout_error_ms * kRate / 1000;
  for (size_t i = 0; i < far.size(); ++i) {
    const long long at = (long long)(far_start + i) + err;
    if (s.render && at >= 0 && size_t(at) < n) heard[at] = far[i];
  }
  Result r;
  if (s.loud_phone_speaker) {
    for (float& v : heard) v = 4.f * 12000.f * std::tanh(v / 12000.f * 1.5f);
  }
  r.echo = Convolve(heard, RoomImpulseResponse(kRate * 2 / 1000), n);
  r.near.assign(n, 0.f);
  if (s.near_start_ms >= 0) {
    const size_t at = size_t(s.near_start_ms) * kRate / 1000;
    for (size_t i = 0; i < near_voice.size() && at + i < n; ++i) r.near[at + i] = near_voice[i];
  }
  std::mt19937 rng(3);
  std::normal_distribution<float> floor(0.f, 30.f);  // about -60 dBFS of mic noise
  r.capture.resize(n);
  for (size_t i = 0; i < n; ++i) r.capture[i] = r.echo[i] + r.near[i] + floor(rng);

  MentraAec* aec = mentra_aec_create();
  mentra_aec_set_enabled(aec, 1);

  // The player hands its PCM over ahead of time, as a real track buffers it.
  const int render_chunk = s.render_rate / 50;  // 20 ms
  std::vector<int16_t> render_pcm;
  size_t render_pos = 0;  // in far samples (16 kHz)
  // Render frames per 16 kHz frame: 1.5 for 24 kHz.
  const double ratio = double(s.render_rate) / kRate;
  auto render_until = [&](int64_t now_us) {
    if (!s.render) return;
    if (s.render_all_at_ms >= 0) {
      if (render_pos == 0 && now_us >= start_us + int64_t(s.render_all_at_ms) * 1000) {
        const std::vector<int16_t> all = ToPcm(far);
        mentra_aec_render(aec, 42, all.data(), int32_t(all.size()), kRate, 1,
                          start_us + int64_t(far_start) * 1'000'000 / kRate);
        render_pos = far.size();
      }
      return;
    }
    while (render_pos < far.size()) {
      const int64_t playout_us = start_us + int64_t(far_start + render_pos) * 1'000'000 / kRate;
      if (playout_us > now_us + 120'000) break;  // 120 ms of track buffer
      const size_t frames16 = std::min<size_t>(kRate / 50, far.size() - render_pos);
      const size_t frames = size_t(std::lround(frames16 * ratio));
      render_pcm.assign(frames * s.render_channels, 0);
      for (size_t f = 0; f < frames; ++f) {
        // Linear interpolation up to the render rate; the canceller resamples back.
        const double t = double(render_pos) + double(f) / ratio;
        const size_t i0 = size_t(t);
        const double frac = t - i0;
        const float a = far[i0], b = i0 + 1 < far.size() ? far[i0 + 1] : 0.f;
        const int16_t v = int16_t(std::lround(a + (b - a) * frac));
        for (int c = 0; c < s.render_channels; ++c) render_pcm[f * s.render_channels + c] = v;
      }
      mentra_aec_render(aec, 42, render_pcm.data(), int32_t(frames), s.render_rate,
                        s.render_channels, playout_us);
      render_pos += frames16;
    }
    (void)render_chunk;
  };

  std::vector<int16_t> pcm = ToPcm(r.capture);
  std::vector<int16_t> linear(pcm.size());
  const size_t chunk = kRate / 50;
  for (size_t at = 0; at < n; at += chunk) {
    const int64_t t_us = start_us + int64_t(at) * 1'000'000 / kRate;
    render_until(t_us);
    const size_t len = std::min(chunk, n - at);
    mentra_aec_process_capture(aec, pcm.data() + at, linear.data() + at, int32_t(len), t_us);
    r.stats_every_20ms.emplace_back();
    mentra_aec_get_stats(aec, &r.stats_every_20ms.back());
  }
  mentra_aec_get_stats(aec, &r.stats);
  mentra_aec_destroy(aec);

  // Realign the output with the capture.
  r.out.assign(n, 0.f);
  r.linear.assign(n, 0.f);
  for (size_t i = 0; i + kDelay < n; ++i) {
    r.out[i] = pcm[i + kDelay];
    r.linear[i] = linear[i + kDelay];
  }
  return r;
}

// Fits out = a * voice + b * echo (least squares) over [from_s, to_s): how
// much of the user's voice the output keeps (a^2, in dB), and how much echo
// is left (b^2, in dB).
struct Fit {
  double voice_kept_db, echo_left_db, voice_over_echo_before_db, voice_over_echo_after_db;
};
Fit FitOutput(const Result& r, double from_s, double to_s, const std::vector<float>* output = nullptr) {
  const std::vector<float>& out = output ? *output : r.out;
  const size_t from = size_t(from_s * kRate), to = size_t(to_s * kRate);
  double vv = 0, ee = 0, ve = 0, ov = 0, oe = 0;
  for (size_t i = from; i < to; ++i) {
    vv += double(r.near[i]) * r.near[i];
    ee += double(r.echo[i]) * r.echo[i];
    ve += double(r.near[i]) * r.echo[i];
    ov += double(out[i]) * r.near[i];
    oe += double(out[i]) * r.echo[i];
  }
  const double det = vv * ee - ve * ve;
  const double a = (ov * ee - oe * ve) / det;
  const double b = (oe * vv - ov * ve) / det;
  return {Db(a * a), Db(b * b + 1e-12), Db(vv / ee), Db((a * a * vv) / (b * b * ee + 1e-9))};
}

// Echo left after cancelling, over the app's speech after AEC3 converged
// (2.5 s in), as dB below the echo the mic recorded.
double EchoReductionDb(const Result& r) {
  const size_t from = size_t(2.5 * kRate), to = size_t(7.5 * kRate);
  return Db(Energy(r.echo, from, to) / Energy(r.out, from, to));
}

// A session of answers from a phone speaker at full volume, each its own
// stream, the way Mentra AI plays them: `restart_mic` stops and starts the
// recording (and so the canceller) a second before each answer after the first.
struct Answer {
  double at_s, length_s, from_s;  // when it plays, how long, and where in the fixture it starts
  // How much later than its reference this answer is really heard: an output
  // that started cold, after the speaker had gone quiet, takes longer.
  int heard_late_ms = 0;
};
struct SessionResult {
  // Per answer: echo reduction in its first half second and over the rest, and
  // how long it took to say it removes the echo (-1: never).
  std::vector<double> first_half_second_db, rest_db;
  std::vector<int> removing_after_ms;
  MentraAecStats stats{};
};
SessionResult RunSession(const std::vector<Answer>& answers, bool restart_mic) {
  const std::vector<float> far = LoadSpeech("far_speech_16k.raw");
  const double seconds = answers.back().at_s + answers.back().length_s + 2.0;
  const size_t n = size_t(seconds * kRate);
  std::vector<float> heard(n, 0.f);
  for (const Answer& a : answers) {
    const size_t at = size_t((a.at_s + a.heard_late_ms / 1000.0) * kRate), from = size_t(a.from_s * kRate),
                 len = size_t(a.length_s * kRate);
    for (size_t i = 0; i < len && from + i < far.size() && at + i < n; ++i) heard[at + i] = far[from + i];
  }
  for (float& v : heard) v = 4.f * 12000.f * std::tanh(v / 12000.f * 1.5f);
  const std::vector<float> echo = Convolve(heard, RoomImpulseResponse(kRate * 2 / 1000), n);
  std::mt19937 rng(3);
  std::normal_distribution<float> floor(0.f, 30.f);
  std::vector<float> capture(n);
  for (size_t i = 0; i < n; ++i) capture[i] = echo[i] + floor(rng);
  std::vector<int16_t> pcm = ToPcm(capture);

  MentraAec* aec = mentra_aec_create();
  mentra_aec_set_enabled(aec, 1);
  const int64_t start_us = 1'000'000'000;
  const size_t chunk = kRate / 50;
  std::vector<size_t> rendered(answers.size(), 0);
  std::vector<MentraAecStats> stats;
  for (size_t at = 0; at < n; at += chunk) {
    const int64_t now_us = start_us + int64_t(at) * 1'000'000 / kRate;
    for (size_t k = 0; k < answers.size(); ++k) {
      const Answer& a = answers[k];
      const int64_t answer_us = start_us + int64_t(a.at_s * 1e6);
      if (restart_mic && k > 0 && now_us >= answer_us - 1'000'000 && now_us < answer_us - 1'000'000 + 20'000) {
        mentra_aec_set_enabled(aec, 0);
        mentra_aec_set_enabled(aec, 1);
      }
      const size_t len = size_t(a.length_s * kRate), from = size_t(a.from_s * kRate);
      while (rendered[k] < len) {
        const int64_t playout_us = answer_us + int64_t(rendered[k]) * 1'000'000 / kRate;
        if (playout_us > now_us + 120'000) break;  // 120 ms of track buffer
        const size_t frames = std::min(chunk, len - rendered[k]);
        std::vector<int16_t> block(frames);
        for (size_t f = 0; f < frames; ++f) block[f] = int16_t(far[from + rendered[k] + f]);
        mentra_aec_render(aec, int32_t(100 + k), block.data(), int32_t(frames), kRate, 1, playout_us);
        rendered[k] += frames;
        if (rendered[k] == len) mentra_aec_render_end(aec, int32_t(100 + k));
      }
    }
    mentra_aec_process_capture(aec, pcm.data() + at, nullptr, int32_t(std::min(chunk, n - at)), now_us);
    stats.emplace_back();
    mentra_aec_get_stats(aec, &stats.back());
  }
  SessionResult r;
  mentra_aec_get_stats(aec, &r.stats);
  mentra_aec_destroy(aec);

  std::vector<float> out(n, 0.f);
  for (size_t i = 0; i + kDelay < n; ++i) out[i] = pcm[i + kDelay];
  for (const Answer& a : answers) {
    const double heard_s = a.at_s + a.heard_late_ms / 1000.0;
    const size_t at = size_t(heard_s * kRate), half = kRate / 2, end = size_t((heard_s + a.length_s) * kRate);
    r.first_half_second_db.push_back(Db(Energy(echo, at, at + half) / Energy(out, at, at + half)));
    r.rest_db.push_back(Db(Energy(echo, at + half, end) / Energy(out, at + half, end)));
    int removing = -1;
    for (size_t c = size_t(a.at_s * 50); c < size_t((a.at_s + a.length_s) * 50) && c < stats.size(); ++c) {
      if (stats[c].removing_echo) {
        removing = int(c - size_t(a.at_s * 50)) * 20;
        break;
      }
    }
    r.removing_after_ms.push_back(removing);
  }
  return r;
}

// Mentra AI's answers to three questions, 20 s apart: 2.5 s, then two of 1.5 s.
const std::vector<Answer> kAnswers = {{1.0, 2.5, 0.5}, {23.5, 1.5, 3.0}, {45.0, 1.5, 4.5}};

void PrintSession(const SessionResult& r) {
  for (size_t k = 0; k < r.first_half_second_db.size(); ++k) {
    std::printf("  answer %zu: echo reduced %.1f dB in its first 0.5 s, %.1f dB after; removing after %d ms\n", k + 1,
                r.first_half_second_db[k], r.rest_db[k], r.removing_after_ms[k]);
  }
  std::printf("  AEC3 delay %d ms, changed %lld times; reference resyncs %lld\n", r.stats.aec_delay_ms,
              (long long)r.stats.delay_changes, (long long)r.stats.reference_resyncs);
}

void Test(const char* name, const std::function<void()>& body) {
  std::printf("%s\n", name);
  const int before = g_failures;
  body();
  std::printf("  %s\n", g_failures == before ? "ok" : "FAILED");
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    std::fprintf(stderr, "usage: %s <fixtures dir>\n", argv[0]);
    return 2;
  }
  g_fixtures = argv[1];

  Test("cancelsTheAppsOwnSpeech", [] {
    Result r = Run({}, 8.5);
    const double db = EchoReductionDb(r);
    std::printf("  echo reduced by %.1f dB, AEC3 delay %d ms (reference lead %d ms)\n", db,
                r.stats.aec_delay_ms, r.stats.reference_lead_ms);
    // Before AEC3 has learned the echo path it reduces less: the first second.
    const size_t from = size_t(0.5 * kRate), to = size_t(1.5 * kRate);
    std::printf("  in the first second of the app's speech: %.1f dB\n",
                Db(Energy(r.echo, from, to) / Energy(r.out, from, to)));
    CHECK(db >= 25.0, "echo reduced by %.1f dB, want at least 25", db);
  });

  Test("cancelsWhenPlayoutIsLaterThanReported", [] {
    // Bluetooth-like output latency the playout estimate missed: 150 ms.
    Result r = Run({.playout_error_ms = 150}, 8.5);
    const double db = EchoReductionDb(r);
    std::printf("  echo reduced by %.1f dB, AEC3 delay %d ms\n", db, r.stats.aec_delay_ms);
    CHECK(db >= 25.0, "echo reduced by %.1f dB, want at least 25", db);
    CHECK(std::abs(r.stats.aec_delay_ms - (r.stats.reference_lead_ms + 150 + 2)) <= 12,
          "AEC3 found %d ms, want about lead + 152", r.stats.aec_delay_ms);
  });

  Test("cancelsWhenPlayoutIsEarlierThanReported", [] {
    // Within the reference lead: heard 25 ms before the estimate.
    Result r = Run({.playout_error_ms = -25}, 8.5);
    const double db = EchoReductionDb(r);
    std::printf("  echo reduced by %.1f dB, AEC3 delay %d ms\n", db, r.stats.aec_delay_ms);
    CHECK(db >= 25.0, "echo reduced by %.1f dB, want at least 25", db);
  });

  Test("cancelsA48kHzStereoPlayer", [] {
    Result r = Run({.render_rate = 48000, .render_channels = 2}, 8.5);
    const double db = EchoReductionDb(r);
    std::printf("  echo reduced by %.1f dB\n", db);
    CHECK(db >= 25.0, "echo reduced by %.1f dB, want at least 25", db);
  });

  Test("cancelsA24kHzPlayer", [] {
    Result r = Run({.render_rate = 24000}, 8.5);
    const double db = EchoReductionDb(r);
    std::printf("  echo reduced by %.1f dB\n", db);
    CHECK(db >= 25.0, "echo reduced by %.1f dB, want at least 25", db);
  });

  Test("keepsTheUsersVoiceOverTheAppsSpeech", [] {
    // The user talks over the app from 4 s: a barge-in.
    Result r = Run({.near_start_ms = 4000}, 8.5);
    const Fit f = FitOutput(r, 4.2, 7.5);
    std::printf("  voice kept at %.1f dB; voice over echo %.1f dB before, %.1f dB after\n",
                f.voice_kept_db, f.voice_over_echo_before_db, f.voice_over_echo_after_db);
    CHECK(f.voice_kept_db > -6.0, "voice level changed by %.1f dB, want within 6 dB", f.voice_kept_db);
    CHECK(f.voice_over_echo_after_db - f.voice_over_echo_before_db >= 15.0,
          "voice over echo improved by %.1f dB, want at least 15",
          f.voice_over_echo_after_db - f.voice_over_echo_before_db);
  });

  Test("keepsTheStartOfTheUsersVoiceOverALoudPhoneSpeaker", [] {
    // "Hey Mentra" said over a story from a phone speaker at full volume. With
    // AEC3's default near-end detection the first 0.7 s of the voice lost 20 dB.
    Result r = Run({.near_start_ms = 4000, .loud_phone_speaker = true}, 8.5);
    const Fit onset = FitOutput(r, 4.0, 4.7), rest = FitOutput(r, 4.7, 7.5);
    const double alone = Db(Energy(r.echo, size_t(2.5 * kRate), size_t(3.9 * kRate)) /
                            Energy(r.out, size_t(2.5 * kRate), size_t(3.9 * kRate)));
    std::printf("  voice kept at %.1f dB in its first 0.7 s and %.1f dB after; echo alone reduced %.1f dB (ERLE %.1f)\n",
                onset.voice_kept_db, rest.voice_kept_db, alone, r.stats.erle_db);
    CHECK(onset.voice_kept_db > -12.0, "the voice's start lost %.1f dB, want less than 12", -onset.voice_kept_db);
    CHECK(onset.voice_over_echo_after_db >= 15.0, "voice over echo %.1f dB at its start, want at least 15",
          onset.voice_over_echo_after_db);
    CHECK(alone >= 30.0, "echo alone reduced by %.1f dB, want at least 30", alone);
  });

  Test("keepsAllOfTheUsersVoiceBeforeTheSuppressor", [] {
    // The same: "Hey Mentra" over a story at full volume. The suppressor takes
    // the voice's quiet parts out with the echo (on a Galaxy S23 the wake-word
    // verifier scored the result 0.6 where it needs 0.99); the linear output,
    // for the wake-word detector, keeps them, lined up with the output, and
    // still takes out some of the echo.
    Result r = Run({.near_start_ms = 4000, .loud_phone_speaker = true}, 8.5);
    const size_t from = size_t(4.0 * kRate), to = size_t(7.5 * kRate);
    // How much of the voice an output keeps: its projection on the voice.
    auto kept = [&](const std::vector<float>& out) {
      double vv = 0, ov = 0;
      for (size_t i = from; i < to; ++i) {
        vv += double(r.near[i]) * r.near[i];
        ov += double(out[i]) * r.near[i];
      }
      return ov / vv;
    };
    const double linear = kept(r.linear), suppressed = kept(r.out);
    const double alone = Db(Energy(r.echo, size_t(2.5 * kRate), size_t(3.9 * kRate)) /
                            Energy(r.linear, size_t(2.5 * kRate), size_t(3.9 * kRate)));
    std::printf("  voice kept at %.1f dB before the suppressor and %.1f dB after; echo alone reduced %.1f dB before it\n",
                Db(linear * linear), Db(suppressed * suppressed), alone);
    CHECK(linear >= 0.8, "the linear output kept %.2f of the voice, want at least 0.8", linear);
    CHECK(linear > suppressed + 0.2, "the linear output kept %.2f of the voice, the output %.2f", linear, suppressed);
    CHECK(alone >= 6.0, "the linear output reduced the echo alone by %.1f dB, want at least 6", alone);
  });

  Test("keepsTheUsersVoiceOverTheFirstSound", [] {
    // A fresh canceller: the user says "Hey Mentra, what is ..." from 0.2 s,
    // and the app's start sound plays over it from 0.5 s, for 0.7 s.
    Result r = Run({.near_start_ms = 200, .tone_ms = 700}, 3.0);
    const size_t from = size_t(0.5 * kRate), to = size_t(1.2 * kRate);
    // How much of the voice the output keeps, where the voice is: the output's
    // projection on it.
    double vv = 0, ov = 0;
    for (size_t i = from; i < to; ++i) {
      vv += double(r.near[i]) * r.near[i];
      ov += double(r.out[i]) * r.near[i];
    }
    const double kept_db = Db((ov / vv) * (ov / vv));
    std::printf("  voice kept at %.1f dB over the start sound\n", kept_db);
    CHECK(kept_db > -6.0, "voice level changed by %.1f dB, want within 6 dB", kept_db);
  });

  Test("leavesTheMicAloneUntilTheAppSpeaks", [] {
    // The user talks and the app never does: the output is the capture, 18 ms later.
    Result r = Run({.near_start_ms = 200, .render = false}, 5.0);
    double diff = 0;
    for (size_t i = 0; i + kDelay < r.capture.size(); ++i) {
      diff = std::fmax(diff, std::fabs(r.out[i] - std::lround(r.capture[i])));
    }
    CHECK(diff == 0.0, "output differs from the capture by up to %.0f", diff);
    CHECK(r.linear == r.out, "the linear output differs from the output with nothing to cancel");
    CHECK(r.stats.blocks_cancelled == 0, "%lld blocks cancelled", (long long)r.stats.blocks_cancelled);
    CHECK(!r.RemovingAt(4000), "removing with nothing played");
  });

  Test("saysWhenItRemovesTheEcho", [] {
    // The app speaks from 0.5 s to 8.4 s, and the user over it from 4 s.
    Result r = Run({.near_start_ms = 4000}, 10.0);
    CHECK(!r.RemovingAt(400), "removing before the app spoke");
    CHECK(!r.RemovingAt(800), "removing 0.3 s into the app's speech, before AEC3 could tell");
    CHECK(r.RemovingAt(3000), "not removing 2.5 s into the app's speech (ERLE %.1f dB)",
          r.stats_every_20ms[150].erle_db);
    CHECK(r.RemovingAt(6000), "stopped removing while the user talked over the app");
    CHECK(!r.RemovingAt(9800), "still removing a second after the app's speech and tail");
  });

  Test("neverSaysItRemovesEchoItCantHear", [] {
    // The reference is 300 ms late, past what the lead covers: the echo comes
    // before its reference, which AEC3 can't cancel.
    Result r = Run({.playout_error_ms = -300}, 8.5);
    int removing = 0;
    for (const MentraAecStats& s : r.stats_every_20ms) removing += s.removing_echo;
    std::printf("  removing in %d of %zu chunks, ERLE %.1f dB\n", removing, r.stats_every_20ms.size(),
                r.stats.erle_db);
    CHECK(removing == 0, "said it removed echo in %d chunks", removing);
  });

  Test("cancelsALaterAnswerFromItsStart", [] {
    // What AEC3 learned of the echo path during the first answer cancels the
    // next ones from their first syllable: "Hey Mentra" can interrupt them, and
    // fast voice's server doesn't hear their start as the user.
    const SessionResult r = RunSession(kAnswers, /*restart_mic=*/false);
    PrintSession(r);
    for (size_t k = 1; k < kAnswers.size(); ++k) {
      CHECK(r.first_half_second_db[k] >= 20.0, "answer %zu: echo reduced by %.1f dB in its first 0.5 s, want at least 20",
            k + 1, r.first_half_second_db[k]);
      CHECK(r.removing_after_ms[k] >= 0 && r.removing_after_ms[k] <= 1000,
            "answer %zu: removing after %d ms, want within a second", k + 1, r.removing_after_ms[k]);
    }
    CHECK(r.stats.delay_changes <= 1, "AEC3's delay changed %lld times", (long long)r.stats.delay_changes);
    CHECK(r.stats.reference_resyncs == 0, "%lld reference resyncs", (long long)r.stats.reference_resyncs);
  });

  Test("keepsTheEchoPathAcrossRecordings", [] {
    // The phone mic stops and starts between answers: AEC3 goes on with the
    // echo path it learned rather than learning it again (a new AEC3 reduced
    // the echo by 3 dB in each answer's first half second).
    const SessionResult r = RunSession(kAnswers, /*restart_mic=*/true);
    PrintSession(r);
    for (size_t k = 1; k < kAnswers.size(); ++k) {
      CHECK(r.first_half_second_db[k] >= 20.0, "answer %zu: echo reduced by %.1f dB in its first 0.5 s, want at least 20",
            k + 1, r.first_half_second_db[k]);
    }
  });

  Test("neverSaysItRemovesALaterAnswersEchoBeforeItDoes", [] {
    // A long answer AEC3 learned, interrupted, then a short one 2.5 s later
    // whose echo comes 120 ms after its reference, as when the speaker's output
    // stopped meanwhile and started cold. AEC3 says it removes 17 dB until this
    // answer teaches it otherwise, and barely cancels it: on a Galaxy S23 fast
    // voice heard its own "Four." as the user, and answered it.
    const SessionResult r = RunSession({{1.0, 6.5, 0.5}, {10.0, 1.0, 3.0, 120}}, /*restart_mic=*/false);
    PrintSession(r);
    CHECK(r.removing_after_ms[0] >= 0, "never said it removed the first answer's echo");
    CHECK(r.rest_db[1] < 10.0, "the second answer's echo reduced by %.1f dB: the test needs one it can't cancel",
          r.rest_db[1]);
    CHECK(r.removing_after_ms[1] < 0, "said it removed the second answer's echo after %d ms, reduced by %.1f dB",
          r.removing_after_ms[1], r.rest_db[1]);
  });

  Test("disabledLeavesAudioUntouched", [] {
    MentraAec* aec = mentra_aec_create();
    std::vector<int16_t> pcm(320), original;
    for (size_t i = 0; i < pcm.size(); ++i) pcm[i] = int16_t(i * 37);
    original = pcm;
    std::vector<int16_t> loud(480, 20000);
    mentra_aec_render(aec, 1, loud.data(), 480, 48000, 1, 0);
    std::vector<int16_t> linear(pcm.size());
    mentra_aec_process_capture(aec, pcm.data(), linear.data(), int32_t(pcm.size()), 0);
    CHECK(pcm == original, "the disabled canceller changed the audio");
    CHECK(linear == original, "the disabled canceller's linear output isn't the audio");
    mentra_aec_destroy(aec);
  });

  Test("dropsReferenceTooFarAheadOfTheMic", [] {
    // 7.9 s handed over at once would wrap the 4 s timeline onto audio not yet
    // captured; what is within 3 s of the mic still cancels.
    Result r = Run({.render_all_at_ms = 400}, 8.5);
    const size_t from = size_t(1.5 * kRate), to = size_t(3.3 * kRate);
    const double db = Db(Energy(r.echo, from, to) / Energy(r.out, from, to));
    std::printf("  echo reduced by %.1f dB within 3 s of the mic\n", db);
    CHECK(db >= 20.0, "echo reduced by %.1f dB, want at least 20", db);
  });

  Test("stopsCancellingAfterTheAppsSpeech", [] {
    Result r = Run({.near_start_ms = 9500}, 12.0);
    // The app's speech ends at 0.5 + 7.9 s; a second later the output is the capture.
    const size_t from = size_t(10.0 * kRate), to = size_t(11.9 * kRate);
    double diff = 0;
    for (size_t i = from; i < to; ++i) diff = std::fmax(diff, std::fabs(r.out[i] - std::lround(r.capture[i])));
    CHECK(diff == 0.0, "output differs from the capture by up to %.0f after the app's speech", diff);
  });

  std::printf(g_failures ? "%d check(s) failed\n" : "all passed\n", g_failures);
  return g_failures ? 1 : 0;
}
