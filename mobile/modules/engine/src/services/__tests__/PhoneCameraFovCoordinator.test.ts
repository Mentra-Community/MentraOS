/// <reference types="bun-types" />

import {beforeEach, describe, expect, mock, spyOn, test} from "bun:test"

import {
  releaseCameraFovOverride,
  resetAudioTestMocks,
  restoreLegacyCameraFov,
  setCameraFovOverride,
  setLegacyCameraFov,
} from "./audioTestMocks"

// The real glasses store drags react-native, which bun can't parse.
let glassesState = {connection: {state: "connected"}}
mock.module("../../stores/glasses", () => ({useGlassesStore: {getState: () => glassesState}}))
mock.module("../GlassesReadiness", () => ({
  isGlassesConnected: (connection: {state?: string} | undefined) => connection?.state === "connected",
}))

const {PhoneCameraFovCoordinator} = await import("../PhoneCameraFovCoordinator")

function setGlassesConnected(connected: boolean) {
  glassesState = {connection: {state: connected ? "connected" : "disconnected"}}
}

beforeEach(() => {
  resetAudioTestMocks()
  setGlassesConnected(true)
})

describe("PhoneCameraFovCoordinator", () => {
  test("a crop set while the glasses are disconnected is sent on connect, never as a legacy restart", async () => {
    setGlassesConnected(false)
    const coordinator = new PhoneCameraFovCoordinator(0)
    const result = await coordinator.setOverride("com.docs", {fov: 102, roiPosition: "center"})
    expect(result).toMatchObject({fov: 102, roiPosition: "center"})
    expect(setCameraFovOverride).not.toHaveBeenCalled()
    expect(setLegacyCameraFov).not.toHaveBeenCalled()

    setGlassesConnected(true)
    await coordinator.reapplyEffectiveOverride()
    expect(setCameraFovOverride).toHaveBeenCalledWith(expect.objectContaining({fov: 102, roiPosition: "center"}))
    expect(setLegacyCameraFov).not.toHaveBeenCalled()
    expect(coordinator.getDiagnosticSnapshot()).toMatchObject({legacyMode: false})
  })

  test("waits for capture teardown and reserves cleanup ahead of a respawn's new crop", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 82})
    let finishCleanup!: () => void
    const cameraCleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve
    })
    const release = coordinator.releaseForApp("com.a", cameraCleanup)
    const respawn = coordinator.setOverride("com.a", {fov: 102})
    await Promise.resolve()
    expect(releaseCameraFovOverride).not.toHaveBeenCalled()
    expect(setCameraFovOverride).toHaveBeenCalledTimes(1)

    finishCleanup()
    await Promise.all([release, respawn])

    expect(releaseCameraFovOverride).toHaveBeenCalledTimes(1)
    expect(coordinator.getDiagnosticSnapshot().owners).toMatchObject([{packageName: "com.a", fov: 102}])
    await coordinator.releaseForApp("com.a")
  })

  test("failed release cancels renewal, rejects an already queued renewal, and retries release on reconnect", async () => {
    const timerSpy = spyOn(globalThis, "setTimeout")
    const clearSpy = spyOn(globalThis, "clearTimeout")
    const coordinator = new PhoneCameraFovCoordinator()
    try {
      await coordinator.setOverride("com.closed", {fov: 82})
      const renewal = timerSpy.mock.calls.at(-1)![0] as () => void
      releaseCameraFovOverride.mockRejectedValueOnce(new Error("camera_busy"))

      await expect(coordinator.releaseForApp("com.closed")).rejects.toThrow("camera_busy")
      expect(clearSpy).toHaveBeenCalled()
      setCameraFovOverride.mockClear()
      // Model a timer callback already queued before clearTimeout took effect.
      renewal()
      await coordinator.reapplyEffectiveOverride()

      expect(setCameraFovOverride).not.toHaveBeenCalled()
      expect(releaseCameraFovOverride).toHaveBeenCalledTimes(2)
      expect(coordinator.getDiagnosticSnapshot().owners).toEqual([])
    } finally {
      timerSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })

  test("reconnect retries restoring the previous owner instead of renewing a departed owner", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.live", {fov: 82})
    await coordinator.setOverride("com.closed", {fov: 102})
    setCameraFovOverride.mockRejectedValueOnce(new Error("camera_busy"))
    await expect(coordinator.releaseForApp("com.closed")).rejects.toThrow("camera_busy")
    setCameraFovOverride.mockClear()

    await coordinator.reapplyEffectiveOverride()

    expect(setCameraFovOverride).toHaveBeenCalledTimes(1)
    expect(setCameraFovOverride.mock.calls[0]![0]).toMatchObject({fov: 82})
    await coordinator.releaseForApp("com.live")
  })

  test("uses last-writer-wins and restores the previous live miniapp override", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 82, roiPosition: "bottom"})
    const aLease = (setCameraFovOverride.mock.calls[0]![0] as {leaseId: string}).leaseId

    await coordinator.setOverride("com.b", {preset: "wide"})
    const bLease = (setCameraFovOverride.mock.calls[1]![0] as {leaseId: string}).leaseId
    expect(bLease).not.toBe(aLease)

    await coordinator.releaseForApp("com.b")
    expect(setCameraFovOverride.mock.calls[2]![0]).toMatchObject({
      leaseId: aLease,
      fov: 82,
      roiPosition: "bottom",
    })
    expect(releaseCameraFovOverride).not.toHaveBeenCalled()
    await coordinator.releaseForApp("com.a")
  })

  test("releasing the final owner asks ASG to restore its persistent base", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {preset: "standard"})
    const leaseId = (setCameraFovOverride.mock.calls[0]![0] as {leaseId: string}).leaseId

    await coordinator.releaseForApp("com.a")
    expect(releaseCameraFovOverride).toHaveBeenCalledWith(leaseId)
  })

  test("releasing a non-effective owner does not disturb the active hardware lease", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 90})
    await coordinator.setOverride("com.b", {fov: 100})
    setCameraFovOverride.mockClear()

    await coordinator.releaseForApp("com.a")
    expect(setCameraFovOverride).not.toHaveBeenCalled()
    expect(releaseCameraFovOverride).not.toHaveBeenCalled()
    await coordinator.releaseForApp("com.b")
  })

  test("resolves a miniapp's FOV only with the Bluetooth SDK's camera-ready result", async () => {
    // The Bluetooth SDK resolves setCameraFovOverride on the glasses' ready ack: FOV set and the
    // restarted camera accepting photos. The miniapp's setFov is that same promise, nothing earlier.
    let ready!: (result: Record<string, unknown>) => void
    setCameraFovOverride.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => (ready = resolve)) as never,
    )
    const coordinator = new PhoneCameraFovCoordinator()
    let resolved = false
    const set = coordinator.setOverride("com.a", {fov: 102}).then((result) => {
      resolved = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(setCameraFovOverride).toHaveBeenCalledTimes(1)
    expect(resolved).toBe(false)

    ready({requestId: "ack-ready", fov: 102, roiPosition: "center", timestamp: 2})
    await expect(set).resolves.toMatchObject({requestId: "ack-ready", fov: 102})
    await coordinator.releaseForApp("com.a")
  })

  test("serializes concurrent HAL-changing requests", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await Promise.all([coordinator.setOverride("com.a", {fov: 82}), coordinator.setOverride("com.b", {fov: 102})])
    expect(setCameraFovOverride.mock.calls.map((call) => (call[0] as {fov: number}).fov)).toEqual([82, 102])
    await coordinator.releaseForApp("com.b")
    await coordinator.releaseForApp("com.a")
  })

  test("reuses a package lease when that miniapp changes its crop", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 82})
    await coordinator.setOverride("com.a", {fov: 102, roiPosition: "top"})

    const firstLease = (setCameraFovOverride.mock.calls[0]![0] as {leaseId: string}).leaseId
    expect(setCameraFovOverride.mock.calls[1]![0]).toMatchObject({
      leaseId: firstLease,
      fov: 102,
      roiPosition: "top",
    })
    await coordinator.releaseForApp("com.a")
  })

  test("retains the effective owner when restoring a previous override fails", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 82})
    await coordinator.setOverride("com.b", {fov: 102})
    const bLease = (setCameraFovOverride.mock.calls[1]![0] as {leaseId: string}).leaseId
    setCameraFovOverride.mockRejectedValueOnce(new Error("glasses disconnected"))

    await expect(coordinator.releaseForApp("com.b")).rejects.toThrow("glasses disconnected")
    await coordinator.releaseForApp("com.b")

    expect(setCameraFovOverride.mock.calls[3]![0]).toMatchObject({fov: 82})
    expect(releaseCameraFovOverride).not.toHaveBeenCalledWith(bLease)
    await coordinator.releaseForApp("com.a")
  })

  test("retains the final owner when restoring the persistent base fails", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 82})
    const leaseId = (setCameraFovOverride.mock.calls[0]![0] as {leaseId: string}).leaseId
    releaseCameraFovOverride.mockRejectedValueOnce(new Error("glasses disconnected"))

    await expect(coordinator.releaseForApp("com.a")).rejects.toThrow("glasses disconnected")
    await coordinator.releaseForApp("com.a")

    expect(releaseCameraFovOverride.mock.calls).toEqual([[leaseId], [leaseId]])
  })

  test("falls back to the acknowledgement-free staging command when override support is unavailable", async () => {
    setCameraFovOverride.mockRejectedValueOnce(new Error("timed out waiting for glasses response"))
    const coordinator = new PhoneCameraFovCoordinator(0)

    await expect(coordinator.setOverride("com.a", {fov: 62, roiPosition: "center"})).resolves.toMatchObject({
      fov: 62,
      roiPosition: "center",
    })
    expect(setLegacyCameraFov).toHaveBeenCalledWith({fov: 62, roiPosition: "center"})

    await coordinator.setOverride("com.a", {fov: 82})
    expect(setCameraFovOverride).toHaveBeenCalledTimes(1)
    expect(setLegacyCameraFov).toHaveBeenCalledTimes(2)

    await coordinator.releaseForApp("com.a")
    expect(restoreLegacyCameraFov).toHaveBeenCalledTimes(1)

    // A completed ownership cycle probes the modern lease path again, allowing
    // recovery after a transient timeout or a glasses reconnect/upgrade.
    await coordinator.setOverride("com.a", {fov: 102})
    expect(setCameraFovOverride).toHaveBeenCalledTimes(2)
    await coordinator.releaseForApp("com.a")
  })

  test("does not latch legacy mode when the fallback itself fails", async () => {
    setCameraFovOverride.mockRejectedValueOnce(new Error("timed out waiting for glasses response"))
    setLegacyCameraFov.mockRejectedValueOnce(new Error("not_connected"))
    const coordinator = new PhoneCameraFovCoordinator(0)

    await expect(coordinator.setOverride("com.a", {fov: 62})).rejects.toThrow("not_connected")
    await coordinator.setOverride("com.a", {fov: 82})

    expect(setCameraFovOverride).toHaveBeenCalledTimes(2)
    expect(setLegacyCameraFov).toHaveBeenCalledTimes(1)
    await coordinator.releaseForApp("com.a")
  })

  test("re-applies the effective override with its full geometry", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.mentra.call", {fov: 102, roiPosition: "bottom"})
    const leaseId = (setCameraFovOverride.mock.calls[0]![0] as {leaseId: string}).leaseId
    setCameraFovOverride.mockClear()

    await coordinator.reapplyEffectiveOverride()

    // The scalar alone would leave the ROI wherever the on-connect push put it.
    expect(setCameraFovOverride).toHaveBeenCalledTimes(1)
    expect(setCameraFovOverride.mock.calls[0]![0]).toMatchObject({
      leaseId,
      fov: 102,
      roiPosition: "bottom",
    })
    await coordinator.releaseForApp("com.mentra.call")
  })

  test("a re-apply queued behind a newer lease sends the newer lease", async () => {
    const coordinator = new PhoneCameraFovCoordinator()
    await coordinator.setOverride("com.a", {fov: 82, roiPosition: "center"})
    setCameraFovOverride.mockClear()

    // Both queued at once: the re-apply must recompute the effective lease
    // inside the queue rather than use whatever was effective when it was called.
    const reapply = coordinator.reapplyEffectiveOverride()
    const newer = coordinator.setOverride("com.b", {fov: 102, roiPosition: "bottom"})
    await Promise.all([reapply, newer])

    expect(setCameraFovOverride.mock.calls.at(-1)![0]).toMatchObject({fov: 102, roiPosition: "bottom"})
    setCameraFovOverride.mockClear()
    await coordinator.reapplyEffectiveOverride()
    expect(setCameraFovOverride.mock.calls[0]![0]).toMatchObject({fov: 102, roiPosition: "bottom"})
    await coordinator.releaseForApp("com.b")
    await coordinator.releaseForApp("com.a")
  })

  test("re-apply is a no-op with no lease and in legacy mode", async () => {
    const coordinator = new PhoneCameraFovCoordinator(0)
    await coordinator.reapplyEffectiveOverride()
    expect(setCameraFovOverride).not.toHaveBeenCalled()

    setCameraFovOverride.mockRejectedValueOnce(new Error("timed out waiting for glasses response"))
    await coordinator.setOverride("com.a", {fov: 62})
    setCameraFovOverride.mockClear()
    setLegacyCameraFov.mockClear()

    // Legacy commands restart the camera HAL; far too costly per reconnect.
    await coordinator.reapplyEffectiveOverride()
    expect(setCameraFovOverride).not.toHaveBeenCalled()
    expect(setLegacyCameraFov).not.toHaveBeenCalled()
    await coordinator.releaseForApp("com.a")
  })

  test("does not treat a generic native rejection as legacy compatibility", async () => {
    setCameraFovOverride.mockRejectedValueOnce(new Error("native request has been rejected: camera busy"))
    const coordinator = new PhoneCameraFovCoordinator(0)

    await expect(coordinator.setOverride("com.a", {fov: 62})).rejects.toThrow("camera busy")

    expect(setLegacyCameraFov).not.toHaveBeenCalled()
  })
})
