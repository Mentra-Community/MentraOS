import {describe, expect, test} from "bun:test"

import {HardwareRequirementLevel, HardwareType} from "../../../types"
import {vuzixZ100} from "../../../types/capabilities/vuzix-z100"
import {declaresPhoneCamera, HardwareCompatibility} from "../hardware"

describe("HardwareCompatibility", () => {
  test("accepts a microphone requirement when glasses use the phone microphone fallback", () => {
    expect(vuzixZ100.hasMicrophone).toBe(false)

    const result = HardwareCompatibility.checkCompatibility(
      [{type: HardwareType.MICROPHONE, level: HardwareRequirementLevel.REQUIRED}],
      vuzixZ100,
    )

    expect(result).toEqual({
      isCompatible: true,
      missingRequired: [],
      missingOptional: [],
      warnings: [],
    })
  })

  test("a camera requirement passes on glasses without one, and in phone mode, only for a miniapp with PHONE_CAMERA", () => {
    expect(vuzixZ100.hasCamera).toBe(false)
    const camera = [{type: HardwareType.CAMERA, level: HardwareRequirementLevel.REQUIRED}]
    expect(HardwareCompatibility.checkCompatibility(camera, vuzixZ100).isCompatible).toBe(false)
    expect(HardwareCompatibility.checkCompatibility(camera, vuzixZ100, {phoneCamera: true}).isCompatible).toBe(true)
    expect(HardwareCompatibility.checkCompatibility(camera, null, {phoneCamera: true}).isCompatible).toBe(true)
    expect(declaresPhoneCamera([{type: "CAMERA"}, {type: "PHONE_CAMERA"}])).toBe(true)
    expect(declaresPhoneCamera(["PHONE_CAMERA"])).toBe(true)
    expect(declaresPhoneCamera([{type: "CAMERA"}])).toBe(false)
    expect(declaresPhoneCamera(undefined)).toBe(false)
  })

  test("continues to reject unavailable physical hardware", () => {
    const result = HardwareCompatibility.checkCompatibility(
      [
        {type: HardwareType.MICROPHONE, level: HardwareRequirementLevel.REQUIRED},
        {type: HardwareType.SPEAKER, level: HardwareRequirementLevel.REQUIRED},
      ],
      vuzixZ100,
    )

    expect(result.isCompatible).toBe(false)
    expect(result.missingRequired).toEqual([{type: HardwareType.SPEAKER, level: HardwareRequirementLevel.REQUIRED}])
  })
})
