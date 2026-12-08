import {describe, expect, test} from "bun:test"

import {DeviceTypes} from "../../types/enums"
import {HARDWARE_CAPABILITIES, getModelCapabilities, mentraLive, mentraLive2} from "../../types/hardware"
import {getOtaModelProfile} from "../otaModelProfile"

describe("getOtaModelProfile", () => {
  test.each(["Mentra Live", " mentra live "])("installs Live 1 packages only for a positive Mentra Live identity (%p)", (model) => {
    expect(getOtaModelProfile(model)).toBe("live1_mtk")
    expect(getOtaModelProfile(model, "Mentra Live")).toBe("live1_mtk")
  })

  test.each(["", "K900", "K900PlusV2", "Even Realities G1", null, undefined])(
    "refuses an identity that is not positively Mentra Live (%p)",
    (model) => {
      expect(getOtaModelProfile(model)).toBe("unsupported")
    },
  )

  test.each(["Mentra Live 2", " mentra live 2 "])("refuses Live 2 (%p) instead of using Live 1 packages", (model) => {
    expect(getOtaModelProfile(model)).toBe("live2_sw5100_unsupported")
  })

  test("uses the paired model when the glasses only report the shared K900 board name", () => {
    expect(getOtaModelProfile("K900", "Mentra Live 2")).toBe("live2_sw5100_unsupported")
    expect(getOtaModelProfile("K900", "Mentra Live")).toBe("live1_mtk")
    expect(getOtaModelProfile("K900")).toBe("unsupported")
  })

  test("refuses a conflict between Mentra Live and Mentra Live 2", () => {
    expect(getOtaModelProfile("Mentra Live", "Mentra Live 2")).toBe("unsupported")
    expect(getOtaModelProfile("Mentra Live 2", "Mentra Live")).toBe("unsupported")
  })
})

describe("Mentra Live 2 capabilities", () => {
  test("are registered under their own model name and do not replace Live 1", () => {
    expect(DeviceTypes.LIVE_2).toBe("Mentra Live 2")
    expect(DeviceTypes.LIVE).toBe("Mentra Live")
    expect(getModelCapabilities(DeviceTypes.LIVE_2)).toBe(mentraLive2)
    expect(getModelCapabilities(DeviceTypes.LIVE)).toBe(mentraLive)
    expect(HARDWARE_CAPABILITIES["Mentra Live 2"].modelName).toBe("Mentra Live 2")
  })

  test("do not advertise phone OTA until SW5100 images are supported, and leave Live 1 OTA on", () => {
    expect(mentraLive2.hasOta).toBe(false)
    expect(mentraLive.hasOta).toBe(true)
    expect(mentraLive.modelName).toBe("Mentra Live")
  })
})
