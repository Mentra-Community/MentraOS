/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"
import {readFileSync} from "node:fs"

import "./bluetoothSdkTestMock"
const {MeetingJoinError, meetingVideoProgress, pendingMeetingVideoProgress} = await import("../MeetingGlassesVideo")
import {awaitCleanupBarrier} from "../SoftapCleanupBarrier"

// Exercise the actual private host methods without loading the Expo app singleton and all
// its hardware services. Only the I/O boundaries are faked; reservation, retirement, and the
// resource-ownership checks come directly from LocalMiniappRuntime's implementation.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = [
  "ensureMeetingStateBridge",
  "leaveMeetingForApp",
  "dropMeetingSignIn",
  "joinGlassesVideoMeeting",
  "createMeetingAttempt",
  "checkpointMeetingAttempt",
  "runMeetingAttempt",
  "retireMeetingAttempt",
  "teardownMeetingAttempt",
  "emitMeetingProgress",
  "meetingRecoveryFields",
]
  .map((name) => {
    const start = source.search(new RegExp(`^  private (?:async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing runtime method ${name}`)
    const rest = source.slice(start)
    const end = rest.search(/^  }$/m)
    if (end < 0) throw new Error(`Missing end of runtime method ${name}`)
    return rest.slice(0, end + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  return {promise, resolve, reject}
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function fixture() {
  const cleanup = deferred()
  let acsLeaves = 0
  let preflights = 0
  const nativeLeaves: string[] = []
  let stateHandler: ((owner: string, state: Record<string, unknown>) => void) | undefined
  const native = {
    setPhotoPauseExpiredHandler() {},
    setStateHandler(handler: typeof stateHandler) {
      stateHandler = handler
    },
    async awaitDefaultNetworkAfterHotspot() {
      return {usable: true, detail: "cellular"}
    },
    async leaveIfOwner(packageName: string) {
      nativeLeaves.push(packageName)
    },
    async leaveAndAwait() {
      acsLeaves++
      if (acsLeaves === 1) await cleanup.promise
      return {completed: true}
    },
  }
  const permissions = {
    async check() {
      preflights++
      // End at the first I/O boundary: these tests verify that getting here is safely ordered.
      throw new Error("test preflight ended")
    },
  }
  const Host = new Function(
    "holdGlassesWifi",
    "softapTrace",
    "softapTraceFailure",
    "resetSoftapTrace",
    "MEETING_CLEANUP_STALL_LOG_MS",
    "MEETING_CLEANUP_NARRATE_AFTER_MS",
    "MeetingJoinError",
    "pendingMeetingVideoProgress",
    "meetingVideoProgress",
    "awaitCleanupBarrier",
    "acsMeetingService",
    "permissions",
    "PermissionFeatures",
    "MiniappResponseType",
    "console",
    `${compiled}; return Host`,
  )(
    async () => {
      throw new Error("the glasses Wi-Fi is not held in these tests")
    },
    () => {},
    () => {},
    () => {},
    10_000,
    0,
    MeetingJoinError,
    pendingMeetingVideoProgress,
    meetingVideoProgress,
    awaitCleanupBarrier,
    native,
    permissions,
    {LOCAL_WIFI: "wifi"},
    {MEETING_STATE: "meeting_state"},
    {log() {}, warn() {}},
  )
  const host = new Host()
  host.meetingCredentialRequests = new Map()
  host.meetingSignIns = new Map()
  const events: unknown[] = []
  host.sendToMiniapp = (owner: string, state: unknown) => events.push({owner, state})
  host.meetingAttemptSeq = 0
  host.meetingCleanupError = null
  host.narrateMeetingPreflight = () => {}
  const old = host.createMeetingAttempt("com.mentra.call")
  old.ownsResources = true
  old.body = Promise.resolve()
  host.meetingAttempt = old
  const join = () =>
    host.joinGlassesVideoMeeting("com.mentra.call", {}).then(
      () => "unexpected success",
      (error: Error) => error.message,
    )
  return {
    host,
    old,
    cleanup,
    join,
    nativeLeaves,
    events,
    emitNative: (state: string) => stateHandler?.("com.mentra.call", {state}),
    emitState: (state: Record<string, unknown>) => stateHandler?.("com.mentra.call", state),
    preflights: () => preflights,
    acsLeaves: () => acsLeaves,
  }
}

describe("meeting attempt lifecycle", () => {
  // A Teams calling policy ends the caller's call with 403/10323 about two seconds in, before the glasses' first frame.
  test("a call to a person that Teams ends unanswered before the first frame resolves with that end", async () => {
    const ended = {state: "disconnected", unanswered: "blocked", endReason: {code: 403, subcode: 10323}}
    const f = fixture()
    f.cleanup.resolve()
    f.host.ensureMeetingStateBridge()
    f.host.runMeetingAttempt = async (attempt: {placed: boolean}) => {
      attempt.placed = true
      // The service has already reset its own state to idle by the time the join fails.
      f.emitState(ended)
      throw new Error("Teams ended the call before glasses video reached it: disconnected (403/10323)")
    }
    expect(
      await f.host.joinGlassesVideoMeeting("com.mentra.call", {target: {kind: "teams-user", objectId: "oid"}}),
    ).toEqual(ended)
  })

  test("a failure before the call was placed, or in a meeting, still fails the join", async () => {
    const ended = {state: "disconnected", unanswered: "blocked"}
    for (const [placed, target] of [
      [false, {kind: "teams-user", objectId: "oid"}],
      [true, {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}],
    ] as const) {
      const f = fixture()
      f.cleanup.resolve()
      f.host.ensureMeetingStateBridge()
      f.host.runMeetingAttempt = async (attempt: {placed: boolean}) => {
        attempt.placed = placed
        f.emitState(ended)
        throw new Error("hotspot failed")
      }
      const result = await f.host.joinGlassesVideoMeeting("com.mentra.call", {target}).then(
        () => "unexpected success",
        (error: Error) => error.message,
      )
      expect(result).toBe("hotspot failed")
    }
  })

  test("a queued replacement does not receive the previous call's idle event", async () => {
    const f = fixture()
    f.host.ensureMeetingStateBridge()
    const next = f.host.createMeetingAttempt("com.mentra.call")
    f.host.meetingAttempt = next
    f.emitNative("idle")
    expect(f.events).toEqual([])
    next.ownsResources = true
    f.emitNative("connecting")
    expect(f.events).toEqual([{owner: "com.mentra.call", state: {type: "meeting_state", state: "connecting"}}])
  })

  test("closing the miniapp retires startup even before native ACS has an owner", async () => {
    const f = fixture()
    const closed = f.host.leaveMeetingForApp("com.mentra.call")
    expect(f.old.cancelled).toBe(true)
    expect(f.nativeLeaves).toEqual([])
    const retry = f.join()
    await tick()
    expect(f.preflights()).toBe(0)
    f.cleanup.resolve()
    await closed
    expect(await retry).toBe("test preflight ended")
    expect(f.preflights()).toBe(1)
  })

  test("closing a different miniapp does not retire the active hotspot owner", async () => {
    const f = fixture()
    await f.host.leaveMeetingForApp("com.mentra.other")
    expect(f.old.cancelled).toBe(false)
    expect(f.acsLeaves()).toBe(0)
    expect(f.nativeLeaves).toEqual(["com.mentra.other"])
  })

  test("a new join waits for an explicitly retiring call", async () => {
    const f = fixture()
    const leave = f.host.retireMeetingAttempt()
    const join = f.join()
    await tick()
    expect(f.preflights()).toBe(0)
    expect(f.acsLeaves()).toBe(1)
    f.cleanup.resolve()
    await leave
    expect(await join).toBe("test preflight ended")
    expect(f.preflights()).toBe(1)
  })

  test("finished teardown still waits for the previous native join body", async () => {
    const f = fixture()
    const body = deferred()
    f.old.body = body.promise
    const leave = f.host.retireMeetingAttempt()
    f.cleanup.resolve()
    await leave
    const join = f.join()
    await tick()
    expect(f.preflights()).toBe(0)
    body.resolve()
    expect(await join).toBe("test preflight ended")
  })

  test("multiple Starts and Cancel while cleanup is pending acquire no resources", async () => {
    const f = fixture()
    const leave = f.host.retireMeetingAttempt()
    const second = f.join()
    const third = f.join()
    await f.host.retireMeetingAttempt()
    await tick()
    expect(f.preflights()).toBe(0)
    expect(f.acsLeaves()).toBe(1)
    f.cleanup.resolve()
    await leave
    expect(await second).toContain("cancelled")
    expect(await third).toContain("cancelled")
    await tick()
    expect(f.preflights()).toBe(0)
    expect(f.acsLeaves()).toBe(1)
    expect(f.host.meetingAttempt).toBeNull()
  })

  test("only the latest queued Start proceeds after the previous cleanup", async () => {
    const f = fixture()
    const leave = f.host.retireMeetingAttempt()
    const second = f.join()
    const third = f.join()
    await tick()
    expect(f.preflights()).toBe(0)
    expect(f.acsLeaves()).toBe(1)
    f.cleanup.resolve()
    await leave
    expect(await second).toContain("cancelled")
    expect(await third).toBe("test preflight ended")
    expect(f.preflights()).toBe(1)
    expect(f.acsLeaves()).toBe(2)
  })

  test("a cleanup failure blocks the waiting join before it acquires resources", async () => {
    const f = fixture()
    const leave = f.host.retireMeetingAttempt()
    const join = f.join()
    f.cleanup.reject(new Error("radio did not release"))
    await leave
    expect(await join).toContain("cleanup has not finished yet")
    expect(f.preflights()).toBe(0)
    expect(f.acsLeaves()).toBe(1)
  })

  test("the refusal tells the wearer to retry rather than to power-cycle anything", async () => {
    const f = fixture()
    const leave = f.host.retireMeetingAttempt()
    const join = f.join()
    f.cleanup.reject(new Error("radio did not release"))
    await leave

    const message = await join
    expect(message).toBe("Previous call cleanup has not finished yet. Please try joining again.")
    // The native reason belongs in the trace; it names a leaked port, not a wearer action.
    expect(message).not.toMatch(/power-cycle/i)
    expect(message).not.toContain("radio did not release")
    // Cleared on read, so the very next attempt gets through — which is what makes "try again" true.
    expect(f.host.meetingCleanupError).toBeNull()
    expect(await f.join()).toBe("test preflight ended")
  })
})

describe("meeting teardown barrier", () => {
  test("a glasses stream that stops cleanly does not refuse the next call", async () => {
    const f = fixture()
    let stopped = 0
    f.old.stream = {
      async stop() {
        stopped++
      },
    }
    f.cleanup.resolve()

    await f.host.retireMeetingAttempt()

    expect(stopped).toBe(1)
    expect(f.host.meetingCleanupError).toBeNull()
    expect(await f.join()).toBe("test preflight ended")
  })

  test("a glasses stream that would not stop refuses the next call", async () => {
    const f = fixture()
    f.old.stream = {
      async stop() {
        throw new Error("The glasses stream would not stop: receiver: port held")
      },
    }
    f.cleanup.resolve()

    await f.host.retireMeetingAttempt()

    expect(f.host.meetingCleanupError).toContain("could not stop the glasses video")
    expect(await f.join()).toContain("cleanup has not finished yet")
  })
})

/**
 * The outer fence. Native has its own generations inside a session; this one exists because a
 * callback can arrive after the attempt it belongs to stopped owning the call at all.
 */
describe("meeting attempt fencing", () => {
  test("a stage that completes after the attempt was superseded cannot continue", () => {
    const f = fixture()
    const retired = f.host.meetingAttempt
    f.host.meetingAttempt = f.host.createMeetingAttempt("com.mentra.call")

    expect(() => f.host.checkpointMeetingAttempt(retired, "acs_join")).toThrow(/cancelled/)
  })

  test("a progress snapshot from a retired attempt is dropped instead of drawn", () => {
    const f = fixture()
    const retired = f.host.meetingAttempt
    const sent: unknown[] = []
    f.host.sendToMiniapp = (_pkg: string, message: unknown) => sent.push(message)
    retired.cancelled = true

    f.host.emitMeetingProgress(retired, {phase: "hotspot", traceId: "t-1", steps: []})

    expect(sent).toEqual([])
  })
})

/**
 * The OS-permission gate at join. Extracted the same way as the lifecycle methods above, because
 * what is being asserted is the difference between `check` and `request` — and that difference is
 * invisible to any test that stubs the whole method.
 */
function permissionGateFixture(granted: boolean) {
  const start = source.search(/^ {2}private async requireOsPermission\(/m)
  if (start < 0) throw new Error("Missing runtime method requireOsPermission")
  const rest = source.slice(start)
  const end = rest.search(/^ {2}}$/m)
  const body = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${rest.slice(0, end + 3)} }`)
  const requested: string[] = []
  const results: Array<{ok: boolean; error?: {code: string; message: string; permission?: string}}> = []
  const Host = new Function(
    "permissions",
    "softapTraceFailure",
    "MiniappErrorCode",
    "MiniappRequestType",
    `${body}; return Host`,
  )(
    {
      async check() {
        return granted
      },
      async request(feature: string) {
        requested.push(feature)
        return true
      },
    },
    () => {},
    {PERMISSION_DENIED: "PERMISSION_DENIED"},
    {MEETING_JOIN: "meeting:join"},
  )
  const host = new Host()
  host.meetingCredentialRequests = new Map()
  host.meetingSignIns = new Map()
  host.sendResult = (
    _pkg: string,
    _id: string,
    ok: boolean,
    _data: unknown,
    error?: {code: string; message: string; permission?: string},
  ) => results.push({ok, error})
  return {host, requested, results}
}

describe("meeting join permission gate", () => {
  test("a denied camera refuses the join and never opens a prompt", async () => {
    const f = permissionGateFixture(false)

    const allowed = await f.host.requireOsPermission("com.mentra.call", "req-1", "camera", "camera")

    expect(allowed).toBe(false)
    // The prompt belongs at miniapp-open time. One here would sit on top of a join that is
    // already building a hotspot, and a wearer who denies it gets a half-existing call.
    expect(f.requested).toEqual([])
    expect(f.results[0]?.ok).toBe(false)
    expect(f.results[0]?.error?.code).toBe("PERMISSION_DENIED")
    expect(f.results[0]?.error?.permission).toBe("camera")
    expect(f.results[0]?.error?.message).toMatch(/Settings/)
  })

  test("a granted permission passes without sending a result", async () => {
    const f = permissionGateFixture(true)

    expect(await f.host.requireOsPermission("com.mentra.call", "req-1", "camera", "camera")).toBe(true)
    expect(f.results).toEqual([])
  })
})
