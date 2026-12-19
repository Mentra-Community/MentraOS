/**
 * @fileoverview Mentra Live Hardware Capabilities
 *
 * Capability profile for the Mentra Live smart glasses model.
 * Defines the hardware and software features available on this device.
 */

import type { Capabilities } from "../hardware";

/**
 * Mentra Live capability profile
 */
export const mentraLive: Capabilities = {
  modelName: "Mentra Live",

  // Camera capabilities - Mentra Live has camera with streaming
  hasCamera: true,
  camera: {
    resolution: { width: 1920, height: 1080 },
    hasHDR: false,
    hasFocus: true,
    video: {
      canRecord: true,
      canStream: true,
      // The ASG client's RtmpStreamingService, SrtStreamingService and WhipStreamingService.
      supportedStreamTypes: ["rtmp", "srt", "whip"],
      // 720p holds 15 fps only: its MT6761 peaked at 79.9 °C streaming 720p24 against 73.1 °C at
      // 720p15, and 78.2 °C at 1080p15 (design_docs/hardware/live/streaming/whip-characterization).
      // 540p and 480p at up to 30 fps are what Mentra Call has offered on it; their heat is not
      // characterized there.
      modes: [
        { width: 1280, height: 720, fps: [15] },
        { width: 960, height: 540, fps: [15, 24, 30] },
        { width: 854, height: 480, fps: [15, 24, 30] },
      ],
      // No maxBitrateBps: those runs streamed at a 2.5 Mbps maximum (3.5 Mbps at 1080p), not above
      // it, so they show no limit, and the Mentra App has never lowered what a stream asks of
      // Mentra Live.
    },
  },

  // Display capabilities - Mentra Live does not have a display
  hasDisplay: false,
  display: null,

  // Microphone capabilities - Mentra Live has one microphone with VAD
  hasMicrophone: true,
  microphone: {
    count: 1,
    hasVAD: true,
  },

  // Speaker capabilities - Mentra Live has one standard speaker
  hasSpeaker: true,
  speaker: {
    count: 1,
    isPrivate: false,
  },

  // IMU capabilities - Mentra Live has 6-axis IMU
  hasIMU: true,
  imu: {
    axisCount: 6,
    hasAccelerometer: true,
    hasCompass: false,
    hasGyroscope: true,
  },

  // Button capabilities - Mentra Live has one physical button
  hasButton: true,
  button: {
    count: 1,
    buttons: [
      {
        type: "press",
        events: ["press", "double_press", "long_press"],
        isCapacitive: false,
      },
    ],
  },

  // Light capabilities - Mentra Live has two lights: privacy light + RGB LED
  hasLight: true,
  light: {
    count: 2,
    lights: [
      {
        id: "privacy",
        purpose: "privacy",
        isFullColor: false,
        color: "white",
        position: "front_facing",
      },
      {
        id: "user_feedback",
        purpose: "user_feedback",
        isFullColor: true,
        color: "rgb",
        position: "user_facing",
      },
    ],
  },

  // Power capabilities - Mentra Live does not have external battery
  power: {
    hasExternalBattery: false,
  },

  // WiFi capabilities - Mentra Live supports WiFi
  hasWifi: true,

  // OTA capabilities - Mentra Live supports ASG/BES/MTK OTA updates
  hasOta: true,
};
