/** Hardware components that a miniapp can declare in its manifest. */
export enum HardwareType {
  CAMERA = "CAMERA",
  DISPLAY = "DISPLAY",
  MICROPHONE = "MICROPHONE",
  SPEAKER = "SPEAKER",
  IMU = "IMU",
  BUTTON = "BUTTON",
  LIGHT = "LIGHT",
  WIFI = "WIFI",
  EXIST = "EXIST",
}

/** Whether a missing component prevents the miniapp from running. */
export enum HardwareRequirementLevel {
  REQUIRED = "REQUIRED",
  OPTIONAL = "OPTIONAL",
}

/** One hardware requirement from a miniapp manifest. */
export interface HardwareRequirement {
  type: HardwareType
  level: HardwareRequirementLevel
  description?: string
}

/** A picture size the glasses stream, with the frame rates they hold at it. */
export interface CameraVideoMode {
  width: number
  height: number
  /** Frames per second, slowest first. */
  fps: number[]
}

/**
 * What the glasses' camera can do (`session.capabilities.camera`). The Mentra App reports it for the
 * paired model; it is null on glasses without a camera.
 */
export interface CameraCapabilities {
  resolution?: {width: number; height: number}
  hasHDR?: boolean
  /** Whether the lens focuses. False on a fixed-focus camera. */
  hasFocus?: boolean
  video: {
    canRecord: boolean
    canStream: boolean
    /** The stream protocols the glasses publish: "rtmp", "srt", "whip". */
    supportedStreamTypes?: string[]
    /**
     * The sizes and frame rates the glasses can stream for as long as a call lasts, largest first:
     * without overheating and without the encoder falling behind. Other sizes may start, but are
     * not held. Older Mentra Apps don't report it: treat absence as unknown, not as none.
     */
    modes?: CameraVideoMode[]
    /**
     * The most the glasses should be asked to send, in bits per second, for as long as a call
     * lasts. The Mentra App lowers a stream's `video.bitrate` above it; a stream that names no
     * bitrate gets the glasses' own default. Absent: no limit is known, and none is applied.
     */
    maxBitrateBps?: number
  }
}
