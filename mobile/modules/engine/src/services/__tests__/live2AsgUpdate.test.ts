/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, jest, test} from "bun:test"
import type {OtaStatus} from "@mentra/bluetooth-sdk"

import {GLASSES_SPARE_BYTES, type Live2AsgRequestType, type Live2AsgStep, runLive2AsgStep} from "../live2AsgUpdate"
import {OtaCopyError} from "../OtaErrorMapping"

const systemSha = "a".repeat(64)
const clientSha = "b".repeat(64)
const systemStep: Live2AsgStep = {
  component: "system",
  version: "306000267",
  sha256: systemSha,
  size: 900_000_000,
  url: "https://cdn/system.zip",
}
const clientStep: Live2AsgStep = {
  component: "client",
  version: "306000285",
  sha256: clientSha,
  size: 300,
  url: "https://cdn/asg.apk",
}

class GlassesError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Glasses serving download, install, state and reboot as the ASG client does. */
function glasses({
  installError,
  clientRestartsOn,
  engineError,
  loseFirstReboot,
  freeBytes,
}: {installError?: string; clientRestartsOn?: string; engineError?: number; loseFirstReboot?: boolean; freeBytes?: number} = {}) {
  const g = {
    asg: 306000255 as unknown,
    system: "306000259",
    engine: {status: 0, progress: 0, last_error: 0},
    slot: "_a",
    reboots: 0,
    files: [] as string[],
    up: true,
    requests: [] as Array<{type: Live2AsgRequestType; body: Record<string, unknown>}>,
    /** Requests that found the glasses down. */
    unanswered: 0,
  }
  const down = (ms: number, then: () => void) => {
    g.up = false
    g.files = []
    setTimeout(() => {
      then()
      g.up = true
    }, ms)
  }
  const request = async (
    type: Live2AsgRequestType,
    body: Record<string, unknown>,
    _timeoutMs: number,
    onProgress?: (progress: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown>> => {
    g.requests.push({type, body})
    if (!g.up) {
      g.unanswered++
      throw new GlassesError("unreachable")
    }
    switch (type) {
      case "state":
        return {
          asg: g.asg,
          system: g.system,
          slot: g.slot,
          engine: {...g.engine},
          files: [...g.files],
          ...(freeBytes === undefined ? {} : {free_bytes: freeBytes}),
        }
      case "download":
        onProgress?.({bytes: (body.size as number) / 2})
        await new Promise((resolve) => setTimeout(resolve, 10_000))
        g.files.push(body.sha256 as string)
        return {file: body.sha256}
      case "install": {
        if (!g.files.includes(body.file as string)) throw new GlassesError("no_file")
        if (installError) throw new GlassesError(installError)
        if (body.file === clientSha) {
          // The process restarts: no answer ever comes.
          setTimeout(() => down(5_000, () => (g.asg = clientRestartsOn ?? Number(clientStep.version))), 2_000)
          return new Promise(() => {})
        }
        onProgress?.({percent: 10})
        g.engine = {status: 3, progress: 0, last_error: 0}
        setTimeout(() => (g.engine = {status: 3, progress: 0.5, last_error: 0}), 6_000)
        setTimeout(
          () => (g.engine = engineError ? {status: 0, progress: 0, last_error: engineError} : {status: 6, progress: 1, last_error: 0}),
          12_000,
        )
        return {}
      }
      case "reboot":
        // A reboot whose request never reached the glasses.
        if (loseFirstReboot && g.reboots++ === 0) return {}
        setTimeout(
          () =>
            down(30_000, () => {
              if (g.engine.status === 6) {
                g.system = systemStep.version
                g.slot = "_b"
              }
              g.engine = {status: 0, progress: 0, last_error: 0}
            }),
          0,
        )
        return {}
    }
  }
  return {g, request}
}

function run(request: Parameters<typeof runLive2AsgStep>[1]["request"]) {
  const published: OtaStatus[] = []
  const order: string[] = []
  return {
    published,
    order,
    run: {
      request: (async (type, body, timeoutMs, onProgress) => {
        order.push(type)
        return request(type, body, timeoutMs, onProgress)
      }) as typeof request,
      sourceUrl: async (step: Live2AsgStep) => {
        order.push("sourceUrl")
        return `http://192.168.43.9:8791/artifacts/${step.sha256}`
      },
      releaseSource: async () => {
        order.push("releaseSource")
      },
      publish: (status: OtaStatus) => published.push(status),
      isCurrent: () => true,
    },
  }
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

/** Runs `work` on fake time, `stepMs` at a time, until it settles or `maxMs` passes. */
async function settle<T>(work: Promise<T>, maxMs = 15 * 60_000, stepMs = 500): Promise<T> {
  let done = false
  const settled = work.then(
    (value) => {
      done = true
      return value
    },
    (error: unknown) => {
      done = true
      throw error
    },
  )
  settled.catch(() => {})
  for (let elapsed = 0; elapsed < maxMs && !done; elapsed += stepMs) {
    jest.advanceTimersByTime(stepMs)
    await flush()
  }
  return settled
}

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
})

describe("runLive2AsgStep", () => {
  test("glasses without room for the image are told how much to free, before anything is downloaded", async () => {
    const {g, request} = glasses({freeBytes: systemStep.size - 50 * 1024 * 1024})
    const failure = await settle(runLive2AsgStep(systemStep, run(request).run)).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(OtaCopyError)
    expect(failure).toMatchObject({copyKey: "ota:errorGlassesStorage", copyValues: {mb: "150"}, code: "insufficient_storage"})
    expect((failure as Error).message).toBe(
      "Your glasses need 150 MB more free space for this update. Delete photos or videos from them, then try again.",
    )
    expect(g.requests.map((q) => q.type)).toEqual(["state"])
  })

  test("glasses with room for the image and its spare download it", async () => {
    const {g, request} = glasses({freeBytes: systemStep.size + GLASSES_SPARE_BYTES})
    await settle(runLive2AsgStep(systemStep, run(request).run))
    expect(g.system).toBe(systemStep.version)
  })

  test("system: downloads, installs, follows the engine to its reboot, and completes on the new system", async () => {
    const {g, request} = glasses()
    const r = run(request)
    await settle(runLive2AsgStep(systemStep, r.run))

    expect(g.requests[0].type).toBe("state")
    expect(g.requests.filter((q) => q.type !== "state").map((q) => q.type)).toEqual(["download", "install", "reboot"])
    expect(g.requests.at(-1)?.type).toBe("state")
    expect(g.requests.find((q) => q.type === "download")?.body).toEqual({
      url: `http://192.168.43.9:8791/artifacts/${systemSha}`,
      size: systemStep.size,
      sha256: systemSha,
    })
    expect(g.requests.find((q) => q.type === "install")?.body).toEqual({file: systemSha})
    // The phone's files are released once the glasses hold the image, before the install.
    expect(r.order.indexOf("releaseSource")).toBeGreaterThan(r.order.indexOf("download"))
    expect(r.order.indexOf("releaseSource")).toBeLessThan(r.order.indexOf("install"))
    // The glasses were away after the reboot, and the run waited them out.
    expect(g.unanswered).toBeGreaterThan(0)
    expect(g.system).toBe(systemStep.version)

    const downloads = r.published.filter((s) => s.phase === "download")
    expect(downloads.map((s) => s.stepPercent)).toEqual([0, 50, 100])
    // The step's bar: the transfer fills its first half, the install its second, never falling back.
    expect(downloads.map((s) => s.overallPercent)).toEqual([0, 25, 50])
    expect(downloads[1]).toMatchObject({stepType: "mtk", bytesDownloaded: systemStep.size / 2})
    const installs = r.published.filter((s) => s.phase === "install").map((s) => s.stepPercent)
    // From the install's own progress, then from the engine's.
    expect(installs).toContain(10)
    expect(installs).toContain(50)
    const bar = r.published.map((s) => s.overallPercent)
    expect(bar).toEqual([...bar].sort((a, b) => a - b))
    expect(g.slot).toBe("_b")
    expect(r.published.at(-1)).toMatchObject({phase: "install", overallPercent: 100, status: "complete"})
  })

  test("client: installs with no answer and completes once the restarted client reports its version", async () => {
    const {g, request} = glasses()
    const r = run(request)
    await settle(runLive2AsgStep(clientStep, r.run))

    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
    expect(g.requests.find((q) => q.type === "install")?.body).toEqual({file: clientSha})
    expect(g.asg).toBe(306000285)
    expect(r.published.at(-1)).toMatchObject({stepType: "apk", status: "complete"})
  })

  test("client: fails at once with the installer's reason when the glasses refuse the APK", async () => {
    const reason = "install_failed_7: INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected"
    const {g, request} = glasses({installError: reason})
    const started = Date.now()
    await expect(settle(runLive2AsgStep(clientStep, run(request).run))).rejects.toThrow(
      `The glasses refused client ${clientStep.version}: ${reason}`,
    )
    // The 10 s download, then one state poll: not the 3 minutes a restart is given.
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(g.asg).toBe(306000255)
  })

  test("client: fails when the client restarts on another version", async () => {
    const {request} = glasses({clientRestartsOn: "306000270"})
    const r = run(request)
    await expect(settle(runLive2AsgStep(clientStep, r.run))).rejects.toThrow("The glasses still run client 306000270")
  })

  test("already current: completes on the first state read", async () => {
    const {g, request} = glasses()
    g.system = systemStep.version
    const r = run(request)
    await settle(runLive2AsgStep(systemStep, r.run))

    expect(g.requests.map((q) => q.type)).toEqual(["state"])
    expect(r.order).not.toContain("sourceUrl")
    expect(r.published).toEqual([expect.objectContaining({overallPercent: 100, status: "complete"})])
  })

  test("system: fails with the glasses' code when they refuse the install", async () => {
    const {g, request} = glasses({installError: "update_engine_error=7"})
    const r = run(request)
    await expect(settle(runLive2AsgStep(systemStep, r.run))).rejects.toThrow("update_engine_error=7")
    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
  })

  test("system: one an earlier update staged and never booted is replaced by the step's own", async () => {
    const {g, request} = glasses()
    // Another system waits for its reboot; the glasses drop it for the one the step installs.
    g.engine = {status: 6, progress: 1, last_error: 0}
    const r = run(request)
    await settle(runLive2AsgStep(systemStep, r.run))
    expect(g.requests.filter((q) => q.type !== "state").map((q) => q.type)).toEqual(["download", "install", "reboot"])
    expect(g.system).toBe(systemStep.version)
    expect(r.published.at(-1)).toMatchObject({status: "complete"})
  })

  test("system: fails with update_engine's error while it applies", async () => {
    const {g, request} = glasses({engineError: 20})
    const r = run(request)
    await expect(settle(runLive2AsgStep(systemStep, r.run))).rejects.toThrow("update_engine_error=20")
    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
  })

  test("system: asks again for a reboot the glasses never got", async () => {
    const {g, request} = glasses({loseFirstReboot: true})
    const r = run(request)
    await settle(runLive2AsgStep(systemStep, r.run))
    expect(g.requests.filter((q) => q.type === "reboot")).toHaveLength(2)
    expect(r.published.at(-1)).toMatchObject({status: "complete"})
  })

  test("returns without asking more once the run is no longer current", async () => {
    const {g, request} = glasses()
    const r = run(request)
    let current = true
    r.run.isCurrent = () => current
    const work = runLive2AsgStep(systemStep, r.run)
    await flush()
    current = false
    await settle(work)
    expect(g.requests.map((q) => q.type)).not.toContain("install")
  })
})
