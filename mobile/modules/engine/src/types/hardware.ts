/** Hardware capability types used by the Engine. */

import { evenRealitiesG1 } from "./capabilities/even-realities-g1";
import { evenRealitiesG2 } from "./capabilities/even-realities-g2";
import { mentraDisplay } from "./capabilities/mentra-display";
import { mentraLive } from "./capabilities/mentra-live";
import { mentraLive2 } from "./capabilities/mentra-live-2";
import { nimo } from "./capabilities/nimo";
import { simulatedGlasses } from "./capabilities/simulated-glasses";
import { vuzixZ100 } from "./capabilities/vuzix-z100";
import { none } from "./capabilities/none";
import { DeviceTypes } from "./enums";

export type { HardwareRequirement } from "@mentra/miniapp/hardware";

/**
 * Camera capabilities
 */
export interface CameraCapabilities {
  resolution?: { width: number; height: number };
  hasHDR?: boolean;
  hasFocus?: boolean;
  video: {
    canRecord: boolean;
    canStream: boolean;
    supportedStreamTypes?: string[];
    supportedResolutions?: { width: number; height: number }[];
  };
}

/**
 * Display capabilities
 */
export interface DisplayCapabilities {
  count?: number;
  isColor?: boolean;
  color?: string; // e.g., "green", "full_color", "pallet"
  canDisplayBitmap?: boolean;
  resolution?: { width: number; height: number };
  fieldOfView?: { horizontal?: number; vertical?: number };
  maxTextLines?: number;
  adjustBrightness?: boolean;
  /** Physical display adjustment, distinct from positioning scene elements. */
  position?: {
    depth: {min: number; max: number};
    height: {min: number; max: number};
  };

  // --- Scene display API (display.render()) — typed capabilities ---
  // Pure DATA the host scene pipeline acts on generically; a device without
  // canPosition renders scenes via the host degrade path instead.
  /** Public drawable canvas in px — the raw coordinate space for render() boxes. */
  width?: number;
  height?: number;
  /** True ⇒ the device renders positioned elements (containers / canvas components). */
  canPosition?: boolean;
  /** Element budgets. Rects share the text pool on container-based devices. */
  maxTextElements?: number;
  maxImageElements?: number;
  /** Per-image dimension cap (box-level), when the firmware has one. */
  maxImagePx?: { width: number; height: number };
  shapes?: "rect"[];
  intensityLevels?: number;
  partialUpdate?: boolean;
}

/**
 * Microphone capabilities
 */
export interface MicrophoneCapabilities {
  count?: number;
  hasVAD?: boolean; // Voice Activity Detection
}

/**
 * Speaker capabilities
 */
export interface SpeakerCapabilities {
  count?: number;
  isPrivate?: boolean; // e.g., bone conduction
}

/**
 * IMU (Inertial Measurement Unit) capabilities
 */
export interface IMUCapabilities {
  /** Adjustable wake threshold; IMU presence alone does not imply support. */
  headUpAngle?: {min: number; max: number};
  axisCount?: number;
  hasAccelerometer?: boolean;
  hasCompass?: boolean;
  hasGyroscope?: boolean;
}

/**
 * Button capabilities
 */
export interface ButtonCapabilities {
  count?: number;
  buttons?: {
    type: "press" | "swipe1d" | "swipe2d";
    events: string[]; // e.g., "press", "double_press", "long_press", "swipe_up", "swipe_down"
    isCapacitive?: boolean;
  }[];
}

/**
 * Light capabilities
 */
export interface LightCapabilities {
  count?: number;
  lights?: {
    id: string; // Unique identifier for the LED (e.g., "privacy", "user_feedback")
    purpose: "privacy" | "user_feedback" | "general"; // LED purpose/function
    isFullColor: boolean;
    color?: string; // e.g., "white", "rgb"
    position?: "front_facing" | "user_facing" | "side" | "unknown"; // LED physical position
  }[];
}

/**
 * Power capabilities
 */
export interface PowerCapabilities {
  hasExternalBattery: boolean; // e.g., a case or puck
}

/**
 * Device hardware capabilities
 * Complete information about what hardware a device has
 */
export interface Capabilities {
  /** Firmware-owned notification history and popups; content relay is separate. */
  hasNativeNotifications?: boolean;
  modelName: string;

  // Camera capabilities
  hasCamera: boolean;
  camera: CameraCapabilities | null;

  // Display capabilities
  hasDisplay: boolean;
  display: DisplayCapabilities | null;

  // Microphone capabilities
  hasMicrophone: boolean;
  microphone: MicrophoneCapabilities | null;

  // Speaker capabilities
  hasSpeaker: boolean;
  speaker: SpeakerCapabilities | null;

  // IMU capabilities
  hasIMU: boolean;
  imu: IMUCapabilities | null;

  // Button capabilities
  hasButton: boolean;
  button: ButtonCapabilities | null;

  // Light capabilities
  hasLight: boolean;
  light: LightCapabilities | null;

  // Power capabilities
  power: PowerCapabilities;

  // WiFi capability
  hasWifi: boolean;

  // OTA capability
  hasOta: boolean;

  // Native dashboard capability
  // True when the device renders its own dashboard in firmware (e.g. Even
  // Realities' built-in dashboard on G2). MentraOS does not manage or expose
  // dashboard settings for these devices. Absent/false means MentraOS owns the
  // dashboard.
  hasNativeDashboard?: boolean;
}

/**
 * Hardware capability profiles for supported glasses models
 * Key: model_name string (e.g., "Even Realities G1", "Mentra Live")
 * Value: Capabilities object defining device features
 */
export const HARDWARE_CAPABILITIES: Record<string, Capabilities> = {
  [evenRealitiesG1.modelName]: evenRealitiesG1,
  [evenRealitiesG2.modelName]: evenRealitiesG2,
  [mentraDisplay.modelName]: mentraDisplay,
  [mentraLive.modelName]: mentraLive,
  [mentraLive2.modelName]: mentraLive2,
  [simulatedGlasses.modelName]: simulatedGlasses,
  [vuzixZ100.modelName]: vuzixZ100,
  [nimo.modelName]: nimo,
  [DeviceTypes.MACH1]: vuzixZ100, // Mach1 uses same Vuzix Ultralite hardware as Z100
  [DeviceTypes.AR99]: {
    ...evenRealitiesG1,
    modelName: DeviceTypes.AR99,
    display: {
      ...evenRealitiesG1.display,
      canDisplayBitmap: false,
      position: undefined,
    },
    imu: {...evenRealitiesG1.imu, headUpAngle: undefined},
    hasMicrophone: true,
    hasOta: true,
    microphone: {
      count: 1,
      hasVAD: false,
    },
  },
  [none.modelName]: none,
};

export const isNimoModelName = (modelName: string | null | undefined): boolean =>
  typeof modelName === "string" && /^nimo(?:$|[-\s])/i.test(modelName.trim())

export const getModelCapabilities = (deviceType: DeviceTypes): Capabilities => {
  const modelName = deviceType as string;
  // Native/device names include "Nimo-7188" while the saved model is "NIMO".
  // Normalize only NIMO aliases; preserve every other device's lookup behavior.
  if (isNimoModelName(modelName)) return nimo
  if (!HARDWARE_CAPABILITIES[modelName]) {
    return HARDWARE_CAPABILITIES[DeviceTypes.NONE];
  }
  return HARDWARE_CAPABILITIES[modelName];
};

// export * from "./capabilities"
export { simulatedGlasses, evenRealitiesG1, evenRealitiesG2, mentraLive, mentraLive2, nimo, vuzixZ100, mentraDisplay };
