# Phone mic echo canceller

Removes the app's own speech from the phone's own microphone, so that what
Mentra AI says through the phone speaker isn't transcribed or heard as the
user, and the user can interrupt it by voice. Android and iOS run this same
code: WebRTC's AEC3, built from `src/mentra_echo_canceller.cc` behind the C API
in `include/mentra_echo_canceller.h`.

- Android: `android/src/main/cpp` (JNI) and `PhoneEchoCanceller.kt`; Gradle
  builds this folder with CMake.
- iOS and macOS: `ios/Source/audio/PhoneEchoCanceller.swift`; CocoaPods
  (`MentraBluetoothSDK.podspec`) and SwiftPM (`Package.swift`, target
  `MentraEchoCanceller`) compile the same files.

## Why in the app

The phone's own echo canceller needs a call: in a normal audio mode the
platform has no playback reference (on a Galaxy S23, Android's
`AcousticEchoCanceler` reports itself enabled and removes nothing), and call
mode changes routing, volume and other apps' audio. So the SDK stays in its
normal audio mode and gives AEC3 the reference itself.

## How it works

- **Reference:** each `PcmStreamPlayer` hands what it plays to
  `mentra_aec_render`, with the time its first frame is heard (Android's
  `AudioTrack.getTimestamp`, iOS's player render time plus output latency),
  only while the phone mic records and the audio plays from the built-in
  speaker. Several streams are mixed on one timeline. On Android, before a
  track's first timestamp and after it ran dry, the frames still ahead of its
  playback head place it, plus the speaker's latency past the head that
  earlier timestamps measured: placed one way at a track's start and another
  once it plays, the reference would move against its echo, and AEC3 starts
  learning the echo path over whenever its delay changes.
- **Capture:** the phone mic's 16 kHz mono PCM passes through
  `mentra_aec_process_capture` with its capture time, before anything else
  hears it. The output trails the input by 18 ms (288 frames), the same while
  it passes audio through untouched.
- **Alignment:** the reference is read 40 ms ahead of the mic's clock, and
  AEC3's delay estimator finds the rest. The stats (`aec_delay_ms`) say where
  it settled; the app logs them every 10 s as `MIC: echo canceller ...`.
- **Barge-in:** the wake-word detector ignores the app's own speech
  (`OwnSpeechPlayback`), except what the canceller removes: once a playback
  has been cancelled for half a second and its output was at least 20 dB below
  the capture over the last half second (`removing_echo` and `erle_db` in the
  stats), the players stop marking it, so the user can say "Hey Mentra" over
  it, and fast voice stops holding the mic back. Before that, and on any other
  output, the wake word still ignores it. The canceller measures this on each
  playback's own audio: AEC3's ERLE estimate carries over from the last
  playback, so after a long answer it said 17 dB while the next answer, whose
  echo came later (the output had stopped and started cold after a barge-in),
  was barely cancelled, and fast voice answered its own "Four."
  (`neverSaysItRemovesALaterAnswersEchoBeforeItDoes`).
- **What the wake word hears:** AEC3's linear filter's output, before its
  suppressor (`linear` in `mentra_aec_process_capture`), lined up with the
  output. Where the echo is about as loud as the voice, the suppressor takes
  the voice's quiet parts out with the echo: on a Galaxy S23, "Hey Mentra" said
  over a story came out with its "Men" 10 dB down, and the wake-word verifier
  scored it 0.6 where it needs 0.99, so nothing woke. The linear output keeps
  more of the echo but all of the voice; transcription and miniapps still get
  the suppressed output. The test `keepsAllOfTheUsersVoiceBeforeTheSuppressor`
  holds it. What of the echo it keeps scored one frame of 0.9986 in a 93 s
  story, so over the app's own speech a spotter proposal needs three
  consecutive verifier scores at its threshold (`OWN_SPEECH_RUN`); "Hey
  Mentra" said over the story scored ten.
- **Double-talk:** two AEC3 settings differ from WebRTC's defaults, for a
  voice over the phone's own speaker. Before AEC3 has learned the echo path it
  takes the echo to be a tenth as loud as the reference (`ep_strength.default_gain`
  0.1, as WebRTC's field trials do), not as loud: with 1, a question asked over
  Mentra AI's start sound lost 30 dB. And it lets the voice through once the
  voice is as loud as the residual echo for 16 ms (`dominant_nearend_detection`
  `enr_threshold` 1, `trigger_threshold` 4), not four times as loud for 48 ms,
  which a voice across the room never is over a loud speaker: "Hey Mentra" said
  over a story reached the speech model as ", I did two plus two". The tests
  `keepsTheUsersVoiceOverTheFirstSound` and
  `keepsTheStartOfTheUsersVoiceOverALoudPhoneSpeaker` hold both.
- **Learning the echo path, once:** AEC3 needs a few seconds of the app's
  speech to learn the echo path, and leaks the echo meanwhile (in the lab it
  reported 0-1 dB of ERLE through short answers, and fast voice's server took
  their echo for the user). So it is made once and kept, across playbacks and
  recordings: an answer after the first is cancelled from its start. The stats
  count AEC3's delay changes (`delay_changes`) and the reference's jumps
  (`reference_resyncs`), each of which costs some of what it learned; the app
  logs them with the rest. `cancelsALaterAnswerFromItsStart` and
  `keepsTheEchoPathAcrossRecordings` hold this.
- **When:** AEC3 only runs from the first audible reference until 30 s after
  the last; otherwise the mic's audio is passed through unchanged. While the
  phone mic is off only AEC3 itself stays allocated (about 350 KB), with what
  it learned. The glasses' mic and Bluetooth headset mics never pass through
  it.

On a desktop x86 core it costs about 1.2% of one core (120 µs per 10 ms).

## Sources

`third_party/` is generated by `third_party/vendor.py` from:

- webrtc-audio-processing v2.1, PulseAudio's extraction of WebRTC's audio
  processing module
  (https://gitlab.freedesktop.org/pulseaudio/webrtc-audio-processing),
  BSD-3-Clause with WebRTC's patent grant: `third_party/webrtc/LICENSE` and
  `PATENTS`.
- abseil-cpp 20240722.0, the version it builds with, Apache-2.0:
  `third_party/abseil-cpp/LICENSE`.

Only the files AEC3 needs, and the headers they include, are copied. Changes
from upstream, each marked `Mentra:`:

- `rtc_base/system/arch.h`: with `MENTRA_AEC_GENERIC_X86`, x86 builds use the
  generic C++ code instead of the SSE2 and AVX2 files, which aren't vendored.
  x86 only runs in emulators, simulators and host tests.
- `sinc_resampler_neon.cc` and `ooura_fft_neon.cc` compile to nothing without
  `WEBRTC_HAS_NEON`, so every build can list the same files. Android arm64 and
  CocoaPods arm64 builds define it; SwiftPM can't set a define for one
  architecture, so a SwiftPM build runs the generic code.

To update, download both sources, then run:

```bash
python3 third_party/vendor.py <webrtc-audio-processing dir> <abseil-cpp dir>
```

## Tests

`tests/mentra_echo_canceller_test.cc` plays recorded speech
(`tests/fixtures`) into a synthetic echo path and checks how much of it AEC3
removes, with the reference early, late, at other rates or channel counts, and
with the user talking over it:

```bash
cmake -S . -B build -G Ninja -DMENTRA_AEC_TESTS=ON
cmake --build build
ctest --test-dir build --output-on-failure
```

`ios/Tests/PhoneEchoCancellerTests.swift` checks the Swift wrapper in
`swift test`, and `EchoCancellerTimingTest.kt` the Android timing.
