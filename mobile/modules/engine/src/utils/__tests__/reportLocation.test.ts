import {describe, expect, mock, test} from "bun:test"

mock.module("expo-location", () => ({}))
mock.module("../timers", () => ({
  BgTimer: {
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay) as unknown as number,
    clearTimeout: (id: number) => clearTimeout(id),
  },
}))

const {reportLocation} = await import("../reportLocation")

const position = {coords: {latitude: 37.774929, longitude: -122.419416}}
const never = () => new Promise<never>(() => {})

function api(overrides: Record<string, unknown> = {}) {
  return {
    getForegroundPermissionsAsync: async () => ({status: "granted"}),
    getLastKnownPositionAsync: async () => position,
    reverseGeocodeAsync: async () => [{city: "San Francisco", region: "CA", country: "United States"}],
    ...overrides,
  } as unknown as Parameters<typeof reportLocation>[0]
}

describe("reportLocation", () => {
  test("gives the rounded position and the place it names", async () => {
    expect(await reportLocation(api(), 1000)).toEqual({
      latitude: 37.7749,
      longitude: -122.4194,
      place: "San Francisco, CA, United States",
    })
  })

  test("keeps the position when the geocoder never answers", async () => {
    const started = Date.now()
    const found = await reportLocation(api({reverseGeocodeAsync: never}), 50)
    expect(found).toEqual({latitude: 37.7749, longitude: -122.4194})
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test("gives nothing when the position never comes", async () => {
    expect(await reportLocation(api({getLastKnownPositionAsync: never}), 50)).toBeUndefined()
  })

  test("gives nothing without location permission", async () => {
    expect(
      await reportLocation(api({getForegroundPermissionsAsync: async () => ({status: "denied"})}), 50),
    ).toBeUndefined()
  })

  test("gives nothing when the lookup fails", async () => {
    const failing = api({
      getLastKnownPositionAsync: async () => {
        throw new Error("no provider")
      },
    })
    expect(await reportLocation(failing, 50)).toBeUndefined()
  })
})
