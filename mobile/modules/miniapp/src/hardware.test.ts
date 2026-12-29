/// <reference types="bun-types" />
import {describe, expect, test} from "bun:test"

import {
  HardwareRequirementLevel,
  HardwareType,
  type CameraCapabilities,
  type HardwareRequirement,
} from "./hardware"
import type {GlassesCapabilities} from "./session"

describe("miniapp manifest hardware contract", () => {
  test("preserves the public hardware values", () => {
    expect(Object.values(HardwareType)).toEqual([
      "CAMERA",
      "DISPLAY",
      "MICROPHONE",
      "SPEAKER",
      "IMU",
      "BUTTON",
      "LIGHT",
      "WIFI",
      "EXIST",
    ])
    expect(Object.values(HardwareRequirementLevel)).toEqual(["REQUIRED", "OPTIONAL"])
  })

  test("types a complete manifest requirement", () => {
    const requirement: HardwareRequirement = {
      type: HardwareType.CAMERA,
      level: HardwareRequirementLevel.REQUIRED,
      description: "Captures photos",
    }
    expect(requirement).toEqual({type: "CAMERA", level: "REQUIRED", description: "Captures photos"})
  })

  test("types the camera's stream modes miniapps read from the capabilities", () => {
    const camera: CameraCapabilities = {
      hasFocus: false,
      video: {
        canRecord: true,
        canStream: true,
        supportedStreamTypes: ["rtmp", "srt", "whip"],
        modes: [{width: 1280, height: 720, fps: [15, 24, 30]}],
        maxBitrateBps: 2_500_000,
      },
    }
    const capabilities: GlassesCapabilities = {modelName: "Mentra Live 2", camera}
    expect(capabilities.camera?.video.modes?.[0]).toEqual({width: 1280, height: 720, fps: [15, 24, 30]})
    // An older Mentra App reports no modes: absent, not empty.
    const older: GlassesCapabilities = {camera: {video: {canRecord: true, canStream: true}}}
    expect(older.camera?.video.modes).toBeUndefined()
  })
})
