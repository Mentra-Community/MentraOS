/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, jest, test} from "bun:test"
import type {OtaStatus} from "@mentra/bluetooth-sdk"

import {
  type Live2AsgRequestType,
  type Live2AsgStep,
  LINK_RESTARTS,
  planLive2AsgStep,
  runLive2AsgStep,
  STREAM_RANGE_BYTES,
  STREAM_RESUMES,
} from "../live2AsgUpdate"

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

/**
 * Glasses serving install, state and reboot as the ASG client does. A system streams:
 * update_engine reads the package in order, asking for the next byte until it has them all.
 * `dropAt` is where the link drops for longer than update_engine retries, once, or each time with
 * `dropEveryTime`.
 */
function glasses({
  installError,
  clientRestartsOn,
  engineError,
  loseFirstReboot,
  dropAt,
  dropEveryTime,
}: {
  installError?: string
  clientRestartsOn?: string
  engineError?: number
  loseFirstReboot?: boolean
  dropAt?: number
  dropEveryTime?: boolean
} = {}) {
  const g = {
    asg: 306000255 as unknown,
    system: "306000259",
    engine: {status: 0, progress: 0, last_error: 0},
    slot: "_a",
    reboots: 0,
    up: true,
    requests: [] as Array<{type: Live2AsgRequestType; body: Record<string, unknown>}>,
    /** Requests that found the glasses down. */
    unanswered: 0,
    /** The next byte update_engine reads, while a system streams; null otherwise. */
    at: null as number | null,
    /** The ranges the phone sent. */
    ranges: [] as Array<[number, number]>,
    installs: 0,
    progress: null as ((progress: Record<string, unknown>) => void) | null,
    /** update_engine stopped reading: the stream waits for the phone to ask again. */
    stopped: false,
  }
  /** The phone's range: what update_engine reads of it, in order. */
  const receive = (offset: number, length: number) => {
    g.ranges.push([offset, length])
    if (g.at === null || g.stopped || offset > g.at || offset + length <= g.at) return
    g.at = offset + length
    if (dropAt !== undefined && g.at >= dropAt && (dropEveryTime || g.installs === 1)) {
      g.stopped = true
      g.engine = {status: 0, progress: 0, last_error: 9}
      return
    }
    g.engine = {status: 3, progress: g.at / systemStep.size, last_error: 0}
    if (g.at < systemStep.size) {
      g.progress?.({need: g.at, length: systemStep.size - g.at})
      return
    }
    g.at = null
    g.engine = {status: 4, progress: 0, last_error: 0}
    g.progress?.({status: 4, percent: 0})
    setTimeout(
      () => (g.engine = engineError ? {status: 0, progress: 0, last_error: engineError} : {status: 6, progress: 1, last_error: 0}),
      6_000,
    )
  }
  const down = (ms: number, then: () => void) => {
    g.up = false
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
      case "download":
        throw new Error("A streaming receiver never downloads by URL")
      case "state":
        return {
          asg: g.asg,
          system: g.system,
          slot: g.slot,
          engine: {...g.engine},
          ...(g.at === null
            ? {}
            : {stream: {sha256: systemSha, ...(g.stopped ? {} : {need: g.at, length: systemStep.size - g.at})}}),
        }
      case "install": {
        if (installError) throw new GlassesError(installError)
        if (body.component === "client") {
          onProgress?.({need: 0, length: body.size})
          // The process restarts: no answer ever comes.
          setTimeout(() => down(5_000, () => (g.asg = clientRestartsOn ?? Number(clientStep.version))), 2_000)
          return new Promise(() => {})
        }
        expect(body).toEqual({sha256: systemSha, size: systemStep.size})
        g.installs++
        g.progress = onProgress ?? null
        // A system an earlier update staged stays staged until the payload's bytes come.
        if (g.engine.status !== 6) g.engine = {status: 0, progress: 0, last_error: 0}
        // update_engine resumes where it stopped.
        g.at ??= 0
        g.stopped = false
        onProgress?.({need: g.at, length: systemStep.size - g.at})
        // The ok comes once the system is staged: the state reads follow it.
        return new Promise(() => {})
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
  return {g, request, receive}
}

function run(
  request: Parameters<typeof runLive2AsgStep>[1]["request"],
  receive: (offset: number, length: number) => void = () => {},
) {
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
      sendRange: async (_step: Live2AsgStep, offset: number, length: number, onProgress: (sent: number) => void) => {
        order.push("sendRange")
        await new Promise((resolve) => setTimeout(resolve, 100))
        onProgress(length)
        receive(offset, length)
      },
      restartLink: async (_component: Live2AsgStep["component"]) => {
        order.push("restartLink")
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

test("the system runs first so its bundled client can take the next APK", () => {
  const manifest = {
    sw5100_apps: {
      "com.mentra.asg_client": {versionCode: 306000285, apkUrl: clientStep.url, sha256: clientSha, apkSize: 300},
    },
    sw5100_full_ota: {end_firmware: systemStep.version, url: systemStep.url, sha256: systemSha, size: systemStep.size},
  }
  const checked = (updates: string[]) =>
    ({
      manifestBody: JSON.stringify(manifest),
      updates,
      mtkPatch: {end_firmware: systemStep.version, url: systemStep.url},
    }) as unknown as Parameters<typeof planLive2AsgStep>[0]
  expect(planLive2AsgStep(checked(["mtk", "apk"]))).toEqual(systemStep)
  expect(planLive2AsgStep(checked(["mtk"]))).toEqual(systemStep)
})

describe("runLive2AsgStep", () => {
  test("the factory receiver must confirm the selected ZIP before install", async () => {
    const r = run(async (type) => (type === "state" ? {asg: 306000767} : {file: clientSha}))
    await expect(
      runLive2AsgStep(systemStep, {...r.run, prepare: async () => "http://phone/artifacts/" + systemSha}),
    ).rejects.toThrow("did not confirm the system ZIP")
    expect(r.order).toEqual(["state", "download"])
  })

  test("system: streams the package to update_engine by the glasses' ranges, then reboots into it", async () => {
    const {g, request, receive} = glasses()
    const r = run(request, receive)
    await settle(runLive2AsgStep(systemStep, r.run))

    expect(g.requests[0].type).toBe("state")
    expect(g.requests.filter((q) => q.type !== "state").map((q) => q.type)).toEqual(["install", "reboot"])
    // Nothing is downloaded to the glasses: the ranges run in order, each no larger than a range may be.
    expect(g.requests.map((q) => q.type)).not.toContain("download")
    expect(g.ranges[0]).toEqual([0, STREAM_RANGE_BYTES])
    for (let i = 1; i < g.ranges.length; i++) expect(g.ranges[i][0]).toBe(g.ranges[i - 1][0] + g.ranges[i - 1][1])
    expect(g.ranges.at(-1)![0] + g.ranges.at(-1)![1]).toBe(systemStep.size)
    // The phone's files are released once update_engine read them all, before the reboot.
    expect(r.order.indexOf("releaseSource")).toBeGreaterThan(r.order.lastIndexOf("sendRange"))
    expect(r.order.indexOf("releaseSource")).toBeLessThan(r.order.indexOf("reboot"))
    expect(g.unanswered).toBeGreaterThan(0)
    expect(g.system).toBe(systemStep.version)

    const downloads = r.published.filter((s) => s.phase === "download")
    expect(downloads[0]).toMatchObject({stepType: "mtk", stepPercent: 0})
    expect(downloads.some((s) => s.stepPercent === 50)).toBe(true)
    expect(downloads.at(-1)?.bytesDownloaded).toBe(systemStep.size)
    const bar = r.published.map((s) => s.overallPercent)
    // The step's bar: the transfer fills its first half, the install its second, never falling back.
    expect(bar).toEqual([...bar].sort((a, b) => a - b))
    expect(r.published.some((s) => s.phase === "install" && s.overallPercent >= 50)).toBe(true)
    expect(g.slot).toBe("_b")
    expect(r.published.at(-1)).toMatchObject({phase: "install", overallPercent: 100, status: "complete"})
  })

  test("system: a link down for longer than update_engine retries resumes where it stopped", async () => {
    const half = Math.floor(systemStep.size / 2)
    const {g, request, receive} = glasses({dropAt: half})
    const r = run(request, receive)
    await settle(runLive2AsgStep(systemStep, r.run))

    expect(g.installs).toBe(2)
    // After the drop the phone sends from where update_engine stopped, not from the start.
    const firstAfter = g.ranges.findIndex(([offset]) => offset >= half)
    expect(g.ranges.slice(firstAfter + 1).every(([offset]) => offset >= half)).toBe(true)
    expect(g.ranges.filter(([offset]) => offset === 0)).toHaveLength(1)
    expect(g.system).toBe(systemStep.version)
    expect(r.published.at(-1)).toMatchObject({status: "complete"})
  })

  test("system: a stream that keeps stopping fails after its resumes", async () => {
    const {g, request, receive} = glasses({dropAt: STREAM_RANGE_BYTES, dropEveryTime: true})
    await expect(settle(runLive2AsgStep(systemStep, run(request, receive).run))).rejects.toThrow("update_engine_error=9")
    expect(g.installs).toBe(STREAM_RESUMES + 1)
    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
  })

  /** Glasses whose reader waits on a dead connection after a cut: they drop the range sent again and ask for nothing. */
  function deafAfterCuts(cuts: number[], hearAgain = true) {
    const fake = glasses()
    let deaf = false
    const left = [...cuts]
    const r = run(
      async (type, body, timeoutMs, onProgress) => {
        const answer = await fake.request(type, body, timeoutMs, onProgress)
        if (deaf && type === "state") answer.stream = {sha256: systemSha}
        return answer
      },
      (offset, length) => {
        if (deaf) return
        if (left.length && offset >= left[0]) {
          left.shift()
          deaf = true
          return
        }
        fake.receive(offset, length)
      },
    )
    r.run.restartLink = async () => {
      r.order.push("restartLink")
      if (hearAgain) deaf = false
    }
    return {g: fake.g, r}
  }

  test("system: glasses that ask for nothing after a cut go on once the link restarts, for every cut", async () => {
    const {g, r} = deafAfterCuts([2 * STREAM_RANGE_BYTES, 10 * STREAM_RANGE_BYTES])
    const started = Date.now()
    await settle(runLive2AsgStep(systemStep, r.run))
    expect(r.order.filter((o) => o === "restartLink")).toHaveLength(2)
    // One install: update_engine went on reading, from where it was.
    expect(g.installs).toBe(1)
    expect(g.ranges.filter(([offset]) => offset === 0)).toHaveLength(1)
    expect(g.system).toBe(systemStep.version)
    expect(Date.now() - started).toBeLessThan(3 * 60_000)
  })

  test("system: a stream that stays silent fails after its link restarts", async () => {
    const {g, r} = deafAfterCuts([STREAM_RANGE_BYTES], false)
    await expect(settle(runLive2AsgStep(systemStep, r.run))).rejects.toThrow("stopped reaching the glasses")
    expect(r.order.filter((o) => o === "restartLink")).toHaveLength(LINK_RESTARTS)
    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
  })

  test("system: a range still waiting for the network is no reason to restart the link", async () => {
    const {g, request, receive} = glasses()
    const r = run(request, receive)
    const send = r.run.sendRange
    let waited = false
    r.run.sendRange = async (step, offset, length, onProgress) => {
      if (offset > 0 && !waited) {
        waited = true
        await new Promise((resolve) => setTimeout(resolve, 100_000))
      }
      return send(step, offset, length, onProgress)
    }
    await settle(runLive2AsgStep(systemStep, r.run))
    expect(r.order).not.toContain("restartLink")
    expect(g.system).toBe(systemStep.version)
  })

  test("system: asks again, a bounded number of times, when the glasses gave up waiting for bytes", async () => {
    const {g, request} = glasses({installError: "apply_refused: stream_stalled"})
    const r = run(request)
    await expect(settle(runLive2AsgStep(systemStep, r.run))).rejects.toThrow("apply_refused: stream_stalled")
    expect(r.order.filter((o) => o === "restartLink")).toHaveLength(LINK_RESTARTS)
    expect(g.requests.filter((q) => q.type === "install")).toHaveLength(LINK_RESTARTS + 1)
  })

  test("client: glasses that dropped the last range get it once the link restarts", async () => {
    const {g, request} = glasses()
    let deaf = true
    let progress: ((p: Record<string, unknown>) => void) | undefined
    const r = run(
      async (type, body, timeoutMs, onProgress) => {
        if (type === "install") {
          progress = onProgress
          onProgress?.({need: 0, length: clientStep.size})
          return new Promise(() => {})
        }
        return request(type, body, timeoutMs, onProgress)
      },
      () => {
        if (!deaf) g.asg = Number(clientStep.version)
      },
    )
    r.run.restartLink = async () => {
      r.order.push("restartLink")
      deaf = false
      progress?.({need: 0, length: clientStep.size})
    }
    await settle(runLive2AsgStep(clientStep, r.run))
    expect(r.order.filter((o) => o === "restartLink")).toHaveLength(1)
    expect(r.published.at(-1)).toMatchObject({stepType: "apk", status: "complete"})
  })

  test("client: bytes sent again after a cut don't begin the install before the last range", async () => {
    const size = 3 * STREAM_RANGE_BYTES
    const step = {...clientStep, size}
    const {g, request} = glasses()
    let progress: ((p: Record<string, unknown>) => void) | undefined
    let at = 0
    let lost = 2
    const need = () => progress?.({need: at, length: size - at})
    const r = run(
      async (type, body, timeoutMs, onProgress) => {
        if (type !== "install") return request(type, body, timeoutMs, onProgress)
        progress = onProgress
        need()
        return new Promise(() => {})
      },
      (offset, length) => {
        // The second range is sent whole and lost, twice.
        if (offset === STREAM_RANGE_BYTES && lost-- > 0) {
          setTimeout(need, 1_000)
          throw new GlassesError("unreachable")
        }
        const installing = r.published.some((status) => status.phase === "install")
        expect(installing).toBe(false)
        at = offset + length
        if (at < size) setTimeout(need, 0)
        else setTimeout(() => (g.asg = Number(step.version)), 5_000)
      },
    )
    await settle(runLive2AsgStep(step, r.run))
    expect(at).toBe(size)
    expect(r.published.some((status) => status.phase === "install" && status.status === "in_progress")).toBe(true)
    expect(r.published.at(-1)).toMatchObject({stepType: "apk", status: "complete"})
  })

  test("client: installs with no answer and completes once the restarted client reports its version", async () => {
    const {g, request} = glasses()
    const r = run(request)
    await settle(runLive2AsgStep(clientStep, r.run))

    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
    expect(r.order).not.toContain("download")
    expect(r.order).toContain("sendRange")
    expect(g.requests.find((q) => q.type === "install")?.body).toEqual({component: "client", sha256: clientSha, size: clientStep.size})
    expect(g.asg).toBe(306000285)
    expect(r.published.at(-1)).toMatchObject({stepType: "apk", status: "complete"})
  })

  test("client: fails at once with the installer's reason when the glasses refuse the APK", async () => {
    const reason = "install_failed_7: INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected"
    const {g, request} = glasses({installError: reason})
    const started = Date.now()
    await expect(settle(runLive2AsgStep(clientStep, run(request).run))).rejects.toThrow(
      `The glasses couldn't install client ${clientStep.version}: ${reason}`,
    )
    // One state poll: not the 3 minutes a restart is given.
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
    expect(r.published).toEqual([expect.objectContaining({overallPercent: 100, status: "complete"})])
  })

  test("system: fails with the glasses' code when they refuse the install", async () => {
    const {g, request} = glasses({installError: "apply_refused: vela_payload_missing"})
    const r = run(request)
    await expect(settle(runLive2AsgStep(systemStep, r.run))).rejects.toThrow("apply_refused: vela_payload_missing")
    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
  })

  test("system: one an earlier update staged and never booted is replaced by the step's own", async () => {
    const {g, request, receive} = glasses()
    // Another system waits for its reboot; the glasses drop it for the one the step installs.
    g.engine = {status: 6, progress: 1, last_error: 0}
    const r = run(request, receive)
    await settle(runLive2AsgStep(systemStep, r.run))
    expect(g.requests.filter((q) => q.type !== "state").map((q) => q.type)).toEqual(["install", "reboot"])
    // The earlier one's status 6 ended nothing: the whole package streamed before the reboot.
    expect(g.ranges.at(-1)![0] + g.ranges.at(-1)![1]).toBe(systemStep.size)
    expect(r.order.lastIndexOf("sendRange")).toBeLessThan(r.order.indexOf("reboot"))
    expect(g.system).toBe(systemStep.version)
    expect(r.published.at(-1)).toMatchObject({status: "complete"})
  })

  test("system: fails with update_engine's error while it applies", async () => {
    const {g, request, receive} = glasses({engineError: 20})
    const r = run(request, receive)
    await expect(settle(runLive2AsgStep(systemStep, r.run))).rejects.toThrow("update_engine_error=20")
    expect(g.requests.map((q) => q.type)).not.toContain("reboot")
  })

  test("system: asks again for a reboot the glasses never got", async () => {
    const {g, request, receive} = glasses({loseFirstReboot: true})
    const r = run(request, receive)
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
    const asked = r.order.length
    await settle(work)
    expect(r.order).toHaveLength(asked)
    expect(g.system).not.toBe(systemStep.version)
  })
})
