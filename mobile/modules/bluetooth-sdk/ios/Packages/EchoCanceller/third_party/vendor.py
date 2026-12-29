#!/usr/bin/env python3
"""Vendors the part of WebRTC's audio processing module that AEC3 needs.

Usage: vendor.py <webrtc-audio-processing source dir> <abseil-cpp source dir>

Sources: webrtc-audio-processing v2.1, PulseAudio's extraction of WebRTC's
audio processing module (https://gitlab.freedesktop.org/pulseaudio/webrtc-audio-processing,
tag v2.1), and abseil-cpp 20240722.0, the version its build uses.

It copies SOURCES below and every header they include (found with the
compiler's dependency scan, as built on x86 and with NEON), then applies
PATCHES. Re-run it to update; README.md says what changed from upstream.
"""

import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

# What mentra_echo_canceller.cc links against: EchoCanceller3, AudioBuffer,
# HighPassFilter and PushSincResampler, and what they use (found by linking it
# against the full library and listing the archive members pulled in).
WEBRTC_SOURCES = """
api/audio/echo_canceller3_config.cc
common_audio/audio_util.cc
common_audio/resampler/push_sinc_resampler.cc
common_audio/resampler/sinc_resampler.cc
common_audio/resampler/sinc_resampler_neon.cc
common_audio/signal_processing/splitting_filter.c
common_audio/third_party/ooura/fft_size_128/ooura_fft.cc
common_audio/third_party/ooura/fft_size_128/ooura_fft_neon.cc
modules/audio_processing/aec3/adaptive_fir_filter.cc
modules/audio_processing/aec3/adaptive_fir_filter_erl.cc
modules/audio_processing/aec3/aec3_common.cc
modules/audio_processing/aec3/aec3_fft.cc
modules/audio_processing/aec3/aec_state.cc
modules/audio_processing/aec3/alignment_mixer.cc
modules/audio_processing/aec3/api_call_jitter_metrics.cc
modules/audio_processing/aec3/block_buffer.cc
modules/audio_processing/aec3/block_delay_buffer.cc
modules/audio_processing/aec3/block_framer.cc
modules/audio_processing/aec3/block_processor.cc
modules/audio_processing/aec3/block_processor_metrics.cc
modules/audio_processing/aec3/clockdrift_detector.cc
modules/audio_processing/aec3/coarse_filter_update_gain.cc
modules/audio_processing/aec3/comfort_noise_generator.cc
modules/audio_processing/aec3/config_selector.cc
modules/audio_processing/aec3/decimator.cc
modules/audio_processing/aec3/dominant_nearend_detector.cc
modules/audio_processing/aec3/downsampled_render_buffer.cc
modules/audio_processing/aec3/echo_audibility.cc
modules/audio_processing/aec3/echo_canceller3.cc
modules/audio_processing/aec3/echo_path_delay_estimator.cc
modules/audio_processing/aec3/echo_path_variability.cc
modules/audio_processing/aec3/echo_remover.cc
modules/audio_processing/aec3/echo_remover_metrics.cc
modules/audio_processing/aec3/erl_estimator.cc
modules/audio_processing/aec3/erle_estimator.cc
modules/audio_processing/aec3/fft_buffer.cc
modules/audio_processing/aec3/filter_analyzer.cc
modules/audio_processing/aec3/frame_blocker.cc
modules/audio_processing/aec3/fullband_erle_estimator.cc
modules/audio_processing/aec3/matched_filter.cc
modules/audio_processing/aec3/matched_filter_lag_aggregator.cc
modules/audio_processing/aec3/moving_average.cc
modules/audio_processing/aec3/multi_channel_content_detector.cc
modules/audio_processing/aec3/refined_filter_update_gain.cc
modules/audio_processing/aec3/render_buffer.cc
modules/audio_processing/aec3/render_delay_buffer.cc
modules/audio_processing/aec3/render_delay_controller.cc
modules/audio_processing/aec3/render_delay_controller_metrics.cc
modules/audio_processing/aec3/render_signal_analyzer.cc
modules/audio_processing/aec3/residual_echo_estimator.cc
modules/audio_processing/aec3/reverb_decay_estimator.cc
modules/audio_processing/aec3/reverb_frequency_response.cc
modules/audio_processing/aec3/reverb_model.cc
modules/audio_processing/aec3/reverb_model_estimator.cc
modules/audio_processing/aec3/signal_dependent_erle_estimator.cc
modules/audio_processing/aec3/spectrum_buffer.cc
modules/audio_processing/aec3/stationarity_estimator.cc
modules/audio_processing/aec3/subband_erle_estimator.cc
modules/audio_processing/aec3/subband_nearend_detector.cc
modules/audio_processing/aec3/subtractor.cc
modules/audio_processing/aec3/subtractor_output.cc
modules/audio_processing/aec3/subtractor_output_analyzer.cc
modules/audio_processing/aec3/suppression_filter.cc
modules/audio_processing/aec3/suppression_gain.cc
modules/audio_processing/aec3/transparent_mode.cc
modules/audio_processing/audio_buffer.cc
modules/audio_processing/high_pass_filter.cc
modules/audio_processing/logging/apm_data_dumper.cc
modules/audio_processing/splitting_filter.cc
modules/audio_processing/three_band_filter_bank.cc
modules/audio_processing/utility/cascaded_biquad_filter.cc
rtc_base/checks.cc
rtc_base/experiments/field_trial_parser.cc
rtc_base/logging.cc
rtc_base/memory/aligned_malloc.cc
rtc_base/platform_thread_types.cc
rtc_base/race_checker.cc
rtc_base/string_encode.cc
rtc_base/string_utils.cc
rtc_base/strings/string_builder.cc
rtc_base/system_time.cc
rtc_base/time_utils.cc
system_wrappers/source/cpu_features.cc
system_wrappers/source/field_trial.cc
system_wrappers/source/metrics.cc
""".split()

ABSL_SOURCES = """
absl/base/internal/raw_logging.cc
absl/strings/ascii.cc
absl/strings/charconv.cc
absl/strings/internal/charconv_bigint.cc
absl/strings/internal/charconv_parse.cc
absl/strings/internal/memutil.cc
absl/strings/match.cc
absl/strings/numbers.cc
""".split()

# The x86 SSE2/AVX2 paths need files compiled with their own flags, which
# CocoaPods and SwiftPM can't give one file: x86 (simulators, emulators, host
# tests) runs the generic code. NEON stays, where the build defines
# WEBRTC_HAS_NEON (Android arm64, iOS arm64).
PATCHES = [
    ("rtc_base/system/arch.h",
     "#if defined(_M_X64) || defined(__x86_64__)\n#define WEBRTC_ARCH_X86_FAMILY\n",
     "#if defined(_M_X64) || defined(__x86_64__)\n"
     "// Mentra: generic code on x86, see Packages/EchoCanceller/README.md.\n"
     "#if !defined(MENTRA_AEC_GENERIC_X86)\n#define WEBRTC_ARCH_X86_FAMILY\n#endif\n"),
    ("rtc_base/system/arch.h",
     "#elif defined(_M_IX86) || defined(__i386__)\n#define WEBRTC_ARCH_X86_FAMILY\n",
     "#elif defined(_M_IX86) || defined(__i386__)\n"
     "#if !defined(MENTRA_AEC_GENERIC_X86)\n#define WEBRTC_ARCH_X86_FAMILY\n#endif\n"),
]
# Files compiled on every platform that only mean something with NEON.
NEON_ONLY = [
    "common_audio/resampler/sinc_resampler_neon.cc",
    "common_audio/third_party/ooura/fft_size_128/ooura_fft_neon.cc",
]

DEFINES = ["-DWEBRTC_POSIX", "-DWEBRTC_APM_DEBUG_DUMP=0", "-DNDEBUG", "-DMENTRA_AEC_GENERIC_X86"]


def headers(src_root, absl_root, path, extra):
    lang = ["-x", "c"] if path.endswith(".c") else ["-x", "c++", "-std=c++17"]
    cmd = ["g++" if not path.endswith(".c") else "gcc", *lang, "-MM", "-MG", *DEFINES, *extra,
           "-I", src_root, "-I", absl_root, path]
    out = subprocess.run(cmd, check=True, capture_output=True, text=True).stdout
    deps = out.split(":", 1)[1].replace("\\\n", " ").split()
    return [os.path.normpath(d) for d in deps if d.endswith((".h", ".inc"))]


def main():
    wap, absl = sys.argv[1], sys.argv[2]
    src_root = os.path.abspath(os.path.join(wap, "webrtc"))
    absl_root = os.path.abspath(absl)
    out_webrtc = os.path.join(HERE, "webrtc")
    out_absl = os.path.join(HERE, "abseil-cpp")
    for d in (out_webrtc, out_absl):
        shutil.rmtree(d, ignore_errors=True)

    files = set()
    for rel in WEBRTC_SOURCES:
        files.add(os.path.join(src_root, rel))
    for rel in ABSL_SOURCES:
        files.add(os.path.join(absl_root, rel))
    for f in list(files):
        # The host, NEON, and a 32-bit target without __int128 (armeabi-v7a, x86).
        for extra in ([], ["-DWEBRTC_HAS_NEON", "-DWEBRTC_ARCH_ARM64"], ["-U__SIZEOF_INT128__"]):
            if not f.endswith("_neon.cc") or extra:
                files.update(headers(src_root, absl_root, f, extra))
    # Headers mentra_echo_canceller.cc includes, and theirs.
    files.update(headers(src_root, absl_root, os.path.join(HERE, "..", "src", "mentra_echo_canceller.cc"),
                         ["-I", os.path.join(HERE, "..", "include")]))

    copied = 0
    for f in sorted(files):
        f = os.path.abspath(f)
        if f.startswith(src_root + os.sep):
            dest = os.path.join(out_webrtc, os.path.relpath(f, src_root))
        elif f.startswith(absl_root + os.sep):
            dest = os.path.join(out_absl, os.path.relpath(f, absl_root))
        else:
            continue  # system headers and our own
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copyfile(f, dest)
        copied += 1

    shutil.copyfile(os.path.join(wap, "COPYING"), os.path.join(out_webrtc, "LICENSE"))
    shutil.copyfile(os.path.join(src_root, "PATENTS"), os.path.join(out_webrtc, "PATENTS"))
    shutil.copyfile(os.path.join(absl_root, "LICENSE"), os.path.join(out_absl, "LICENSE"))

    for rel, old, new in PATCHES:
        p = os.path.join(out_webrtc, rel)
        text = open(p).read()
        if old not in text:
            sys.exit(f"patch does not apply to {rel}")
        open(p, "w").write(text.replace(old, new, 1))
    for rel in NEON_ONLY:
        p = os.path.join(out_webrtc, rel)
        text = open(p).read()
        open(p, "w").write("// Mentra: NEON builds only, see Packages/EchoCanceller/README.md.\n"
                           "#if defined(WEBRTC_HAS_NEON)\n" + text + "\n#endif  // WEBRTC_HAS_NEON\n")
    print(f"copied {copied} files")


if __name__ == "__main__":
    main()
