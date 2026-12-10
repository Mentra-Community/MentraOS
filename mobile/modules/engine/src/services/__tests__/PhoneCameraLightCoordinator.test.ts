/// <reference types="bun-types" />

import {describe, expect, mock, test} from "bun:test"

import "./bluetoothSdkTestMock"

// The real BgTimer drags react-native in; these tests inject their own wait.
mock.module("../../utils/timers", () => ({BgTimer: {setTimeout, clearTimeout}}))

const {PhoneCameraLightCoordinator, CAMERA_LIGHT_RETRY_MS} = await import("../PhoneCameraLightCoordinator")

/** A glasses side that records holds and releases; `away` makes a hold fail; `tick` fires the retry wait. */
function glasses() {
  const calls: string[] = []
  let away = false
  let tick: () => void = () => {}
  const waits: number[] = []
  const coordinator = new PhoneCameraLightCoordinator(
    async () => {
      calls.push("hold")
      if (away) throw new Error("not_delivered")
      return {requestId: "light", release: async () => void calls.push("release")}
    },
    (ms) => {
      waits.push(ms)
      return new Promise<void>((resolve) => (tick = resolve))
    },
  )
  return {
    coordinator,
    calls,
    waits,
    setAway: (value: boolean) => (away = value),
    tick: async () => {
      tick()
      for (let i = 0; i < 10; i++) await Promise.resolve()
    },
  }
}

describe("PhoneCameraLightCoordinator", () => {
  test("one glasses hold while any miniapp holds the light", async () => {
    const {coordinator, calls} = glasses()
    await coordinator.hold("docs", "a")
    await coordinator.hold("other", "b")
    await coordinator.hold("docs", "c")
    expect(calls).toEqual(["hold"])

    await coordinator.release("docs", "a")
    await coordinator.releaseForApp("docs")
    expect(calls).toEqual(["hold"])

    await coordinator.release("other", "b")
    expect(calls).toEqual(["hold", "release"])
    expect(coordinator.held).toBe(false)
  })

  test("a miniapp that stops ends its holds", async () => {
    const {coordinator, calls} = glasses()
    await coordinator.hold("docs", "a")
    await coordinator.hold("docs", "b")
    await coordinator.releaseForApp("docs")
    expect(calls).toEqual(["hold", "release"])
  })

  test("unknown releases change nothing", async () => {
    const {coordinator, calls} = glasses()
    await coordinator.release("docs", "nope")
    await coordinator.releaseForApp("docs")
    await coordinator.hold("docs", "a")
    await coordinator.release("docs", "nope")
    expect(calls).toEqual(["hold"])
  })

  test("a hold the glasses didn't get is sent again until they do, unless it ended meanwhile", async () => {
    const {coordinator, calls, waits, setAway, tick} = glasses()
    setAway(true)
    await coordinator.hold("docs", "a")
    expect(calls).toEqual(["hold"])
    expect(waits).toEqual([CAMERA_LIGHT_RETRY_MS])

    await tick()
    expect(calls).toEqual(["hold", "hold"])

    setAway(false)
    await tick()
    expect(calls).toEqual(["hold", "hold", "hold"])
    await coordinator.release("docs", "a")
    expect(calls.at(-1)).toBe("release")

    setAway(true)
    await coordinator.hold("docs", "b")
    await coordinator.release("docs", "b")
    await tick()
    expect(calls.filter((call) => call === "hold").length).toBe(4)
  })
})
