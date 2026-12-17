import {besNotVerified, watchBesVersionAfterRestart} from "../../modules/engine/src/services/besVersionAfterRestart"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"

const connected = {state: "connected", fullyBooted: true} as const
const disconnected = {state: "disconnected"} as const

describe("the BES version reported after a BES restart", () => {
  beforeEach(() => {
    useGlassesStore.getState().reset()
    useGlassesStore.getState().setGlassesInfo({connection: connected, besFirmwareVersion: "3.6.0.425"})
  })

  it("is none while the link the restart dropped is still down, whatever the store cached", () => {
    const reports = watchBesVersionAfterRestart()
    useGlassesStore.getState().setGlassesInfo({connection: disconnected})
    expect(reports.reported()).toBeNull()
    // A BES silent since its restart needs a power cycle.
    expect(besNotVerified(reports, "3.6.0.437")).toMatchObject({
      message: "Your glasses didn't come back after updating. Turn them off and on again, then tap Retry.",
      copyKey: "ota:errorBesDidNotComeBack",
    })
    reports.stop()
  })

  it("is none before the restart, even once the link is back with the cached version", () => {
    const reports = watchBesVersionAfterRestart()
    useGlassesStore.getState().setGlassesInfo({connection: disconnected})
    useGlassesStore.getState().setGlassesInfo({connection: connected})
    expect(reports.reported()).toBeNull()
    expect(besNotVerified(reports, "3.6.0.437")).toMatchObject({
      message: "BES update not confirmed: the BES hasn't reported its version since it restarted (expected 3.6.0.437)",
      copyKey: null,
    })
    reports.stop()
  })

  it("is what the BES reports after the link loss cleared the cache", () => {
    const reports = watchBesVersionAfterRestart()
    useGlassesStore.getState().setGlassesInfo({connection: disconnected, besFirmwareVersion: ""})
    useGlassesStore.getState().setGlassesInfo({connection: connected})
    // The BES's hello, as the next link starts.
    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: "3.6.0.425"})
    expect(reports.reported()).toBe("3.6.0.425")
    expect(besNotVerified(reports, "3.6.0.437")).toMatchObject({
      message: "BES update did not take: the glasses report 3.6.0.425, expected 3.6.0.437",
      copyKey: null,
    })
    reports.stop()
  })
})
