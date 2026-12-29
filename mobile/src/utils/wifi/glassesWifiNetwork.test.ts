import {DeviceTypes} from "@mentra/engine"

import {canSetGlassesWifiNetwork} from "./glassesWifiNetwork"

test("Mentra Live keeps the glasses' Wi-Fi network setting", () => {
  expect(canSetGlassesWifiNetwork(DeviceTypes.LIVE)).toBe(true)
})

test("Mentra Live 2 has no glasses Wi-Fi network setting", () => {
  expect(canSetGlassesWifiNetwork(DeviceTypes.LIVE_2)).toBe(false)
})

test("glasses without Wi-Fi, or no glasses, have none", () => {
  expect(canSetGlassesWifiNetwork(DeviceTypes.G1)).toBe(false)
  expect(canSetGlassesWifiNetwork("")).toBe(false)
  expect(canSetGlassesWifiNetwork(null)).toBe(false)
})
