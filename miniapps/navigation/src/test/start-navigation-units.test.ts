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
