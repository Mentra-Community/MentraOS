import {
  besNotVerifiedMessage,
  watchBesVersionAfterRestart,
} from "../../modules/engine/src/services/besVersionAfterRestart"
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
    expect(besNotVerifiedMessage(reports.reported(), "3.6.0.437")).toBe(
      "BES update not confirmed: the glasses haven't reported their BES version since it restarted (expected 3.6.0.437)",
    )
    reports.stop()
  })

  it("is none before the restart, even once the link is back with the cached version", () => {
    const reports = watchBesVersionAfterRestart()
    useGlassesStore.getState().setGlassesInfo({connection: disconnected})
    useGlassesStore.getState().setGlassesInfo({connection: connected})
    expect(reports.reported()).toBeNull()
    reports.stop()
  })

  it("is what the glasses report after the next session cleared the cache", () => {
    const reports = watchBesVersionAfterRestart()
    useGlassesStore.getState().setGlassesInfo({connection: disconnected})
    useGlassesStore.getState().setGlassesInfo({connection: connected, besFirmwareVersion: ""})
    useGlassesStore.getState().setGlassesInfo({besFirmwareVersion: "3.6.0.425"})
    expect(reports.reported()).toBe("3.6.0.425")
    expect(besNotVerifiedMessage(reports.reported(), "3.6.0.437")).toBe(
      "BES update did not take: the glasses report 3.6.0.425, expected 3.6.0.437",
    )
    reports.stop()
  })
})
