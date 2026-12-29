import {describe, expect, jest, test} from "@jest/globals"

// eslint-disable-next-line no-restricted-imports
import {wifiPermissionForAndroid} from "../glasses-wifi/native"

// The native joins stay out of a test of the choice alone; Jest hoists this above the imports.
jest.mock("../_private/MentraLocalNetworkModule", () => ({__esModule: true, default: null}))

describe("the permission a join to the glasses' Wi-Fi needs on Android", () => {
  // Nearby devices does not exist before API 33: asking for it there is never granted.
  test.each([29, 31, 32])("API %i asks for fine location", (apiLevel) => {
    expect(wifiPermissionForAndroid(apiLevel)).toBe("android.permission.ACCESS_FINE_LOCATION")
  })

  test.each([33, 36])("API %i asks for Nearby devices", (apiLevel) => {
    expect(wifiPermissionForAndroid(apiLevel)).toBe("android.permission.NEARBY_WIFI_DEVICES")
  })
})
