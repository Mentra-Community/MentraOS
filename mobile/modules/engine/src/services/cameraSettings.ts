/**
 * What a saved camera setting stands for among the ones the camera has. An older app or another host may
 * have saved one it doesn't have; the settings screen shows, and Mentra Live 2 gets, the one it stands for.
 */

export const CAMERA_FOV_MIN = 62
export const CAMERA_FOV_MAX = 118

const RECORDING_MINUTES = [3, 5, 10, 15, 20]
const VIDEO_MAX_FPS = 30

export function savedButtonPhotoSize(value: unknown): "low" | "medium" | "high" | "max" {
  switch (value) {
    case "small":
      return "low"
    case "large":
      return "high"
    case "low":
    case "high":
    case "max":
      return value
    default:
      return "medium"
  }
}

/** The camera records 1080p and 720p only: 1440p, 4K and anything else are 1080p. */
export function savedButtonVideo(value: unknown): {width: number; height: number; fps: number} {
  const {width, height, fps} = (value ?? {}) as {width?: unknown; height?: unknown; fps?: unknown}
  const size = width === 1280 && height === 720 ? {width: 1280, height: 720} : {width: 1920, height: 1080}
  return {...size, fps: typeof fps === "number" && fps >= 1 ? Math.min(VIDEO_MAX_FPS, Math.round(fps)) : VIDEO_MAX_FPS}
}

/** The longest one no longer than the saved one. */
export function savedRecordingMinutes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 10
  return RECORDING_MINUTES.filter((minutes) => minutes <= value).pop() ?? 3
}

export function savedCameraFov(value: unknown): {fov: number; roi_position: 0 | 1 | 2} {
  const {fov, roi_position: roi} = (value ?? {}) as {fov?: unknown; roi_position?: unknown}
  const known = typeof fov === "number" && fov >= CAMERA_FOV_MIN && fov <= CAMERA_FOV_MAX
  return {fov: known ? Math.round(fov) : CAMERA_FOV_MAX, roi_position: roi === 1 || roi === 2 ? roi : 0}
}
