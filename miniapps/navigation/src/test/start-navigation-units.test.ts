import {describe, expect, mock, test} from "bun:test"

import {NavigationController} from "../background/NavigationController"
import type {UnitSystem} from "../shared/types"

// start_navigation by place name, when the trip then fails to start: the reason names the place's distance in the
// wearer's units. Built without the controller's device, network and UI managers.
type StartHarness = {
  startNavigationAction(params: Record<string, unknown>): Promise<{ok: boolean; error?: string}>
}

function failingStart(unitSystem: UnitSystem) {
  const controller: StartHarness = Object.create(NavigationController.prototype)
  Object.assign(controller, {
    unitSystem,
    navigation: {hasPermission: true},
    appendLog: () => {},
    resolveDestination: mock(async () => ({
      ok: true,
      place: {lat: 37.78, lng: -122.42, name: "Blue Bottle"},
      distanceM: 1609,
    })),
    beginTrip: mock(async () => ({ok: false, error: "no route"})),
  })
  return controller.startNavigationAction({query: "blue bottle", travel_mode: "walking"})
}

describe("start_navigation's failure names the distance in the wearer's units", () => {
  test("imperial", async () => {
    const res = await failingStart("imperial")
    expect(res.ok).toBe(false)
    expect(res.error).toBe("Couldn't start walking navigation to Blue Bottle, 1.0 mi away: no route.")
  })

  test("metric", async () => {
    const res = await failingStart("metric")
    expect(res.error).toBe("Couldn't start walking navigation to Blue Bottle, 1.6 km away: no route.")
  })
})

describe("start_navigation from Mentra AI (source assistant): no start line of Navigation's own", () => {
  const started = async (params: Record<string, unknown>) => {
    const beginTrip = mock(async (_opts: Record<string, unknown>) => ({ok: true}))
    const controller: StartHarness = Object.create(NavigationController.prototype)
    Object.assign(controller, {
      unitSystem: "metric",
      navigation: {hasPermission: true},
      appendLog: () => {},
      resolveDestination: mock(async () => ({
        ok: true,
        place: {lat: 37.78, lng: -122.42, name: "Blue Bottle"},
        distanceM: 300,
      })),
      beginTrip,
    })
    await controller.startNavigationAction(params)
    return beginTrip.mock.calls[0]![0]
  }

  test("assistant: quiet start", async () => {
    expect(await started({query: "blue bottle", source: "assistant"})).toMatchObject({quietStart: true})
  })

  test("its own UI or another caller: the start line plays", async () => {
    expect(await started({query: "blue bottle"})).toMatchObject({quietStart: false})
  })
})
