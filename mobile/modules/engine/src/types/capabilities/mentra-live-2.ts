/**
 * @fileoverview Mentra Live 2 Hardware Capabilities
 *
 * Mentra Live 2 (Thundercomm Veda: Qualcomm SW5100 + BES2700) starts from the
 * Mentra Live profile. Its own values, each with its source below: the
 * camera's photo resolution, focus, stream protocols, stream modes and bitrate
 * limit, the microphones, the speakers and phone OTA. Every other field, the
 * camera's HDR included, is still Mentra Live's: a stand-in until Live 2
 * hardware is verified.
 */

import type { Capabilities } from "../hardware";
import { mentraLive } from "./mentra-live";

/**
 * Mentra Live 2 capability profile
 */
export const mentraLive2: Capabilities = {
  ...mentraLive,
  modelName: "Mentra Live 2",

  camera: {
    ...mentraLive.camera,
    // The largest photo: 4000x3000 from the IMX681's 4032x3024 full-resolution mode
    // (mentra_live_2/sw5100/source-patches/0024-tfe-input-not-bounded-by-full-output-limit.patch).
    resolution: { width: 4000, height: 3000 },
    // Fixed focus: the IMX681 module reports afAvailableModes [OFF] and minimumFocusDistance 0.
    hasFocus: false,
    video: {
      // mentra_live_2/asg_client: VideoCommandHandler records; the RTMP, SRT and WHIP streaming services publish.
      canRecord: true,
      canStream: true,
      supportedStreamTypes: ["rtmp", "srt", "whip"],
      // The camera runs at 30 fps at every size up to 1920x1080 (aeAvailableTargetFpsRanges is [30,30]
      // only); 15 and 24 fps are the WHIP capturer dropping frames before the encoder. 720p30 held
      // 69.4 °C, flat from minute 10, on a bench; the smaller and slower modes ask less and are not
      // separately measured (design_docs/hardware/live-2/streaming/whip-characterization/research.md).
      //
      // No 1080p: the hardware encoder takes 75–78 ms a 1080p frame against 33 ms at 30 fps, so
      // WebRTC steps a 1080p stream down to 720p within minutes, while the camera, still capturing
      // 1080p, keeps the glasses about 5 °C hotter than a 720p stream (same research).
      modes: [
        { width: 1280, height: 720, fps: [15, 24, 30] },
        { width: 960, height: 540, fps: [15, 24, 30] },
        { width: 854, height: 480, fps: [15, 24, 30] },
      ],
      // The measured safe value, not a proven limit: the glasses' own WHIP default, which held
      // 69.4 °C at 720p30 on the bench and peaked at 75.6 °C on a 15-minute Teams call. Asked for
      // 6 Mbps, they sent about 4.9 Mbps and reached 82 °C in 5.7 minutes, but bitrate, sensor
      // mode, camera settings and start temperature all changed between those two calls, so the
      // pair doesn't isolate bitrate (same research). One value for every mode: nothing was
      // measured per mode.
      maxBitrateBps: 2_500_000,
    },
  },

  // Two microphones: video records through the onboard dual DMIC1/DMIC2
  // (mentra_live_2/thundercomm-items.md, item 2). The VAD claim is still Mentra Live's.
  microphone: {
    ...mentraLive.microphone,
    count: 2,
  },

  // Two speakers, one AW88166 amplifier each, with A2DP downmixed to mono on both
  // (mentra_live_2/thundercomm-items.md, item 1 and PREVELA-44).
  speaker: {
    count: 2,
    isPrivate: false,
  },

  // Live 2 takes a firmware-only manifest (SW5100 system plus BES): the engine resolves the
  // `mentra_live_2` entry of the release's OTA index or the super-mode developer override
  // (otaManifestUrl.ts); a release without one offers Live 2 nothing.
  hasOta: true,
};
