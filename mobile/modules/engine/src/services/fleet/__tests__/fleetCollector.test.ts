/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from "bun:test"
import {readdirSync, readFileSync} from "node:fs"
import {FLEET_CAPABILITIES, FLEET_LIMITS, FleetRecordSchema, type FleetRecord} from "@mentra/cloud-protocol"
import {create} from "zustand"
import {subscribeWithSelector} from "zustand/middleware"

import {reactNative, reactNativeAppState} from "../../__tests__/reactNativeTestMock"
import type {InstalledMiniapp, InventorySource, PhoneBatteryReading, PhoneBatterySource} from "../fleetCollector"
import {fakeCreateMMKV, resetFakeMmkv} from "./fakeMmkv"
import {MemoryFleetStore} from "./memoryFleetStore"

// --- fakes ------------------------------------------------------------------------------------------------------

/** Wall clock and monotonic clock, advanced together by `advance` and separately by the tests that break them apart. */
const clock = {wall: Date.UTC(2026, 9, 13, 12, 0, 0), mono: 50_000}

interface FakeTimer {
  id: number
  at: number
  every: number | null
  run: () => void
}
const timers = new Map<number, FakeTimer>()
let nextTimerId = 1

function schedule(run: () => void, delay: number, every: number | null): number {
  const id = nextTimerId++
  timers.set(id, {id, at: clock.mono + delay, every, run})
  return id
}

mock.module("../../../utils/timers", () => ({
  BgTimer: {
    setTimeout: (run: () => void, delay: number) => schedule(run, delay, null),
    setInterval: (run: () => void, delay: number) => schedule(run, delay, delay),
    clearTimeout: (id: number) => timers.delete(id),
    clearInterval: (id: number) => timers.delete(id),
  },
}))

/** Moves both clocks forward, running every timer that falls due on the way, in order. */
function advance(ms: number): void {
  const target = clock.mono + ms
  for (;;) {
    const due = [...timers.values()].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
    if (!due) break
    clock.wall += due.at - clock.mono
    clock.mono = due.at
    if (due.every === null) timers.delete(due.id)
    else due.at += due.every
    due.run()
  }
  clock.wall += target - clock.mono
  clock.mono = target
}

/** The device sleeps: the wall clock runs on and the monotonic clock, and every timer, stands still. */
function sleep(ms: number): void {
  clock.wall += ms
}

mock.module("react-native-mmkv", () => ({createMMKV: fakeCreateMMKV}))
// expo-constants 55 has no native version or build: only the config's version, which is the family's base version.
mock.module("expo-constants", () => ({default: {expoConfig: {version: "3.4.0"}}}))
/** The native application's version and build, as expo-application reads them. A test may change them. */
function nativeApplication(nativeApplicationVersion: string | null, nativeBuildVersion: string | null): void {
  mock.module("expo-application", () => ({nativeApplicationVersion, nativeBuildVersion}))
}
nativeApplication("3.4.5", "345")
mock.module("expo-device", () => ({modelName: "Pixel 9"}))

const IDENTITY_CLEARED = {
  deviceModel: "",
  serialNumber: "",
  bluetoothMacAddress: "",
  leftMacAddress: "",
  bluetoothName: "",
}
const GLASSES_IDLE = {
  connection: {state: "disconnected"} as {state: string; fullyBooted?: boolean},
  ...IDENTITY_CLEARED,
  appVersion: "",
  buildNumber: "",
  mtkFirmwareVersion: "",
  besFirmwareVersion: "",
  androidVersion: "",
  firmwareVersion: "",
  batteryLevel: -1,
  charging: false,
  // Fields Fleet must never read or report.
  wifi: {state: "disconnected"} as Record<string, unknown>,
  wifiMacAddress: "",
  rightMacAddress: "",
}
const LIVE = {
  connection: {state: "connected", fullyBooted: true},
  deviceModel: "Mentra Live",
  serialNumber: "SN-LIVE-1",
  bluetoothMacAddress: "AA:BB:CC:DD:EE:FF",
  bluetoothName: "MENTRA_LIVE_BLE_1234",
  appVersion: "live-2",
  buildNumber: "200",
  mtkFirmwareVersion: "mtk-1",
  besFirmwareVersion: "bes-1",
  androidVersion: "14",
  firmwareVersion: "1.2.3",
  batteryLevel: 80,
  charging: false,
  wifi: {state: "connected", ssid: "Private Wi-Fi", localIp: "192.0.2.10"},
  wifiMacAddress: "12:34:56:78:9A:BC",
  rightMacAddress: "11:22:33:44:55:66",
}

const glassesStore = create<typeof GLASSES_IDLE>()(subscribeWithSelector(() => ({...GLASSES_IDLE})))
mock.module("../../../stores/glasses", () => ({useGlassesStore: glassesStore}))

function connectLive(extra: Partial<typeof LIVE> = {}): void {
  glassesStore.setState({...LIVE, ...extra})
}
/** What the native layer does on disconnect: identifiers are cleared, battery is not. */
function disconnectLive(): void {
  glassesStore.setState({connection: {state: "disconnected"}, ...IDENTITY_CLEARED})
}

/** The phone's battery as the app's source would hold it: `land` is a new reading arriving after a refresh. */
const phoneBattery = {
  value: {level: 64, charging: false} as PhoneBatteryReading | "unsupported" | null,
  refreshes: 0,
  listeners: new Set<() => void>(),
  land(value: PhoneBatteryReading | "unsupported" | null): void {
    this.value = value
    for (const listener of [...this.listeners]) listener()
  },
}
const phoneBatterySource: PhoneBatterySource = {
  read: () => phoneBattery.value,
  refresh: () => void (phoneBattery.refreshes += 1),
  subscribe(listener) {
    phoneBattery.listeners.add(listener)
    return () => void phoneBattery.listeners.delete(listener)
  },
}

let appStateListener: ((state: string) => void) | null = null
function setAppState(state: string, notify = true): void {
  reactNativeAppState.currentState = state
  if (notify) appStateListener?.(state)
}

const {miniappRunningRegistry} = await import("../../MiniappRunningRegistry")
const {nativeMiniappExecution} = await import("../../NativeMiniappExecution")
const {createFleetQueue} = await import("../fleetQueue")
const {phoneDeviceId} = await import("../fleetIds")
const {fleetEvents} = await import("../fleetEvents")
const {createFleetCollector, setFleetInventorySource} = await import("../fleetCollector")

const ENGINE_VERSION = (require("../../../../package.json") as {version: string}).version
const SDK_VERSION = (require("@mentra/bluetooth-sdk/package.json") as {version: string}).version

// --- harness ----------------------------------------------------------------------------------------------------

const PARTITION = "partition-a"
const OTHER_PARTITION = "partition-b"
const SESSION = "COLLECTOR-SESSION-1"

let queue: ReturnType<typeof createFleetQueue>
let collector: ReturnType<typeof createFleetCollector>

type Kind<K extends FleetRecord["kind"]> = Extract<FleetRecord, {kind: K}>
type Checkpoint = Kind<"usage_checkpoint">["payload"]["sessions"][number]

function all(partition = PARTITION): FleetRecord[] {
  return queue.nextBatch(partition, 100_000, Number.MAX_SAFE_INTEGER).map((record) => FleetRecordSchema.parse(record))
}
function ofKind<K extends FleetRecord["kind"]>(kind: K, partition = PARTITION): Kind<K>[] {
  return all(partition).filter((record): record is Kind<K> => record.kind === kind)
}
const checkpoints = (partition = PARTITION) => ofKind("usage_checkpoint", partition)
const snapshots = (partition = PARTITION) => ofKind("snapshot", partition)
const gaps = (partition = PARTITION) => ofKind("coverage_gap", partition)

function entry(record: Kind<"usage_checkpoint">, activity: string, packageName?: string): Checkpoint | undefined {
  return record.payload.sessions.find((s) => s.activity === activity && (!packageName || s.packageName === packageName))
}
function iso(wall: number): string {
  return new Date(wall).toISOString()
}

function start(partition = PARTITION, collectorSessionId = SESSION): void {
  collector.start({partition, collectorSessionId})
}

beforeEach(() => {
  clock.wall = Date.UTC(2026, 9, 13, 12, 0, 0)
  clock.mono = 50_000
  timers.clear()
  resetFakeMmkv()
  fleetEvents.discardUndeliveredLaunches()
  nativeApplication("3.4.5", "345")
  glassesStore.setState({...GLASSES_IDLE}, true)
  for (const packageName of miniappRunningRegistry.getAll()) miniappRunningRegistry.remove(packageName)
  nativeMiniappExecution.set([])
  Object.assign(reactNative.Platform as object, {OS: "android", Version: 35, constants: {Release: "15"}})
  appStateListener = null
  reactNativeAppState.currentState = "background"
  reactNativeAppState.addEventListener = ((_type: string, listener: (state: string) => void) => {
    appStateListener = listener
    return {
      remove: () => {
        if (appStateListener === listener) appStateListener = null
      },
    }
  }) as never
  phoneBattery.value = {level: 64, charging: false}
  phoneBattery.refreshes = 0
  phoneBattery.listeners.clear()
  queue = createFleetQueue(new MemoryFleetStore(), {now: () => clock.wall})
  collector = createFleetCollector({
    queue,
    now: () => clock.wall,
    monotonic: () => clock.mono,
    phoneBattery: phoneBatterySource,
  })
})

afterEach(() => {
  collector.stop("engine_stopped")
  // Every record any test queued is valid under the wire contract, with a unique ID and in sequence.
  for (const partition of [PARTITION, OTHER_PARTITION]) {
    const records = all(partition)
    expect(new Set(records.map((r) => r.recordId)).size).toBe(records.length)
    const bySession = new Map<string, number[]>()
    for (const r of records)
      bySession.set(r.collectorSessionId, [...(bySession.get(r.collectorSessionId) ?? []), r.sequence])
    for (const sequences of bySession.values()) {
      expect(sequences).toEqual([...sequences].sort((a, b) => a - b))
      expect(new Set(sequences).size).toBe(sequences.length)
    }
  }
})

// --- sessions and checkpoints -----------------------------------------------------------------------------------

describe("start", () => {
  test("takes a snapshot and opens the engine session, and writes no checkpoint yet", () => {
    start()
    const records = all()
    expect(records.map((r) => r.kind)).toEqual(["snapshot"])
    expect(records[0]).toMatchObject({collectorSessionId: SESSION, sequence: 0, phoneDeviceId: phoneDeviceId()})
    expect(records[0].observedAt).toBe(iso(clock.wall))

    collector.flushCheckpoint()
    const [checkpoint] = checkpoints()
    expect(checkpoint.payload.sessions.map((s) => s.activity)).toEqual(["engine_active"])
  })

  test("opens the foreground session once the Mentra App has been in the foreground for two seconds", () => {
    setAppState("active", false)
    start()
    advance(2_000)
    collector.flushCheckpoint()
    expect(checkpoints()[0].payload.sessions.map((s) => [s.activity, s.elapsedMs])).toEqual([
      ["engine_active", 2_000],
      ["app_foreground", 2_000],
    ])
  })

  test("opens a session for glasses already connected and for miniapps already running", () => {
    connectLive()
    miniappRunningRegistry.add("com.mentra.notes")
    start()
    collector.flushCheckpoint()
    const [checkpoint] = checkpoints()
    expect(checkpoint.payload.sessions.map((s) => [s.activity, s.packageName])).toEqual([
      ["engine_active", undefined],
      ["glasses_connection", undefined],
      ["miniapp_execution", "com.mentra.notes"],
    ])
    expect(entry(checkpoint, "glasses_connection")?.deviceBinding).toEqual({
      kind: "serial",
      manufacturer: "Mentra",
      product: "Mentra Live",
      serial: "SN-LIVE-1",
    })
  })

  test("a native built-in executing is a miniapp session like a local miniapp's, closed when it stops", () => {
    nativeMiniappExecution.set(["com.mentra.camera"])
    start()
    advance(30_000)
    miniappRunningRegistry.add("com.mentra.notes")
    advance(10_000)
    nativeMiniappExecution.set([])
    const [closing] = checkpoints()
    expect(entry(closing, "miniapp_execution", "com.mentra.camera")).toMatchObject({elapsedMs: 40_000, ended: true})
    expect(entry(closing, "miniapp_execution", "com.mentra.notes")).toMatchObject({elapsedMs: 10_000, ended: false})
  })

  test("does not count glasses that are only scanning or connecting", () => {
    glassesStore.setState({connection: {state: "connecting"}, deviceModel: "Mentra Live"})
    start()
    collector.flushCheckpoint()
    expect(checkpoints()[0].payload.sessions.map((s) => s.activity)).toEqual(["engine_active"])
  })

  test("starting again closes the first run into its own partition", () => {
    start(PARTITION, "COLLECTOR-SESSION-1")
    advance(10_000)
    start(OTHER_PARTITION, "COLLECTOR-SESSION-2")
    const [closing] = checkpoints(PARTITION)
    expect(closing.payload.sessions).toEqual([
      expect.objectContaining({activity: "engine_active", elapsedMs: 10_000, ended: true}),
    ])
    expect(snapshots(OTHER_PARTITION)).toHaveLength(1)
    expect(checkpoints(OTHER_PARTITION)).toHaveLength(0)
  })
})

describe("checkpoints", () => {
  test("glasses connected for 150 s with checkpoints at 60 s and 120 s give three checkpoints, the last one ended", () => {
    start()
    const connectedAt = clock.wall
    connectLive()
    advance(60_000)
    advance(60_000)
    advance(30_000)
    disconnectLive()

    const list = checkpoints()
    expect(list).toHaveLength(3)
    expect(list.map((c) => entry(c, "glasses_connection")?.elapsedMs)).toEqual([60_000, 120_000, 150_000])
    expect(list.map((c) => entry(c, "glasses_connection")?.ended)).toEqual([false, false, true])
    expect(list.map((c) => c.observedAt)).toEqual([
      iso(connectedAt + 60_000),
      iso(connectedAt + 120_000),
      iso(connectedAt + 150_000),
    ])
    // The engine session is still open at the last checkpoint; every checkpoint packs every open session.
    expect(list.map((c) => entry(c, "engine_active")?.ended)).toEqual([false, false, false])
    expect(list.map((c) => entry(c, "engine_active")?.elapsedMs)).toEqual([60_000, 120_000, 150_000])
    // One session across the three checkpoints, started when the glasses connected.
    const ids = list.map((c) => entry(c, "glasses_connection")?.activitySessionId)
    expect(new Set(ids).size).toBe(1)
    expect(entry(list[0], "glasses_connection")?.startedAt).toBe(iso(connectedAt))
    // The binding survives the native layer clearing the serial on disconnect.
    expect(entry(list[2], "glasses_connection")?.deviceBinding).toEqual(
      entry(list[0], "glasses_connection")?.deviceBinding,
    )
  })

  test("with only the engine active, a checkpoint comes every 15 minutes and not before", () => {
    start()
    advance(14 * 60_000 + 59_000)
    expect(checkpoints()).toHaveLength(0)
    advance(1_000)
    expect(checkpoints()).toHaveLength(1)
    expect(entry(checkpoints()[0], "engine_active")?.elapsedMs).toBe(15 * 60_000)
    advance(15 * 60_000)
    expect(checkpoints()).toHaveLength(2)
    expect(entry(checkpoints()[1], "engine_active")?.elapsedMs).toBe(30 * 60_000)
  })

  test("a checkpoint comes every 60 s while the Mentra App is in the foreground", () => {
    setAppState("active", false)
    start()
    advance(60_000)
    advance(60_000)
    expect(checkpoints().map((c) => entry(c, "app_foreground")?.elapsedMs)).toEqual([60_000, 120_000])
  })

  test("a miniapp executing while the Mentra App is in the foreground is checkpointed every 60 s with it", () => {
    setAppState("active", false)
    start()
    miniappRunningRegistry.add("com.mentra.notes")
    advance(60_000)
    advance(60_000)
    expect(checkpoints().map((c) => entry(c, "miniapp_execution", "com.mentra.notes")?.elapsedMs)).toEqual([
      60_000, 120_000,
    ])
  })

  test("Notify running alone, with no glasses and the Mentra App in the background, checkpoints every 15 minutes", () => {
    start()
    nativeMiniappExecution.set(["cloud.augmentos.notify"])
    advance(15 * 60_000 - 1_000)
    expect(checkpoints()).toHaveLength(0)
    advance(1_000)
    advance(15 * 60_000)
    // Fewer checkpoints, the same time: each carries the session's exact monotonic elapsed time.
    expect(checkpoints().map((c) => entry(c, "miniapp_execution", "cloud.augmentos.notify")?.elapsedMs)).toEqual([
      15 * 60_000,
      30 * 60_000,
    ])
  })

  test("a miniapp executing in the background goes to 60 s checkpoints once glasses connect", () => {
    start()
    miniappRunningRegistry.add("com.mentra.notes")
    advance(5 * 60_000)
    expect(checkpoints()).toHaveLength(0)
    connectLive()
    advance(60_000)
    expect(checkpoints().map((c) => entry(c, "miniapp_execution", "com.mentra.notes")?.elapsedMs)).toEqual([6 * 60_000])
  })

  test("a session that ends is checkpointed at once with ended true, and the other sessions carry on", () => {
    start()
    miniappRunningRegistry.add("com.a")
    advance(10_000)
    miniappRunningRegistry.add("com.b")
    advance(20_000)
    miniappRunningRegistry.remove("com.a")

    const [closing] = checkpoints()
    expect(closing.observedAt).toBe(iso(clock.wall))
    expect(entry(closing, "miniapp_execution", "com.a")).toMatchObject({elapsedMs: 30_000, ended: true})
    expect(entry(closing, "miniapp_execution", "com.b")).toMatchObject({elapsedMs: 20_000, ended: false})
    expect(entry(closing, "engine_active")).toMatchObject({elapsedMs: 30_000, ended: false})
  })

  test("every miniapp that stops is closed", () => {
    start()
    miniappRunningRegistry.add("com.a")
    miniappRunningRegistry.add("com.b")
    advance(5_000)
    miniappRunningRegistry.remove("com.a")
    miniappRunningRegistry.remove("com.b")
    const closed = checkpoints().flatMap((c) => c.payload.sessions.filter((s) => s.ended).map((s) => s.packageName))
    expect(closed.sort()).toEqual(["com.a", "com.b"])
  })

  test("the cadence goes back to 15 minutes once the last fast activity has ended", () => {
    setAppState("active", false)
    start()
    advance(30_000)
    setAppState("background") // checkpointed as it goes to the background, in case the process does not survive
    advance(5_000) // and ended once the grace is over: an immediate checkpoint
    expect(checkpoints()).toHaveLength(2)
    expect(entry(checkpoints()[0], "app_foreground")).toMatchObject({elapsedMs: 30_000, ended: false})
    expect(entry(checkpoints()[1], "app_foreground")).toMatchObject({elapsedMs: 30_000, ended: true})
    advance(14 * 60_000 + 59_000)
    expect(checkpoints()).toHaveLength(2)
    advance(1_000)
    expect(checkpoints()).toHaveLength(3)
  })

  test("the foreground session follows the app state", () => {
    start()
    setAppState("active")
    advance(20_000)
    setAppState("background")
    advance(10_000)
    setAppState("active")
    advance(10_000)
    setAppState("background")
    advance(10_000)
    const sessions = checkpoints().flatMap((c) => c.payload.sessions.filter((s) => s.activity === "app_foreground"))
    const ended = sessions.filter((s) => s.ended)
    expect(ended.map((s) => s.elapsedMs)).toEqual([20_000, 10_000])
    expect(new Set(ended.map((s) => s.activitySessionId)).size).toBe(2)
  })

  test("flushCheckpoint writes one packed checkpoint for every open session", () => {
    connectLive()
    miniappRunningRegistry.add("com.a")
    miniappRunningRegistry.add("com.b")
    start()
    advance(7_000)
    collector.flushCheckpoint()
    const list = checkpoints()
    expect(list).toHaveLength(1)
    expect(list[0].payload.sessions).toHaveLength(4)
    expect(list[0].payload.sessions.every((s) => s.elapsedMs === 7_000 && !s.ended)).toBe(true)
  })

  test("more than 32 open sessions are packed into several checkpoints of at most 32", () => {
    start()
    for (let index = 0; index < 33; index += 1) miniappRunningRegistry.add(`com.mentra.app${index}`)
    advance(1_000)
    collector.flushCheckpoint()
    const list = checkpoints()
    expect(list.map((c) => c.payload.sessions.length)).toEqual([32, 2])
    const ids = list.flatMap((c) => c.payload.sessions.map((s) => s.activitySessionId))
    expect(ids).toHaveLength(34)
    expect(new Set(ids).size).toBe(34)
  })

  test("elapsed time never goes backwards between checkpoints", () => {
    start()
    miniappRunningRegistry.add("com.a")
    const seen: number[] = []
    for (let index = 0; index < 5; index += 1) {
      advance(13_000)
      collector.flushCheckpoint()
      seen.push(entry(checkpoints().at(-1) as Kind<"usage_checkpoint">, "miniapp_execution", "com.a")?.elapsedMs ?? -1)
    }
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(seen[0]).toBe(13_000)
  })

  test("flushCheckpoint before start does nothing", () => {
    expect(() => collector.flushCheckpoint()).not.toThrow()
    expect(all()).toHaveLength(0)
  })
})

describe("the foreground", () => {
  /** Every foreground session the checkpoints carried, by ID, as last reported. */
  function visits(): Checkpoint[] {
    const byId = new Map<string, Checkpoint>()
    for (const c of checkpoints()) {
      for (const s of c.payload.sessions) if (s.activity === "app_foreground") byId.set(s.activitySessionId, s)
    }
    return [...byId.values()]
  }

  test("an app that is active for less than two seconds is no foreground session", () => {
    start()
    setAppState("active")
    advance(1_500)
    setAppState("background")
    advance(30 * 60_000)
    collector.stop("engine_stopped")
    expect(visits()).toEqual([])
  })

  test("the flicker of an app starting up is one visit, counted from when it first became active", () => {
    start()
    const firstActiveAt = clock.wall
    for (const [state, ms] of [
      ["active", 300],
      ["background", 200],
      ["active", 400],
      ["background", 100],
      ["active", 30_000],
    ] as const) {
      setAppState(state)
      advance(ms)
    }
    collector.stop("engine_stopped")
    expect(visits()).toEqual([expect.objectContaining({startedAt: iso(firstActiveAt), elapsedMs: 31_000, ended: true})])
  })

  test("a visit that settles is counted from when the app became active, checkpointed every 60 s from then", () => {
    start()
    const activeAt = clock.wall
    setAppState("active")
    advance(1_999)
    collector.flushCheckpoint()
    expect(visits()).toEqual([])
    advance(1)
    advance(58_000)
    const checkpoint = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(checkpoint.observedAt).toBe(iso(activeAt + 60_000))
    expect(entry(checkpoint, "app_foreground")).toMatchObject({startedAt: iso(activeAt), elapsedMs: 60_000})
  })

  test("an inactive blip, such as a pull-down or Face ID, does not end the visit", () => {
    start()
    setAppState("active")
    advance(20_000)
    setAppState("inactive")
    advance(1_500)
    setAppState("active")
    advance(10_000)
    setAppState("inactive")
    setAppState("background")
    advance(10_000)
    expect(visits()).toEqual([expect.objectContaining({elapsedMs: 31_500, ended: true})])
  })

  test("a departure longer than the grace ends the visit when the app left", () => {
    start()
    setAppState("active")
    advance(30_000)
    setAppState("background")
    advance(4_999)
    expect(visits().filter((visit) => visit.ended)).toEqual([])
    advance(1)
    expect(visits()).toEqual([expect.objectContaining({elapsedMs: 30_000, ended: true})])
  })

  test("a checkpoint while the app is away reports the visit only up to when it left", () => {
    start()
    setAppState("active")
    advance(58_000)
    setAppState("background")
    advance(3_000) // the 60-second checkpoint falls inside the grace
    expect(visits()).toEqual([expect.objectContaining({elapsedMs: 58_000, ended: false})])
    advance(2_000)
    expect(visits()).toEqual([expect.objectContaining({elapsedMs: 58_000, ended: true})])
  })

  test("coming back after the grace is a new visit", () => {
    start()
    setAppState("active")
    advance(30_000)
    setAppState("background")
    advance(6_000)
    setAppState("active")
    advance(10_000)
    collector.stop("engine_stopped")
    expect(visits().map((visit) => [visit.elapsedMs, visit.ended])).toEqual([
      [30_000, true],
      [10_000, true],
    ])
  })

  test("coming back late because the process was suspended is a new visit, the first ending when the app left", () => {
    start()
    setAppState("active")
    advance(30_000)
    setAppState("background")
    // Suspended for 40 s: both clocks ran on, and no timer fired.
    clock.wall += 40_000
    clock.mono += 40_000
    setAppState("active")
    advance(5_000)
    collector.stop("engine_stopped")
    expect(visits().map((visit) => [visit.elapsedMs, visit.ended])).toEqual([
      [30_000, true],
      [5_000, true],
    ])
  })

  test("a visit cut off by suspension right after the app went to the background keeps its time until it left", () => {
    start()
    setAppState("active")
    advance(30_000)
    setAppState("inactive")
    setAppState("background")
    // Suspended at once, before the grace is over: both clocks run on and no timer fires.
    clock.wall += 10 * 60_000
    clock.mono += 10 * 60_000
    setAppState("active")
    expect(visits()[0]).toMatchObject({elapsedMs: 30_000, ended: true})
    expect(gaps()).toHaveLength(1)
  })

  test("a visit the process dies in, right after the app went to the background, is already checkpointed", () => {
    start()
    setAppState("active")
    advance(30_000)
    setAppState("background")
    // The process is killed now: nothing more is written, and what is queued is what Fleet gets.
    expect(visits()).toEqual([expect.objectContaining({elapsedMs: 30_000, ended: false})])
  })

  test("an inactive blip writes nothing", () => {
    start()
    setAppState("active")
    advance(30_000)
    const before = all().length
    setAppState("inactive")
    advance(1_000)
    setAppState("active")
    expect(all()).toHaveLength(before)
  })

  test("stopping while the app is away ends the visit when it left", () => {
    start()
    setAppState("active")
    advance(30_000)
    setAppState("background")
    advance(2_000)
    collector.stop("engine_stopped")
    expect(visits()).toEqual([expect.objectContaining({elapsedMs: 30_000, ended: true})])
  })

  test("a collector started while the app is active counts the visit from its start, once it settles", () => {
    setAppState("active", false)
    start()
    const startedAt = clock.wall
    collector.flushCheckpoint()
    expect(visits()).toEqual([])
    advance(2_000)
    collector.flushCheckpoint()
    expect(visits()).toEqual([expect.objectContaining({startedAt: iso(startedAt), elapsedMs: 2_000})])
  })
})

describe("glasses binding in checkpoints", () => {
  test("a serial that arrives after the connection but before the first report is the binding", () => {
    start()
    connectLive({serialNumber: ""})
    advance(1_000)
    glassesStore.setState({serialNumber: "SN-LATE"})
    advance(59_000)
    const [first] = checkpoints()
    expect(entry(first, "glasses_connection")?.deviceBinding).toMatchObject({kind: "serial", serial: "SN-LATE"})
    // No record anywhere names the provisional stand-in for these glasses.
    expect(JSON.stringify(all())).not.toContain("provisional")
  })

  test("glasses without a serial are reported with a provisional binding", () => {
    start()
    connectLive({serialNumber: "0000000000"})
    advance(60_000)
    expect(entry(checkpoints()[0], "glasses_connection")?.deviceBinding).toMatchObject({
      kind: "provisional",
      product: "Mentra Live",
    })
  })

  test("a serial that arrives after the first report does not change the session's binding", () => {
    start()
    connectLive({serialNumber: ""})
    advance(60_000)
    glassesStore.setState({serialNumber: "SN-VERY-LATE"})
    advance(60_000)
    const [first, second] = checkpoints()
    expect(entry(second, "glasses_connection")?.deviceBinding).toEqual(
      entry(first, "glasses_connection")?.deviceBinding,
    )
    expect(entry(second, "glasses_connection")?.activitySessionId).toBe(
      entry(first, "glasses_connection")?.activitySessionId as string,
    )
  })

  test("glasses that connect just as another session ends are not reported before they are identified", () => {
    miniappRunningRegistry.add("com.a")
    start()
    // The glasses connect, with no serial yet, and a miniapp stops in the same moment.
    connectLive({serialNumber: ""})
    miniappRunningRegistry.remove("com.a")
    expect(checkpoints().map((c) => c.payload.sessions.map((s) => s.activity))).toEqual([
      ["engine_active", "miniapp_execution"],
    ])
    glassesStore.setState({serialNumber: "SN-SETTLED"})
    advance(60_000)
    const latest = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(entry(latest, "glasses_connection")?.deviceBinding).toMatchObject({kind: "serial", serial: "SN-SETTLED"})
  })

  test("a connection that ends before its glasses were ever identified is not reported", () => {
    start()
    glassesStore.setState({connection: {state: "connected", fullyBooted: false}})
    advance(5_000)
    glassesStore.setState({connection: {state: "disconnected"}})
    for (const c of checkpoints()) expect(entry(c, "glasses_connection")).toBeUndefined()
  })
})

// --- clock changes and suspension -------------------------------------------------------------------------------

describe("clock changes and suspension", () => {
  function connectedAndCheckpointed() {
    start()
    connectLive()
    miniappRunningRegistry.add("com.a")
    advance(60_000) // checkpoint 1
    advance(30_000)
    return {firstCheckpointAt: clock.wall - 30_000}
  }

  /** The most each session reached, by session ID, over every checkpoint. */
  function reached(activity: string): Map<string, number> {
    const byId = new Map<string, number>()
    for (const c of checkpoints()) {
      for (const s of c.payload.sessions) {
        if (s.activity === activity)
          byId.set(s.activitySessionId, Math.max(byId.get(s.activitySessionId) ?? 0, s.elapsedMs))
      }
    }
    return byId
  }
  const total = (byId: Map<string, number>) => [...byId.values()].reduce((sum, ms) => sum + ms, 0)

  test("a 10-minute wall-clock jump ends the sessions at the time that was observed and enqueues one clock_untrusted gap", () => {
    setAppState("active", false)
    const {firstCheckpointAt} = connectedAndCheckpointed()
    const before = checkpoints()
    expect(before).toHaveLength(1)
    const firstIds = before[0].payload.sessions.map((s) => s.activitySessionId)

    clock.wall += 10 * 60_000 // somebody changed the phone's clock; the monotonic clock did not move
    advance(30_000) // the next checkpoint falls due

    const list = checkpoints()
    expect(list).toHaveLength(2)
    const closing = list[1]
    // The 60 s since the last checkpoint were observed and count; the 10 minutes the clock jumped do not.
    const observedUntil = iso(firstCheckpointAt + 60_000)
    expect(closing.observedAt).toBe(observedUntil)
    expect(closing.payload.sessions.map((s) => [s.activity, s.packageName, s.elapsedMs, s.ended])).toEqual([
      ["engine_active", undefined, 120_000, true],
      ["glasses_connection", undefined, 120_000, true],
      ["miniapp_execution", "com.a", 120_000, true],
      // Opened once it settled, counted from when the app was active.
      ["app_foreground", undefined, 120_000, true],
    ])
    expect(closing.payload.sessions.map((s) => s.activitySessionId)).toEqual(firstIds)

    expect(gaps()).toHaveLength(1)
    expect(gaps()[0].payload).toEqual({reason: "clock_untrusted", from: observedUntil, to: iso(clock.wall)})
  })

  test("the sessions that are still active start again with new IDs, counting from the clock change", () => {
    const {firstCheckpointAt} = connectedAndCheckpointed()
    const firstIds = checkpoints()[0].payload.sessions.map((s) => s.activitySessionId)
    clock.wall += 10 * 60_000
    advance(30_000)
    const reopenedAt = clock.wall
    advance(60_000)

    const latest = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(latest.payload.sessions.map((s) => s.activity).sort()).toEqual([
      "engine_active",
      "glasses_connection",
      "miniapp_execution",
    ])
    for (const session of latest.payload.sessions) {
      expect(session.ended).toBe(false)
      expect(session.elapsedMs).toBe(60_000)
      // Started again on the new wall clock, so its startedAt is on the timeline MFM will bucket it on.
      expect(session.startedAt).toBe(iso(reopenedAt))
      expect(firstIds).not.toContain(session.activitySessionId)
    }
    expect(gaps()).toHaveLength(1)
    expect(gaps()[0].payload.from).toBe(iso(firstCheckpointAt + 60_000))
  })

  test("a session that has not been checkpointed yet is counted for the time it was observed", () => {
    start()
    advance(60_000 * 15) // checkpoint of the engine session
    miniappRunningRegistry.add("com.late")
    advance(10_000)
    clock.wall += 10 * 60_000
    collector.flushCheckpoint()
    const closing = checkpoints()[1]
    expect(closing.payload.sessions.map((s) => [s.activity, s.elapsedMs, s.ended])).toEqual([
      ["engine_active", 15 * 60_000 + 10_000, true],
      ["miniapp_execution", 10_000, true],
    ])
    collector.flushCheckpoint()
    const reopened = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(entry(reopened, "miniapp_execution", "com.late")).toMatchObject({elapsedMs: 0, ended: false})
  })

  test("a clock set back keeps the time observed, is clock_untrusted, and the gap runs from the new now to the old", () => {
    const {firstCheckpointAt} = connectedAndCheckpointed()
    clock.wall -= 3 * 60 * 60_000 // three hours back
    advance(30_000)
    expect(gaps()).toHaveLength(1)
    expect(gaps()[0].payload.reason).toBe("clock_untrusted")
    const observedUntil = firstCheckpointAt + 60_000
    expect(gaps()[0].payload.to).toBe(iso(observedUntil))
    expect(Date.parse(gaps()[0].payload.to) - Date.parse(gaps()[0].payload.from)).toBe(3 * 60 * 60_000)
    const closing = checkpoints()[1]
    expect(closing.observedAt).toBe(iso(observedUntil))
    expect(entry(closing, "glasses_connection")).toMatchObject({elapsedMs: 120_000, ended: true})
    for (const c of checkpoints()) {
      for (const s of c.payload.sessions) {
        expect(s.elapsedMs).toBeGreaterThanOrEqual(0)
        // Never more time than the wall clock gave the session when it was reported.
        expect(Date.parse(s.startedAt) + s.elapsedMs).toBeLessThanOrEqual(Date.parse(c.observedAt))
      }
    }
  })

  test("a device that slept in the background keeps the time it was awake and reports the sleep as reporter_stopped", () => {
    const {firstCheckpointAt} = connectedAndCheckpointed()
    setAppState("background")
    sleep(10 * 60_000) // the monotonic clock stood still while the wall clock ran
    advance(30_000)
    expect(gaps()).toHaveLength(1)
    expect(gaps()[0].payload).toEqual({
      reason: "reporter_stopped",
      from: iso(firstCheckpointAt + 60_000),
      to: iso(clock.wall),
    })
    expect(entry(checkpoints()[1], "glasses_connection")).toMatchObject({elapsedMs: 120_000, ended: true})
  })

  test("a device asleep three quarters of the time still has the time it was awake counted", () => {
    // The probe: glasses connected, the Mentra App in the background, and the device awake for 1 minute in every 4.
    start()
    connectLive()
    for (let cycle = 0; cycle < 10; cycle += 1) {
      advance(60_000)
      sleep(180_000)
    }
    collector.stop("engine_stopped")

    const awake = 10 * 60_000
    expect(total(reached("glasses_connection"))).toBe(awake)
    expect(total(reached("engine_active"))).toBe(awake)
    // Each sleep is a gap the wall clock saw and the monotonic clock did not; none is mistaken for lost awake time.
    const gapReasons = new Set(gaps().map((gap) => gap.payload.reason))
    expect([...gapReasons]).toEqual(["reporter_stopped"])
    expect(gaps().length).toBeGreaterThanOrEqual(9)
    for (const c of checkpoints()) {
      for (const s of c.payload.sessions) {
        expect(Date.parse(s.startedAt) + s.elapsedMs).toBeLessThanOrEqual(Date.parse(c.observedAt))
      }
    }
  })

  test("a reporter that fell silent for minutes with both clocks agreeing is closed at its last checkpoint", () => {
    const {firstCheckpointAt} = connectedAndCheckpointed()
    // Both clocks ran on, but no timer fired and nothing observed anything: the process was suspended while awake.
    clock.wall += 10 * 60_000
    clock.mono += 10 * 60_000
    setAppState("active")
    expect(gaps()).toHaveLength(1)
    expect(gaps()[0].payload).toEqual({
      reason: "reporter_stopped",
      from: iso(firstCheckpointAt),
      to: iso(clock.wall),
    })
    // The 10 silent minutes were not observed: nothing past the last checkpoint is counted.
    expect(checkpoints()[1].observedAt).toBe(iso(firstCheckpointAt))
    expect(checkpoints()[1].payload.sessions.every((s) => s.elapsedMs === 60_000 && s.ended)).toBe(true)
  })

  test("a silent reporter is judged by what it did not observe, even if the device slept as well", () => {
    const {firstCheckpointAt} = connectedAndCheckpointed()
    clock.mono += 10 * 60_000 // awake and suspended for 10 minutes ...
    clock.wall += 70 * 60_000 // ... and asleep for an hour on top of that
    setAppState("active")
    expect(gaps()).toHaveLength(1)
    expect(gaps()[0].payload).toEqual({reason: "reporter_stopped", from: iso(firstCheckpointAt), to: iso(clock.wall)})
    expect(checkpoints()[1].payload.sessions.every((s) => s.elapsedMs === 60_000 && s.ended)).toBe(true)
  })

  test("a checkpoint that is a little late is not a silent reporter", () => {
    connectedAndCheckpointed()
    // The 15-second-late kind of lateness a busy JS thread produces: both clocks agree and the span counts.
    clock.wall += 100_000
    clock.mono += 100_000
    collector.flushCheckpoint()
    expect(gaps()).toHaveLength(0)
    expect(entry(checkpoints()[1], "glasses_connection")).toMatchObject({elapsedMs: 190_000, ended: false})
  })

  test("a drift under two minutes is tolerated, and usage still counts monotonic time", () => {
    connectedAndCheckpointed()
    clock.wall += 119_000
    advance(30_000)
    expect(gaps()).toHaveLength(0)
    expect(
      checkpoints()
        .flatMap((c) => c.payload.sessions)
        .some((s) => s.ended),
    ).toBe(false)
    // The second checkpoint fell due 120 s after the glasses connected; the wall clock says 239 s.
    expect(entry(checkpoints()[1], "glasses_connection")?.elapsedMs).toBe(120_000)
  })

  test("a session never reports more time than the wall clock has given it", () => {
    start()
    connectLive()
    advance(60_000) // checkpoint at 60 s
    advance(30_000)
    clock.wall -= 100_000 // a step back the drift limit tolerates: the session is 90 s old by the monotonic clock
    collector.flushCheckpoint()
    const [first, second] = checkpoints()
    expect(gaps()).toHaveLength(0)
    const before = entry(first, "glasses_connection")?.elapsedMs as number
    const after = entry(second, "glasses_connection")?.elapsedMs as number
    // The wall clock says the session is not even 0 s old, so no more time is claimed; what was reported stands.
    expect(before).toBe(60_000)
    expect(after).toBe(60_000)
    advance(200_000) // the wall clock catches up with what was reported
    expect(entry(checkpoints().at(-1) as Kind<"usage_checkpoint">, "glasses_connection")?.elapsedMs).toBeGreaterThan(
      60_000,
    )
  })

  test("a state change after a clock change is judged against the old checkpoint first", () => {
    connectedAndCheckpointed()
    clock.wall += 10 * 60_000
    miniappRunningRegistry.remove("com.a") // the first thing to notice is a miniapp stopping
    expect(gaps()).toHaveLength(1)
    // The jump is handled before the stop: nothing is attributed across it, and the stopped miniapp is not reopened.
    const latest = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(latest.payload.sessions.every((s) => s.ended)).toBe(true)
    collector.flushCheckpoint()
    const afterwards = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(entry(afterwards, "miniapp_execution", "com.a")).toBeUndefined()
    expect(entry(afterwards, "glasses_connection")).toBeDefined()
  })

  test("usage is the monotonic time observed, never the wall clock's", () => {
    connectedAndCheckpointed()
    clock.wall += 6 * 60 * 60_000
    advance(30_000)
    advance(60_000)
    // Glasses connected for 180 s of monotonic time in all: 120 s before the jump and 60 s after it.
    expect(total(reached("glasses_connection"))).toBe(180_000)
    expect(Math.max(...checkpoints().flatMap((c) => c.payload.sessions.map((s) => s.elapsedMs)))).toBeLessThanOrEqual(
      120_000,
    )
  })

  test("stopping after a long sleep counts the awake time and leaves nothing open", () => {
    connectedAndCheckpointed()
    sleep(10 * 60_000)
    collector.stop("engine_stopped")
    expect(entry(checkpoints().at(-1) as Kind<"usage_checkpoint">, "glasses_connection")).toMatchObject({
      elapsedMs: 90_000,
      ended: true,
    })
    expect(
      checkpoints()
        .flatMap((c) => c.payload.sessions)
        .filter((s) => s.ended && s.elapsedMs === 0),
    ).toHaveLength(0)
  })
})

// --- stop -------------------------------------------------------------------------------------------------------

describe("stop", () => {
  test.each(["engine_stopped", "account_changed", "not_installed"] as const)(
    "stop(%s) ends every session in the partition it started with",
    (reason) => {
      start()
      connectLive()
      miniappRunningRegistry.add("com.a")
      setAppState("active")
      advance(25_000)
      collector.stop(reason)

      const closing = checkpoints().at(-1) as Kind<"usage_checkpoint">
      expect(closing.payload.sessions.map((s) => [s.activity, s.elapsedMs, s.ended])).toEqual([
        ["engine_active", 25_000, true],
        ["glasses_connection", 25_000, true],
        ["miniapp_execution", 25_000, true],
        ["app_foreground", 25_000, true],
      ])
    },
  )

  test("stopping writes its final checkpoint to the partition it was started with, even after another start", () => {
    start(PARTITION, "COLLECTOR-SESSION-1")
    miniappRunningRegistry.add("com.a")
    advance(10_000)
    collector.stop("account_changed")
    const inFirst = all(PARTITION).length
    start(OTHER_PARTITION, "COLLECTOR-SESSION-2")
    advance(10_000)
    collector.stop("engine_stopped")
    expect(all(PARTITION)).toHaveLength(inFirst)
    expect(all(OTHER_PARTITION).length).toBeGreaterThan(0)
    expect(all(OTHER_PARTITION).every((r) => r.collectorSessionId === "COLLECTOR-SESSION-2")).toBe(true)
  })

  test("nothing is recorded after stop: events, timers, store and app state are all ignored", () => {
    start()
    collector.stop("engine_stopped")
    const count = all().length
    miniappRunningRegistry.add("com.a")
    nativeMiniappExecution.set(["com.mentra.camera"])
    connectLive()
    setAppState("active")
    fleetEvents.launch({packageName: "com.a", start: "user", outcome: "started"})
    fleetEvents.photo({operationId: "op1", stage: "requested"})
    advance(2 * 60 * 60_000)
    collector.flushCheckpoint()
    expect(all()).toHaveLength(count)
    expect(timers.size).toBe(0)
    expect(appStateListener).toBeNull()
  })

  test("stop before start, and stop twice, do nothing", () => {
    expect(() => collector.stop("engine_stopped")).not.toThrow()
    start()
    collector.stop("engine_stopped")
    const count = all().length
    collector.stop("account_changed")
    expect(all()).toHaveLength(count)
  })

  test("a later start has no memory of the earlier one", () => {
    start(PARTITION, "COLLECTOR-SESSION-1")
    miniappRunningRegistry.add("com.a")
    advance(30_000)
    collector.stop("account_changed")
    miniappRunningRegistry.remove("com.a")
    start(OTHER_PARTITION, "COLLECTOR-SESSION-2")
    collector.flushCheckpoint()
    const [only] = checkpoints(OTHER_PARTITION)
    expect(only.payload.sessions.map((s) => s.activity)).toEqual(["engine_active"])
    expect(only.sequence).toBe(1) // after the snapshot, counting from 0 in the new collector session
    const firstEngineId = entry(
      checkpoints(PARTITION).at(-1) as Kind<"usage_checkpoint">,
      "engine_active",
    )?.activitySessionId
    expect(only.payload.sessions[0].activitySessionId).not.toBe(firstEngineId as string)
  })
})

// --- snapshots --------------------------------------------------------------------------------------------------

describe("snapshots", () => {
  test("the snapshot at start describes the phone and, with no glasses known, nothing else", () => {
    start()
    const [snapshot] = snapshots()
    expect(snapshot.payload).toEqual({
      phone: {
        model: "Pixel 9",
        os: "android",
        osVersion: "15",
        appVersion: "3.4.5",
        appBuild: "345",
        engineVersion: ENGINE_VERSION,
        sdkVersion: SDK_VERSION,
        battery: {state: "measured", observedAt: iso(clock.wall), level: 64, charging: false},
      },
    })
    expect(snapshot.deviceBinding).toBeUndefined()
  })

  test("the app version and build are the native application's", () => {
    nativeApplication("3.3.0", "929")
    start()
    expect(snapshots()[0].payload.phone).toMatchObject({appVersion: "3.3.0", appBuild: "929"})
  })

  test("a build the native application does not report is unknown, and the version falls back to the config's", () => {
    nativeApplication(null, null)
    start()
    expect(snapshots()[0].payload.phone).toMatchObject({appVersion: "3.4.0", appBuild: "unknown"})
  })

  test("on iOS the OS version is the platform version", () => {
    Object.assign(reactNative.Platform as object, {OS: "ios", Version: "26.0"})
    start()
    expect(snapshots()[0].payload.phone).toMatchObject({os: "ios", osVersion: "26.0"})
  })

  test("a platform Fleet cannot describe gets no snapshot, and nothing breaks", () => {
    Object.assign(reactNative.Platform as object, {OS: "web"})
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(() => start()).not.toThrow()
      expect(snapshots()).toHaveLength(0)
      collector.flushCheckpoint()
      expect(checkpoints()).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  test("connected glasses are described, with the serial binding and the battery that was measured", () => {
    connectLive()
    start()
    const [snapshot] = snapshots()
    expect(snapshot.deviceBinding).toEqual({
      kind: "serial",
      manufacturer: "Mentra",
      product: "Mentra Live",
      serial: "SN-LIVE-1",
    })
    expect(snapshot.payload.glasses).toEqual({
      model: "Mentra Live",
      firmware: {apk: "live-2 (200)", mtk: "mtk-1", bes: "bes-1", os: "14"},
      connection: {state: "connected", observedAt: iso(clock.wall)},
      battery: {state: "measured", observedAt: iso(clock.wall), level: 80, charging: false},
    })
  })

  test("a battery level of -1 is unknown", () => {
    connectLive({batteryLevel: -1})
    start()
    expect(snapshots()[0].payload.glasses?.battery).toEqual({state: "unknown", observedAt: iso(clock.wall)})
  })

  test("an unknown battery keeps the time it was first seen as unknown", () => {
    connectLive({batteryLevel: -1})
    start()
    const seenAt = clock.wall
    advance(15 * 60_000)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.battery).toEqual({
      state: "unknown",
      observedAt: iso(seenAt),
    })
  })

  test("firmware falls back to the glasses firmware version where there is no Android version", () => {
    connectLive({androidVersion: "", firmwareVersion: "1.4.5", mtkFirmwareVersion: "", besFirmwareVersion: ""})
    start()
    expect(snapshots()[0].payload.glasses?.firmware).toEqual({apk: "live-2 (200)", os: "1.4.5"})
  })

  test("connection states other than connected and disconnected are reported as connecting", () => {
    glassesStore.setState({connection: {state: "bonding"}, deviceModel: "Mentra Live", serialNumber: "SN-1"})
    start()
    expect(snapshots()[0].payload.glasses?.connection.state).toBe("connecting")
  })

  test("nothing from the glasses beyond the contract is reported: no addresses, Wi-Fi or names", () => {
    connectLive()
    start()
    miniappRunningRegistry.add("com.a")
    advance(2_000)
    collector.flushCheckpoint()
    const everything = JSON.stringify(all())
    for (const secret of ["AA:BB:CC", "12:34:56", "11:22:33", "Private Wi-Fi", "192.0.2.10", "MENTRA_LIVE_BLE_1234"]) {
      expect(everything).not.toContain(secret)
    }
  })

  test("a connection change is a snapshot, once, after the changes settle", () => {
    start()
    connectLive()
    expect(snapshots()).toHaveLength(1)
    advance(1_999)
    expect(snapshots()).toHaveLength(1)
    advance(1)
    const list = snapshots()
    expect(list).toHaveLength(2)
    expect(list[1].payload.glasses?.connection).toEqual({state: "connected", observedAt: iso(clock.wall - 2_000)})
    expect(list[1].deviceBinding).toMatchObject({kind: "serial", serial: "SN-LIVE-1"})
  })

  test("changes close together are one snapshot", () => {
    start()
    glassesStore.setState({connection: {state: "connecting"}, deviceModel: "Mentra Live"})
    advance(300)
    connectLive()
    advance(300)
    glassesStore.setState({mtkFirmwareVersion: "mtk-2"})
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1].payload.glasses?.firmware?.mtk).toBe("mtk-2")
  })

  test("a steady stream of changes still produces a snapshot every two seconds, not none until it stops", () => {
    connectLive()
    start()
    for (let version = 2; version <= 7; version += 1) {
      advance(1_000)
      glassesStore.setState({mtkFirmwareVersion: `mtk-${version}`})
    }
    expect(snapshots().length).toBeGreaterThanOrEqual(3)
  })

  test("a move from scanning to connecting is not a new connection state", () => {
    glassesStore.setState({connection: {state: "scanning"}, deviceModel: "Mentra Live", serialNumber: "SN-1"})
    start()
    glassesStore.setState({connection: {state: "connecting"}})
    advance(5_000)
    expect(snapshots()).toHaveLength(1)
  })

  test("a battery change under five points is not a snapshot, five or more is, counted from the last snapshot", () => {
    connectLive({batteryLevel: 80})
    start()
    glassesStore.setState({batteryLevel: 77})
    advance(5_000)
    expect(snapshots()).toHaveLength(1)
    glassesStore.setState({batteryLevel: 75}) // five below the last snapshot
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1].payload.glasses?.battery).toMatchObject({state: "measured", level: 75})
    glassesStore.setState({batteryLevel: 76})
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
  })

  test("a charging change is a snapshot", () => {
    connectLive({batteryLevel: 80})
    start()
    glassesStore.setState({charging: true})
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1].payload.glasses?.battery).toMatchObject({state: "measured", level: 80, charging: true})
  })

  test("a version change is a snapshot", () => {
    connectLive()
    start()
    glassesStore.setState({mtkFirmwareVersion: "mtk-2"})
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    glassesStore.setState({appVersion: "live-3"})
    advance(5_000)
    expect(snapshots()).toHaveLength(3)
    expect(snapshots()[2].payload.glasses?.firmware?.apk).toBe("live-3 (200)")
  })

  test("a version that merely goes blank when the glasses disconnect is not a version change", () => {
    connectLive()
    start()
    glassesStore.setState({connection: {state: "disconnected"}, ...IDENTITY_CLEARED, mtkFirmwareVersion: ""})
    advance(5_000)
    // one snapshot for the connection change; the blanked version added none of its own
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1].payload.glasses?.firmware?.mtk).toBe("mtk-1")
  })

  test("glasses that have disconnected are still described, as disconnected, with the binding they had", () => {
    connectLive()
    start()
    advance(10_000)
    disconnectLive()
    advance(5_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.payload.glasses?.model).toBe("Mentra Live")
    expect(latest.payload.glasses?.connection.state).toBe("disconnected")
    expect(latest.deviceBinding).toMatchObject({kind: "serial", serial: "SN-LIVE-1"})
  })

  test("while active, a snapshot comes every 15 minutes, written with that minute's checkpoint", () => {
    setAppState("active", false)
    start()
    advance(14 * 60_000 + 59_000)
    expect(snapshots()).toHaveLength(1)
    advance(1_000)
    expect(snapshots()).toHaveLength(2)
    // In the same breath as a checkpoint, so the two go out in one upload.
    expect(snapshots()[1].observedAt).toBe(checkpoints().at(-1)!.observedAt)
    advance(15 * 60_000)
    expect(snapshots()).toHaveLength(3)
  })

  test.each([
    ["glasses are connected", () => connectLive()],
    ["the Mentra App is in the foreground", () => setAppState("active", false)],
  ])("while %s, a snapshot comes every 15 minutes", (_name, activate) => {
    activate()
    start()
    advance(30 * 60_000)
    expect(snapshots()).toHaveLength(3)
  })

  test("with only miniapps executing in the background, the 15-minute snapshot is skipped while it would say nothing new", () => {
    miniappRunningRegistry.add("com.mentra.notes")
    start()
    advance(2 * 60 * 60_000)
    expect(snapshots()).toHaveLength(1)
    expect(checkpoints()).toHaveLength(8)
  })

  test("with only the engine active, the 15-minute snapshot is skipped while it would say nothing new", () => {
    start()
    advance(24 * 60 * 60_000)
    expect(snapshots()).toHaveLength(1)
    expect(checkpoints()).toHaveLength(96)
  })

  test("with only the engine active, a snapshot that would say something new is taken with the 15-minute checkpoint", () => {
    start()
    advance(20 * 60_000)
    // Something the snapshot reports changed without a change the collector listens for.
    ;(reactNative.Platform as {constants: {Release: string}}).constants.Release = "16"
    advance(9 * 60_000 + 59_000)
    expect(snapshots()).toHaveLength(1)
    advance(1_000)
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1].payload.phone.osVersion).toBe("16")
    expect(snapshots()[1].observedAt).toBe(checkpoints().at(-1)!.observedAt)
    advance(60 * 60_000)
    expect(snapshots()).toHaveLength(2)
  })

  test("a change worth a snapshot is still one when only the engine is active", () => {
    connectLive()
    start()
    disconnectLive()
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    connectLive()
    advance(5_000)
    expect(snapshots()).toHaveLength(3)
  })

  test("with only the engine active, the collector keeps one timer, the checkpoint's", () => {
    start()
    expect(timers.size).toBe(1)
    advance(60 * 60_000)
    expect(timers.size).toBe(1)
  })

  test("a later snapshot does not make an old battery reading look fresh", () => {
    connectLive({batteryLevel: 80})
    start()
    const measuredAt = clock.wall
    advance(15 * 60_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.observedAt).toBe(iso(clock.wall))
    expect(latest.payload.glasses?.battery).toMatchObject({level: 80, observedAt: iso(measuredAt)})
  })

  test("a battery reading taken on the way is dated when it was seen", () => {
    connectLive({batteryLevel: 80})
    start()
    advance(60_000)
    glassesStore.setState({batteryLevel: 78})
    const seenAt = clock.wall
    advance(15 * 60_000)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.battery).toMatchObject({
      level: 78,
      observedAt: iso(seenAt),
    })
  })

  test("the last battery reading keeps its own time once the glasses have disconnected", () => {
    connectLive({batteryLevel: 80})
    start()
    const measuredAt = clock.wall
    advance(10 * 60_000)
    disconnectLive()
    advance(5_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.payload.glasses?.connection.state).toBe("disconnected")
    expect(latest.payload.glasses?.battery).toEqual({
      state: "measured",
      observedAt: iso(measuredAt),
      level: 80,
      charging: false,
    })
  })
})

describe("glasses that are away", () => {
  /**
   * What a phone does all day while its paired glasses are out of range: it scans for them, tries to connect, gives
   * up, and tries again, every 30 s. While it tries, the native layer names the glasses it is looking for, and clears
   * them when it gives up; the last battery reading stays in the store.
   */
  function retry(minutes: number): void {
    const end = clock.mono + minutes * 60_000
    while (clock.mono < end) {
      glassesStore.setState({connection: {state: "scanning"}})
      glassesStore.setState({deviceModel: "Mentra Live", bluetoothName: "MENTRA_LIVE_BLE_1234"})
      advance(3_000)
      glassesStore.setState({connection: {state: "connecting"}})
      advance(26_000)
      glassesStore.setState({connection: {state: "disconnected"}, ...IDENTITY_CLEARED})
      advance(1_000)
    }
  }

  test("an hour of reconnect attempts is a handful of records, not one for every attempt", () => {
    connectLive()
    start()
    advance(90_000)
    const leftAt = clock.wall
    disconnectLive()
    retry(60)
    const sinceLeaving = all().filter((record) => Date.parse(record.observedAt) >= leftAt)
    // The disconnect itself (Phase 12: one event, however many attempts follow), the disconnect's snapshot, the
    // checkpoint that ends the connection, and a checkpoint every 15 minutes.
    expect(sinceLeaving.map((record) => record.kind)).toEqual([
      "connection_event",
      "usage_checkpoint",
      "snapshot",
      "usage_checkpoint",
      "usage_checkpoint",
      "usage_checkpoint",
      "usage_checkpoint",
    ])
  })

  test("a phone that starts with its glasses away writes no snapshot for its attempts", () => {
    glassesStore.setState({connection: {state: "scanning"}, deviceModel: "Mentra Live"})
    start()
    retry(60)
    expect(snapshots()).toHaveLength(1)
    expect(checkpoints()).toHaveLength(4)
  })

  test("a disconnect followed at once by an attempt is described as a disconnect of the pair that left", () => {
    connectLive()
    start()
    advance(60_000)
    const leftAt = clock.wall
    disconnectLive()
    advance(500)
    retry(1)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.observedAt).toBe(iso(leftAt))
    expect(latest.deviceBinding).toEqual({
      kind: "serial",
      manufacturer: "Mentra",
      product: "Mentra Live",
      serial: "SN-LIVE-1",
    })
    expect(latest.payload.glasses?.connection).toEqual({state: "disconnected", observedAt: iso(leftAt)})
  })

  test("the glasses coming back is a snapshot, and leaving again another", () => {
    connectLive()
    start()
    disconnectLive()
    retry(10)
    expect(snapshots()).toHaveLength(2)
    connectLive()
    advance(5_000)
    expect(snapshots()).toHaveLength(3)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.connection.state).toBe("connected")
    disconnectLive()
    advance(5_000)
    expect(snapshots()).toHaveLength(4)
  })

  test("a link that flaps is still at most one snapshot every two seconds", () => {
    connectLive()
    start()
    for (let flap = 0; flap < 30; flap += 1) {
      disconnectLive()
      advance(500)
      connectLive()
      advance(500)
    }
    advance(5_000)
    // 35 s of flapping, start included.
    expect(snapshots().length).toBeLessThanOrEqual(19)
  })
})

describe("the phone's battery", () => {
  const phoneBatteryOf = (record: Kind<"snapshot"> | undefined) => record?.payload.phone.battery

  test("is asked for at start and on each checkpoint wake-up, with no timer of its own", () => {
    start()
    expect(phoneBattery.refreshes).toBe(1)
    expect(timers.size).toBe(1)
    advance(60 * 60_000)
    expect(phoneBattery.refreshes).toBe(5)
    expect(timers.size).toBe(1)
  })

  test("no reading yet is unknown, with no level, and keeps the time it was first seen", () => {
    phoneBattery.value = null
    start()
    const seenAt = clock.wall
    expect(phoneBatteryOf(snapshots()[0])).toEqual({state: "unknown", observedAt: iso(seenAt)})
    setAppState("active")
    advance(15 * 60_000)
    expect(snapshots().length).toBeGreaterThan(1)
    expect(phoneBatteryOf(snapshots().at(-1))).toEqual({state: "unknown", observedAt: iso(seenAt)})
  })

  test.each([
    ["not a number", Number.NaN],
    ["below 0", -1],
    ["above 100", 150],
  ])("a level %s is unknown, never a number", (_name, level) => {
    phoneBattery.value = {level, charging: false}
    start()
    expect(phoneBatteryOf(snapshots()[0])).toEqual({state: "unknown", observedAt: iso(clock.wall)})
  })

  test("the first reading after an unknown one is worth a snapshot", () => {
    phoneBattery.value = null
    start()
    advance(60_000)
    phoneBattery.land({level: 0, charging: true})
    advance(2_000)
    expect(snapshots()).toHaveLength(2)
    expect(phoneBatteryOf(snapshots()[1])).toEqual({
      state: "measured",
      observedAt: iso(clock.wall - 2_000),
      level: 0,
      charging: true,
    })
  })

  test("a phone that cannot report one is unsupported, and no record claims phone_battery", () => {
    phoneBattery.value = "unsupported"
    connectLive()
    start()
    collector.flushCheckpoint()
    expect(phoneBatteryOf(snapshots()[0])).toEqual({state: "unsupported", observedAt: iso(clock.wall)})
    for (const record of all()) expect(record.capabilities).not.toContain("phone_battery")
  })

  test("a phone that reports one claims phone_battery on every record, with or without glasses", () => {
    start()
    collector.flushCheckpoint()
    connectLive()
    advance(5_000)
    collector.flushCheckpoint()
    for (const record of all()) expect(record.capabilities).toContain("phone_battery")
  })

  test("a move of under 5 points is not worth a snapshot; 5 points and a charging change are", () => {
    start()
    phoneBattery.land({level: 60, charging: false})
    advance(5_000)
    expect(snapshots()).toHaveLength(1)
    phoneBattery.land({level: 59, charging: false})
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    expect(phoneBatteryOf(snapshots()[1])).toMatchObject({level: 59})
    phoneBattery.land({level: 59, charging: true})
    advance(5_000)
    expect(snapshots()).toHaveLength(3)
    expect(phoneBatteryOf(snapshots()[2])).toMatchObject({level: 59, charging: true})
  })

  test("a reading that lands in a burst is one snapshot", () => {
    start()
    phoneBattery.land({level: 50, charging: false})
    phoneBattery.land({level: 50, charging: true})
    phoneBattery.land({level: 51, charging: true})
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    expect(phoneBatteryOf(snapshots()[1])).toMatchObject({level: 51, charging: true})
  })

  test("with only the engine active, a phone draining all day writes a snapshot per 5 points, not per reading", () => {
    phoneBattery.value = {level: 100, charging: false}
    start()
    for (let quarter = 1; quarter <= 96; quarter++) {
      advance(15 * 60_000)
      phoneBattery.land({level: 100 - quarter, charging: false})
    }
    advance(5_000)
    expect(checkpoints()).toHaveLength(96)
    // The one at start, then one for each 5 points down to 4%.
    expect(snapshots()).toHaveLength(1 + Math.floor(96 / 5))
  })

  test("a later snapshot does not make an old phone reading look fresh", () => {
    setAppState("active", false)
    start()
    const measuredAt = clock.wall
    advance(15 * 60_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.observedAt).toBe(iso(clock.wall))
    expect(phoneBatteryOf(latest)).toMatchObject({level: 64, observedAt: iso(measuredAt)})
  })

  test("a reading that lands after stop changes nothing", () => {
    start()
    collector.stop("engine_stopped")
    const before = all().length
    phoneBattery.land({level: 10, charging: true})
    advance(5_000)
    expect(all()).toHaveLength(before)
  })

  test("a source that throws is unknown, and nothing breaks", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const fragile = createFleetCollector({
      queue,
      now: () => clock.wall,
      monotonic: () => clock.mono,
      phoneBattery: {
        read: () => {
          throw new Error("boom")
        },
        refresh: () => {
          throw new Error("boom")
        },
        subscribe: () => () => {},
      },
    })
    try {
      expect(() => fragile.start({partition: PARTITION, collectorSessionId: SESSION})).not.toThrow()
      expect(phoneBatteryOf(snapshots()[0])).toEqual({state: "unknown", observedAt: iso(clock.wall)})
      expect(() => advance(15 * 60_000)).not.toThrow()
    } finally {
      fragile.stop("engine_stopped")
      warn.mockRestore()
    }
  })
})

describe("capabilities", () => {
  test("with glasses connected the phone measures all of them", () => {
    connectLive()
    start()
    expect([...snapshots()[0].capabilities].sort()).toEqual([...FLEET_CAPABILITIES].sort())
    collector.flushCheckpoint()
    expect([...checkpoints()[0].capabilities].sort()).toEqual([...FLEET_CAPABILITIES].sort())
  })

  test("without glasses it lists only what it can measure, and never battery or versions", () => {
    start()
    collector.flushCheckpoint()
    for (const record of all()) {
      expect(record.capabilities).toContain("engine_active")
      expect(record.capabilities).toContain("app_foreground")
      expect(record.capabilities).toContain("miniapp_execution")
      expect(record.capabilities).not.toContain("glasses_battery")
      expect(record.capabilities).not.toContain("glasses_versions")
    }
  })
})

describe("glasses that cannot report a battery", () => {
  /** A collector for which `model` is a model without battery reporting. */
  function withoutBattery(model = "Mentra Live"): void {
    collector = createFleetCollector({
      queue,
      now: () => clock.wall,
      monotonic: () => clock.mono,
      modelsWithoutBattery: new Set([model]),
    })
  }

  test("have an unsupported battery, and no record while they are connected claims glasses_battery", () => {
    withoutBattery()
    connectLive({batteryLevel: -1})
    start()
    collector.flushCheckpoint()
    expect(snapshots()[0].payload.glasses?.battery).toEqual({state: "unsupported", observedAt: iso(clock.wall)})
    const measured = FLEET_CAPABILITIES.filter((capability) => capability !== "glasses_battery").sort()
    expect(all().map((record) => record.kind)).toEqual(["snapshot", "usage_checkpoint"])
    for (const record of all()) expect([...record.capabilities].sort()).toEqual(measured)
  })

  test("a level left in the store is not taken for theirs, and its changes are no reason for a snapshot", () => {
    withoutBattery()
    connectLive({batteryLevel: 80, charging: true})
    start()
    expect(snapshots()[0].payload.glasses?.battery?.state).toBe("unsupported")
    glassesStore.setState({batteryLevel: 20, charging: false})
    advance(5_000)
    expect(snapshots()).toHaveLength(1)
  })

  test("stay unsupported once disconnected, which is no reason for a new 15-minute snapshot", () => {
    withoutBattery()
    connectLive()
    start()
    disconnectLive()
    advance(5_000)
    expect(snapshots()).toHaveLength(2)
    expect(snapshots()[1].payload.glasses?.battery?.state).toBe("unsupported")
    advance(2 * 60 * 60_000)
    expect(snapshots()).toHaveLength(2)
  })

  test("other models are measured as before", () => {
    withoutBattery("Even Realities G1")
    connectLive()
    start()
    expect(snapshots()[0].payload.glasses?.battery).toMatchObject({state: "measured", level: 80})
    expect(snapshots()[0].capabilities).toContain("glasses_battery")
  })

  test("a model that reports a battery but has not yet is unknown, and still claims to measure it", () => {
    connectLive({batteryLevel: -1})
    start()
    expect(snapshots()[0].payload.glasses?.battery?.state).toBe("unknown")
    expect(snapshots()[0].capabilities).toContain("glasses_battery")
  })

  test.each([
    "Even Realities G1",
    "Even Realities G2",
    "Mentra Live",
    "Mentra Display",
    "Mentra Mach1",
    "Vuzix Z100",
    "NIMO",
    "AR99",
  ])("%s reports its battery: no model the SDK connects today is without one", (model) => {
    connectLive({deviceModel: model})
    start()
    expect(snapshots()[0].payload.glasses?.battery).toMatchObject({state: "measured", level: 80})
    expect(snapshots()[0].capabilities).toContain("glasses_battery")
  })
})

// --- launches and photos ----------------------------------------------------------------------------------------

describe("launches", () => {
  test("a user start and an automatic start are recorded as given", () => {
    start()
    fleetEvents.launch({
      packageName: "com.mentra.notes",
      miniappName: "Notes",
      versionName: "1.0.30",
      start: "user",
      outcome: "started",
    })
    fleetEvents.launch({packageName: "com.mentra.notes", start: "automatic", outcome: "started"})
    const [first, second] = ofKind("miniapp_launch")
    expect(first.payload).toEqual({
      packageName: "com.mentra.notes",
      miniappName: "Notes",
      versionName: "1.0.30",
      start: "user",
      outcome: "started",
    })
    expect(second.payload).toEqual({packageName: "com.mentra.notes", start: "automatic", outcome: "started"})
    expect(first.observedAt).toBe(iso(clock.wall))
  })

  test("a failed start is recorded as failed", () => {
    start()
    fleetEvents.launch({packageName: "com.a", start: "user", outcome: "failed"})
    expect(ofKind("miniapp_launch")[0].payload.outcome).toBe("failed")
  })

  test("a dev app's launch is the developer's, never Fleet's", () => {
    start()
    fleetEvents.launch({packageName: "com.mentra.notes@dev", start: "user", outcome: "started"})
    fleetEvents.launch({packageName: "com.mentra.notes@local", start: "user", outcome: "started"})
    expect(ofKind("miniapp_launch")).toHaveLength(0)
  })

  test("a launch without a package is ignored", () => {
    start()
    fleetEvents.launch({packageName: "  ", start: "user", outcome: "started"})
    expect(ofKind("miniapp_launch")).toHaveLength(0)
  })

  test("launches the engine made before the run could listen are recorded when it starts, when they happened", () => {
    // A miniapp restored after a process death, while the account was still being resolved.
    const restoredAt = clock.wall
    const now = spyOn(Date, "now").mockReturnValue(restoredAt)
    try {
      fleetEvents.launchUnlessClaimed({packageName: "com.mentra.notes", start: "automatic", outcome: "started"})
    } finally {
      now.mockRestore()
    }
    miniappRunningRegistry.add("com.mentra.notes")
    advance(30_000)
    start()
    const [launch] = ofKind("miniapp_launch")
    expect(launch.payload).toEqual({packageName: "com.mentra.notes", start: "automatic", outcome: "started"})
    expect(launch.observedAt).toBe(iso(restoredAt))
    // After the start snapshot, in the run's own sequence.
    expect(all().map((record) => record.kind)).toEqual(["snapshot", "miniapp_launch"])
    // Taken once: a later run does not hear it again.
    collector.stop("engine_stopped")
    start(PARTITION, "COLLECTOR-SESSION-2")
    expect(ofKind("miniapp_launch")).toHaveLength(1)
  })
})

/** An inventory source the tests drive. `listing` null is a phone whose registry has not been read yet. */
function fakeInventory(initial: InstalledMiniapp[] | null) {
  const source = {
    listing: initial,
    listeners: new Set<() => void>(),
    list: () => source.listing,
    subscribe(listener: () => void) {
      source.listeners.add(listener)
      return () => void source.listeners.delete(listener)
    },
    change(listing: InstalledMiniapp[] | null) {
      source.listing = listing
      for (const listener of [...source.listeners]) listener()
    },
  }
  return source satisfies InventorySource & Record<string, unknown>
}

const NOTES: InstalledMiniapp = {
  packageName: "com.mentra.notes",
  versionName: "1.0.30",
  digest: "sha256:aaaa",
  reasons: ["bundled"],
}
const WEATHER: InstalledMiniapp = {
  packageName: "com.acme.weather",
  versionName: "2.1.0",
  digest: "sha256:bbbb",
  reasons: ["explicit", "assignment"],
}

describe("the miniapp inventory", () => {
  const inventories = (partition = PARTITION) => ofKind("miniapp_inventory", partition)
  function collectorFor(source: InventorySource): void {
    collector.stop("engine_stopped")
    collector = createFleetCollector({queue, now: () => clock.wall, monotonic: () => clock.mono, inventory: source})
  }

  test("is sent when the collector starts, sorted by package, with each miniapp's version, digest and reasons", () => {
    collectorFor(fakeInventory([NOTES, WEATHER]))
    start()
    const [inventory] = inventories()
    expect(inventory.payload.miniapps).toEqual([
      {
        packageName: "com.acme.weather",
        versionName: "2.1.0",
        digest: "sha256:bbbb",
        reasons: ["explicit", "assignment"],
      },
      {packageName: "com.mentra.notes", versionName: "1.0.30", digest: "sha256:aaaa", reasons: ["bundled"]},
    ])
    expect(inventory.observedAt).toBe(iso(clock.wall))
  })

  test("is not part of any snapshot", () => {
    collectorFor(fakeInventory([NOTES]))
    start()
    advance(20 * 60_000)
    connectLive()
    advance(10_000)
    expect(snapshots().length).toBeGreaterThan(1)
    for (const snapshot of snapshots()) expect(Object.keys(snapshot.payload)).not.toContain("miniapps")
    expect(inventories()).toHaveLength(1)
  })

  test("is sent again when the inventory changes, once for a burst, and not when nothing in it changed", () => {
    const source = fakeInventory([NOTES])
    collectorFor(source)
    start()
    source.change([NOTES, WEATHER])
    source.change([NOTES, {...WEATHER, digest: "sha256:cccc"}])
    expect(inventories()).toHaveLength(1)
    advance(2_000)
    expect(inventories()).toHaveLength(2)
    expect(inventories()[1].payload.miniapps.map((app) => app.digest)).toEqual(["sha256:cccc", "sha256:aaaa"])
    // A change that lists the same thing, in another order, says nothing new.
    source.change([{...WEATHER, digest: "sha256:cccc"}, NOTES])
    advance(5_000)
    expect(inventories()).toHaveLength(2)
    // A removal is a change too, down to an empty phone.
    source.change([])
    advance(2_000)
    expect(inventories()[2].payload.miniapps).toEqual([])
  })

  test("a new reason is a change; reasons are kept apart from each other and in the contract's order", () => {
    const source = fakeInventory([{...WEATHER, reasons: ["assignment", "explicit", "assignment"]}])
    collectorFor(source)
    start()
    expect(inventories()[0].payload.miniapps[0].reasons).toEqual(["explicit", "assignment"])
    source.change([{...WEATHER, reasons: ["explicit"]}])
    advance(2_000)
    expect(inventories()[1].payload.miniapps[0].reasons).toEqual(["explicit"])
  })

  test("a new run is told again, even if nothing changed since the last one", () => {
    collectorFor(fakeInventory([NOTES]))
    start()
    collector.stop("account_changed")
    start(OTHER_PARTITION, "COLLECTOR-SESSION-2")
    expect(inventories(PARTITION)).toHaveLength(1)
    expect(inventories(OTHER_PARTITION)).toHaveLength(1)
  })

  test("a source that does not know yet sends nothing, and the first listing is sent when it arrives", () => {
    const source = fakeInventory(null)
    collectorFor(source)
    start()
    expect(inventories()).toHaveLength(0)
    source.change([NOTES])
    advance(2_000)
    expect(inventories()).toHaveLength(1)
  })

  test("the app's source, once set, is read by the collector and counts as a change", () => {
    collector.stop("engine_stopped")
    collector = createFleetCollector({queue, now: () => clock.wall, monotonic: () => clock.mono})
    start()
    expect(inventories()).toHaveLength(0)
    const source = fakeInventory([NOTES])
    setFleetInventorySource(source)
    try {
      advance(2_000)
      expect(inventories()).toHaveLength(1)
      source.change([NOTES, WEATHER])
      advance(2_000)
      expect(inventories()).toHaveLength(2)
    } finally {
      setFleetInventorySource(null)
    }
    advance(10_000)
    expect(source.listeners.size).toBe(0)
  })

  test("a miniapp that cannot be described is left out, not allowed to sink the rest", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      collectorFor(
        fakeInventory([
          NOTES,
          {...WEATHER, packageName: "  "},
          {...WEATHER, packageName: "com.a", reasons: []},
          {...WEATHER, packageName: "com.b", digest: ""},
          {...WEATHER, packageName: "com.c", reasons: ["unknown" as never]},
        ]),
      )
      start()
      expect(inventories()[0].payload.miniapps.map((app) => app.packageName)).toEqual(["com.mentra.notes"])
    } finally {
      warn.mockRestore()
    }
  })

  test("one entry per package, and no more than the contract's 500", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const many = Array.from({length: 520}, (_, i) => ({
        ...NOTES,
        packageName: `com.example.app${String(i).padStart(4, "0")}`,
      }))
      collectorFor(fakeInventory([...many, {...many[0], versionName: "9.9.9"}]))
      start()
      const [inventory] = inventories()
      expect(inventory.payload.miniapps).toHaveLength(FLEET_LIMITS.maxInventoryMiniapps)
      expect(inventory.payload.miniapps[0].versionName).toBe("9.9.9")
    } finally {
      warn.mockRestore()
    }
  })

  test("a source that throws never breaks the collector", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const source = fakeInventory([NOTES])
      source.list = () => {
        throw new Error("registry unavailable")
      }
      collectorFor(source)
      expect(() => start()).not.toThrow()
      expect(snapshots()).toHaveLength(1)
      expect(() => source.change([NOTES])).not.toThrow()
      expect(() => advance(2_000)).not.toThrow()
    } finally {
      warn.mockRestore()
    }
  })

  test("stopping cancels a pending inventory and the subscription", () => {
    const source = fakeInventory([NOTES])
    collectorFor(source)
    start()
    source.change([NOTES, WEATHER])
    collector.stop("engine_stopped")
    advance(10_000)
    expect(inventories()).toHaveLength(1)
    expect(source.listeners.size).toBe(0)
  })
})

describe("photos", () => {
  test("the stages of one photo share one operation ID and the glasses' binding", () => {
    connectLive()
    start()
    fleetEvents.photo({operationId: "req-123", stage: "requested"})
    fleetEvents.photo({operationId: "req-123", stage: "captured"})
    fleetEvents.photo({operationId: "req-123", stage: "delivered"})
    const photos = ofKind("photo_operation")
    expect(photos.map((p) => p.payload.stage)).toEqual(["requested", "captured", "delivered"])
    expect(new Set(photos.map((p) => p.operationId))).toEqual(new Set(["req-123"]))
    for (const photo of photos) {
      expect(photo.deviceBinding).toEqual({
        kind: "serial",
        manufacturer: "Mentra",
        product: "Mentra Live",
        serial: "SN-LIVE-1",
      })
    }
  })

  test("a failure names the stage it reached", () => {
    connectLive()
    start()
    fleetEvents.photo({operationId: "req-9", stage: "requested"})
    fleetEvents.photo({operationId: "req-9", stage: "failed", failedStage: "requested"})
    const failed = ofKind("photo_operation")[1]
    expect(failed.payload).toEqual({stage: "failed", failedStage: "requested"})
  })

  test("a failure that does not say where defaults to the requested stage, and a failedStage on a success is dropped", () => {
    connectLive()
    start()
    fleetEvents.photo({operationId: "req-9", stage: "failed"})
    fleetEvents.photo({operationId: "req-10", stage: "captured", failedStage: "requested"})
    const [failed, captured] = ofKind("photo_operation")
    expect(failed.payload).toEqual({stage: "failed", failedStage: "requested"})
    expect(captured.payload).toEqual({stage: "captured"})
  })

  test("a photo with no glasses known is not recorded", () => {
    start()
    fleetEvents.photo({operationId: "req-1", stage: "requested"})
    expect(ofKind("photo_operation")).toHaveLength(0)
  })

  test("an operation ID the contract would refuse is not recorded", () => {
    connectLive()
    start()
    fleetEvents.photo({operationId: "has spaces", stage: "requested"})
    fleetEvents.photo({operationId: "x".repeat(129), stage: "requested"})
    fleetEvents.photo({operationId: "", stage: "requested"})
    expect(ofKind("photo_operation")).toHaveLength(0)
  })

  test("a photo taken just as the glasses disconnect still has the binding they had", () => {
    connectLive()
    start()
    disconnectLive()
    fleetEvents.photo({operationId: "req-5", stage: "failed", failedStage: "requested"})
    expect(ofKind("photo_operation")[0].deviceBinding).toMatchObject({kind: "serial", serial: "SN-LIVE-1"})
  })
})

// --- one pair after another, simulated glasses, the seven-day cap ---------------------------------------------------

describe("a second pair of the same model", () => {
  /** Another Mentra Live: no usable serial, its own address and name, and only some of the versions A had. */
  const LIVE_B = {
    serialNumber: "0000000000",
    bluetoothMacAddress: "66:55:44:33:22:11",
    bluetoothName: "MENTRA_LIVE_BLE_9999",
    appVersion: "live-9",
    buildNumber: "900",
    mtkFirmwareVersion: "",
    besFirmwareVersion: "",
    androidVersion: "13",
    firmwareVersion: "",
  }

  function bindingOf(record: Kind<"usage_checkpoint">) {
    return entry(record, "glasses_connection")?.deviceBinding
  }

  test("is not bound to the first pair's serial in its usage", () => {
    start()
    connectLive()
    advance(60_000)
    disconnectLive()
    advance(5_000)
    const bConnectedAt = clock.wall
    connectLive(LIVE_B)
    advance(60_000)

    const list = checkpoints()
    const first = list.find((c) => entry(c, "glasses_connection"))
    const latest = list.at(-1) as Kind<"usage_checkpoint">
    expect(bindingOf(first as Kind<"usage_checkpoint">)).toMatchObject({kind: "serial", serial: "SN-LIVE-1"})
    expect(bindingOf(latest)).toMatchObject({kind: "provisional", product: "Mentra Live"})
    expect(entry(latest, "glasses_connection")?.activitySessionId).not.toBe(
      entry(first as Kind<"usage_checkpoint">, "glasses_connection")?.activitySessionId,
    )
    // Nothing recorded since B connected names A's serial.
    const afterwards = JSON.stringify(all().filter((record) => Date.parse(record.observedAt) >= bConnectedAt))
    expect(afterwards).not.toContain("SN-LIVE-1")
  })

  test("is not bound to the first pair's serial in its photos", () => {
    start()
    connectLive()
    disconnectLive()
    connectLive(LIVE_B)
    fleetEvents.photo({operationId: "req-b", stage: "requested"})
    // B shows no serial: its photo waits until B is identified without one.
    expect(ofKind("photo_operation")).toHaveLength(0)
    advance(60_000)
    const [photo] = ofKind("photo_operation")
    expect(photo.deviceBinding).toMatchObject({kind: "provisional", product: "Mentra Live"})
    expect(JSON.stringify(photo)).not.toContain("SN-LIVE-1")
  })

  test("a pair swapped in place, with no disconnect in between, is not the first pair either", () => {
    start()
    connectLive()
    connectLive(LIVE_B)
    fleetEvents.photo({operationId: "req-b", stage: "requested"})
    advance(65_000)
    expect(ofKind("photo_operation")[0].deviceBinding).toMatchObject({kind: "provisional"})
    expect(bindingOf(checkpoints().at(-1) as Kind<"usage_checkpoint">)).toMatchObject({kind: "provisional"})
    // Nor does it get the first pair's versions: B reports none for the MTK and BES.
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.firmware).toEqual({apk: "live-9 (900)", os: "13"})
  })

  test("does not inherit the first pair's versions", () => {
    start()
    connectLive()
    advance(10_000)
    disconnectLive()
    advance(5_000)
    connectLive(LIVE_B)
    advance(65_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.deviceBinding).toMatchObject({kind: "provisional"})
    expect(latest.payload.glasses?.firmware).toEqual({apk: "live-9 (900)", os: "13"})
  })

  test("while it is still connecting, nothing about it is attributed to the pair that was there before", () => {
    start()
    connectLive()
    advance(10_000)
    disconnectLive()
    advance(5_000)
    const connectingAt = clock.wall
    glassesStore.setState({connection: {state: "connecting"}}) // the next pair, not yet identified
    advance(5_000)
    expect(all().filter((record) => Date.parse(record.observedAt) >= connectingAt)).toEqual([])
    fleetEvents.photo({operationId: "req-x", stage: "requested"})
    expect(ofKind("photo_operation")).toHaveLength(0)
    // Connected but not yet identified: still nothing claimed about whose it is.
    glassesStore.setState({connection: {state: "connected", fullyBooted: false}})
    advance(5_000)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses).toBeUndefined()
  })

  test("does not inherit the first pair's battery reading, even when it shows the same level", () => {
    start()
    connectLive({batteryLevel: 80})
    advance(10 * 60_000)
    disconnectLive()
    advance(5_000)
    // The native layer leaves the battery in the store, and B happens to show the same level and charging state.
    connectLive({...LIVE_B, batteryLevel: 80})
    const bConnectedAt = clock.wall
    advance(15 * 60_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.deviceBinding).toMatchObject({kind: "provisional"})
    expect(latest.payload.glasses?.battery).toEqual({
      state: "measured",
      observedAt: iso(bConnectedAt),
      level: 80,
      charging: false,
    })
  })

  test("a pair swapped in place does not inherit the first pair's battery reading either", () => {
    start()
    connectLive({batteryLevel: 80})
    advance(10 * 60_000)
    connectLive({...LIVE_B, batteryLevel: 80})
    const bSeenAt = clock.wall
    advance(15 * 60_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.deviceBinding).toMatchObject({kind: "provisional"})
    expect(latest.payload.glasses?.battery).toMatchObject({level: 80, observedAt: iso(bSeenAt)})
  })

  test("the same pair coming back is the same device", () => {
    start()
    connectLive(LIVE_B)
    advance(60_000)
    const first = bindingOf(checkpoints().at(-1) as Kind<"usage_checkpoint">)
    disconnectLive()
    advance(5_000)
    connectLive(LIVE_B)
    advance(60_000)
    expect(bindingOf(checkpoints().at(-1) as Kind<"usage_checkpoint">)).toEqual(first as never)
  })

  test("a serial that arrives for the same pair is kept through a later blank one", () => {
    start()
    connectLive({serialNumber: ""})
    glassesStore.setState({serialNumber: "SN-ARRIVED"})
    glassesStore.setState({serialNumber: ""}) // the same pair, the serial gone blank mid-connection
    fleetEvents.photo({operationId: "req-s", stage: "requested"})
    expect(ofKind("photo_operation")[0].deviceBinding).toMatchObject({kind: "serial", serial: "SN-ARRIVED"})
  })
})

describe("one pair of Mentra Live, connection after connection", () => {
  /**
   * A connection as the Bluetooth SDK makes it: it names the glasses "Mentra Live" and learns their Bluetooth name while
   * connecting, and they are connected before their glasses client answers. Its first version message then names the
   * hardware variant as the model, and its last brings the glasses' Bluetooth address and, if they have one, their
   * serial number, the address applied first.
   */
  function connectAsTheSdkDoes(pair: {serial: string; address: string; name: string}, beforeVersions?: () => void) {
    glassesStore.setState({connection: {state: "connecting"}, bluetoothName: pair.name})
    if (!glassesStore.getState().deviceModel) glassesStore.setState({deviceModel: "Mentra Live"})
    glassesStore.setState({
      connection: {state: "connected", fullyBooted: true},
      appVersion: "",
      buildNumber: "",
      mtkFirmwareVersion: "",
      besFirmwareVersion: "",
      batteryLevel: 80,
    })
    beforeVersions?.()
    advance(300)
    glassesStore.setState({deviceModel: "K900", appVersion: "live-2", buildNumber: "200", androidVersion: "11"})
    advance(100)
    glassesStore.setState({bluetoothMacAddress: pair.address})
    if (pair.serial) glassesStore.setState({serialNumber: pair.serial})
    glassesStore.setState({mtkFirmwareVersion: "mtk-1", besFirmwareVersion: "bes-1"})
  }
  /** The link drops: the serial and the address go, the model the glasses gave and the name stay. */
  function linkLoss() {
    glassesStore.setState({connection: {state: "disconnected"}, serialNumber: "", bluetoothMacAddress: ""})
  }
  const NO_SERIAL = {serial: "", address: "1C:2B:3A:00:00:01", name: "MENTRA_LIVE_BLE_0001"}
  const WITH_SERIAL = {serial: "ML394037B", address: "1C:2B:3A:00:00:02", name: "MENTRA_LIVE_BLE_0002"}

  /** Every glasses binding any record carries. */
  function bindings(): string[] {
    const found = new Set<string>()
    for (const record of all()) {
      if (record.kind === "usage_checkpoint") {
        for (const session of record.payload.sessions) {
          if (session.deviceBinding) found.add(JSON.stringify(session.deviceBinding))
        }
      } else if ((record.kind === "snapshot" || record.kind === "photo_operation") && record.deviceBinding) {
        found.add(JSON.stringify(record.deviceBinding))
      }
    }
    return [...found]
  }

  test("glasses without a serial are one device across reconnects, from their first report", () => {
    miniappRunningRegistry.add("com.a")
    start()
    // Something else ends a moment after the glasses connect, before they have said who they are.
    connectAsTheSdkDoes(NO_SERIAL, () => miniappRunningRegistry.remove("com.a"))
    advance(90_000)
    fleetEvents.photo({operationId: "req-1", stage: "requested"})
    linkLoss()
    advance(20_000)
    connectAsTheSdkDoes(NO_SERIAL)
    advance(90_000)
    fleetEvents.photo({operationId: "req-2", stage: "requested"})
    collector.stop("engine_stopped")

    expect(bindings()).toHaveLength(1)
    expect(JSON.parse(bindings()[0])).toMatchObject({kind: "provisional", product: "Mentra Live"})
    const sessions = checkpoints()
      .flatMap((c) => c.payload.sessions)
      .filter((session) => session.activity === "glasses_connection" && session.ended)
    expect(sessions).toHaveLength(2)
  })

  test("the same glasses after the app restarts are still the same device", () => {
    start()
    connectAsTheSdkDoes(NO_SERIAL)
    advance(60_000)
    collector.stop("engine_stopped")
    start(PARTITION, "COLLECTOR-SESSION-2")
    advance(60_000)
    expect(bindings()).toHaveLength(1)
  })

  test("glasses with a serial are bound by it from their first report, even one that comes before the serial", () => {
    miniappRunningRegistry.add("com.a")
    start()
    connectAsTheSdkDoes(WITH_SERIAL, () => miniappRunningRegistry.remove("com.a"))
    advance(90_000)
    linkLoss()
    advance(20_000)
    connectAsTheSdkDoes(WITH_SERIAL)
    advance(90_000)
    collector.stop("engine_stopped")

    expect(bindings().map((binding) => JSON.parse(binding))).toEqual([
      {kind: "serial", manufacturer: "Mentra", product: "Mentra Live", serial: "ML394037B"},
    ])
  })

  test("the hardware variant the glasses report is still Mentra Live", () => {
    start()
    connectAsTheSdkDoes(WITH_SERIAL)
    advance(5_000)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.payload.glasses?.model).toBe("Mentra Live")
    expect(latest.deviceBinding).toEqual({
      kind: "serial",
      manufacturer: "Mentra",
      product: "Mentra Live",
      serial: "ML394037B",
    })
  })

  test("a photo taken before the glasses have said who they are is recorded against them once they have", () => {
    start()
    let requestedAt = 0
    connectAsTheSdkDoes(WITH_SERIAL, () => {
      requestedAt = clock.wall
      fleetEvents.photo({operationId: "req-early", stage: "requested"})
      expect(ofKind("photo_operation")).toHaveLength(0)
    })
    const [photo] = ofKind("photo_operation")
    expect(photo.observedAt).toBe(iso(requestedAt))
    expect(photo.deviceBinding).toMatchObject({kind: "serial", serial: "ML394037B"})
  })

  test("glasses that never show a serial are identified 15 s into the connection", () => {
    start()
    connectAsTheSdkDoes(NO_SERIAL, () => fleetEvents.photo({operationId: "req-n", stage: "requested"}))
    advance(10_000)
    expect(ofKind("photo_operation")).toHaveLength(0)
    expect(snapshots().every((snapshot) => snapshot.deviceBinding === undefined)).toBe(true)
    advance(60_000)
    expect(ofKind("photo_operation")[0].deviceBinding).toMatchObject({kind: "provisional", product: "Mentra Live"})
    expect((snapshots().at(-1) as Kind<"snapshot">).deviceBinding).toMatchObject({kind: "provisional"})
    expect(entry(checkpoints().at(-1) as Kind<"usage_checkpoint">, "glasses_connection")?.deviceBinding).toMatchObject({
      kind: "provisional",
    })
  })

  test("a link loss keeps the pair that left, though the model and name stay behind", () => {
    start()
    connectAsTheSdkDoes(WITH_SERIAL)
    advance(30_000)
    linkLoss()
    fleetEvents.photo({operationId: "req-l", stage: "failed", failedStage: "requested"})
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.payload.glasses?.connection.state).toBe("disconnected")
    expect(latest.deviceBinding).toMatchObject({kind: "serial", serial: "ML394037B"})
    expect(ofKind("photo_operation")[0].deviceBinding).toMatchObject({kind: "serial", serial: "ML394037B"})
  })

  test("another phone binds the same glasses with its own provisional identity", () => {
    start()
    connectAsTheSdkDoes(NO_SERIAL)
    advance(60_000)
    collector.stop("engine_stopped")
    const first = bindings()
    resetFakeMmkv() // another phone: its own store, its own phone ID
    queue = createFleetQueue(new MemoryFleetStore(), {now: () => clock.wall})
    collector = createFleetCollector({queue, now: () => clock.wall, monotonic: () => clock.mono})
    start()
    advance(60_000)
    expect(bindings()).toHaveLength(1)
    expect(bindings()).not.toEqual(first)
  })
})

describe("a disconnect in the order the native layer does it", () => {
  /**
   * `DeviceManager.disconnect()` clears the glasses' identity field by field while the connection still says
   * connected, and only then sets it to disconnected; the store sees each step as an update of its own.
   */
  function nativeDisconnect(steps: {between?: () => void} = {}) {
    glassesStore.setState({deviceModel: ""})
    steps.between?.()
    glassesStore.setState({serialNumber: ""})
    glassesStore.setState({bluetoothMacAddress: "", leftMacAddress: "", bluetoothName: ""})
    glassesStore.setState({connection: {state: "disconnected"}})
  }

  test("the connection's session, a photo failing at the disconnect and the snapshot are against the departing pair", () => {
    start()
    connectLive()
    advance(30_000) // a connection of 30 s, not yet checkpointed
    nativeDisconnect({
      between: () => fleetEvents.photo({operationId: "req-d", stage: "failed", failedStage: "requested"}),
    })
    fleetEvents.photo({operationId: "req-d2", stage: "failed", failedStage: "requested"})
    advance(5_000)

    const departing = {kind: "serial", manufacturer: "Mentra", product: "Mentra Live", serial: "SN-LIVE-1"}
    const session = checkpoints()
      .flatMap((c) => c.payload.sessions)
      .find((entry) => entry.activity === "glasses_connection")
    expect(session).toMatchObject({elapsedMs: 30_000, ended: true, deviceBinding: departing})
    expect(ofKind("photo_operation").map((photo) => photo.deviceBinding)).toEqual([departing, departing] as never)
    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.deviceBinding).toEqual(departing as never)
    expect(latest.payload.glasses).toMatchObject({model: "Mentra Live", connection: {state: "disconnected"}})
  })

  test("a checkpoint that falls due while the identity is cleared but the glasses still connected is still theirs", () => {
    start()
    connectLive()
    glassesStore.setState({deviceModel: "", serialNumber: ""}) // a slow teardown: connected, identity already gone
    advance(60_000)
    const checkpoint = checkpoints().at(-1) as Kind<"usage_checkpoint">
    expect(entry(checkpoint, "glasses_connection")).toMatchObject({
      elapsedMs: 60_000,
      deviceBinding: {kind: "serial", serial: "SN-LIVE-1"},
    })
    expect(snapshots().at(-1)?.deviceBinding).toMatchObject({serial: "SN-LIVE-1"})
  })

  test("the other order, disconnected first and the identity cleared after, is the same", () => {
    start()
    connectLive()
    advance(30_000)
    glassesStore.setState({connection: {state: "disconnected"}})
    glassesStore.setState({deviceModel: "", serialNumber: ""})
    advance(5_000)
    const session = checkpoints()
      .flatMap((c) => c.payload.sessions)
      .find((entry) => entry.activity === "glasses_connection")
    expect(session).toMatchObject({elapsedMs: 30_000, ended: true, deviceBinding: {serial: "SN-LIVE-1"}})
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.connection.state).toBe("disconnected")
  })

  test("a new connection dates the battery from when the glasses showed it again, even for the same pair", () => {
    start()
    connectLive({batteryLevel: 80})
    advance(60_000)
    disconnectLive()
    advance(5_000)
    glassesStore.setState({connection: {state: "connecting"}})
    advance(5_000)
    connectLive({batteryLevel: 80})
    const seenAgainAt = clock.wall
    advance(15 * 60_000)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.battery).toMatchObject({
      level: 80,
      observedAt: iso(seenAgainAt),
    })
  })

  test("the next connection still starts from nothing", () => {
    start()
    connectLive()
    nativeDisconnect()
    advance(5_000)
    glassesStore.setState({connection: {state: "connecting"}}) // another pair, not yet identified
    advance(5_000)
    fleetEvents.photo({operationId: "req-n", stage: "requested"})
    expect(ofKind("photo_operation")).toHaveLength(0)
    glassesStore.setState({connection: {state: "connected", fullyBooted: false}})
    advance(5_000)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses).toBeUndefined()
  })
})

describe("simulated glasses", () => {
  const SIMULATED = {
    connection: {state: "connected", fullyBooted: true},
    deviceModel: "Simulated Glasses",
    serialNumber: "SIM-0001",
    batteryLevel: 50,
  }

  test("are not a Fleet device: no glasses in the snapshot, no glasses session, no photo binding", () => {
    glassesStore.setState(SIMULATED)
    start()
    collector.flushCheckpoint()
    advance(2_000)
    glassesStore.setState({batteryLevel: 20})
    advance(5_000)
    fleetEvents.photo({operationId: "req-sim", stage: "requested"})
    for (const snapshot of snapshots()) {
      expect(snapshot.payload.glasses).toBeUndefined()
      expect(snapshot.deviceBinding).toBeUndefined()
    }
    expect(snapshots()).toHaveLength(1)
    expect(checkpoints().flatMap((c) => c.payload.sessions.map((s) => s.activity))).toEqual(["engine_active"])
    // Nothing is going on that needs the 60 s cadence: the simulated glasses are not a session of any kind.
    advance(2 * 60_000)
    expect(checkpoints()).toHaveLength(1)
    expect(ofKind("photo_operation")).toHaveLength(0)
    expect(JSON.stringify(all())).not.toContain("SIM-0001")
  })

  test("do not make the phone claim it measures glasses", () => {
    glassesStore.setState(SIMULATED)
    start()
    collector.flushCheckpoint()
    for (const record of all()) {
      expect(record.capabilities).not.toContain("glasses_battery")
      expect(record.capabilities).not.toContain("glasses_versions")
    }
  })

  test("real glasses replaced by simulated ones in a single update are no longer reported", () => {
    start()
    connectLive()
    advance(60_000) // the real pair is reported
    glassesStore.setState({...SIMULATED}) // one update: the store now says simulated glasses, connected
    advance(5_000)
    fleetEvents.photo({operationId: "req-sim2", stage: "requested"})
    collector.flushCheckpoint()

    const latest = snapshots().at(-1) as Kind<"snapshot">
    expect(latest.payload.glasses).toBeUndefined()
    expect(latest.deviceBinding).toBeUndefined()
    expect(ofKind("photo_operation")).toHaveLength(0)
    // The real pair's session ended when they went; nothing afterwards is glasses.
    const sessions = checkpoints().flatMap((c) => c.payload.sessions.filter((e) => e.activity === "glasses_connection"))
    expect(sessions.at(-1)?.ended).toBe(true)
    const after = (checkpoints().at(-1) as Kind<"usage_checkpoint">).payload.sessions
    expect(after.some((e) => e.activity === "glasses_connection")).toBe(false)
    expect((checkpoints().at(-1) as Kind<"usage_checkpoint">).capabilities).not.toContain("glasses_battery")
    expect(
      JSON.stringify(
        all().filter((r) => r.kind !== "usage_checkpoint" && Date.parse(r.observedAt) > clock.wall - 5_000),
      ),
    ).not.toContain("SN-LIVE-1")
  })

  test("the simulated glasses' battery is not kept for the real pair that follows", () => {
    start()
    glassesStore.setState({...SIMULATED, batteryLevel: 33})
    advance(5_000)
    disconnectLive()
    connectLive({batteryLevel: 33}) // the same number by chance: it must still be dated when the real pair showed it
    const connectedAt = clock.wall
    advance(15 * 60_000)
    expect((snapshots().at(-1) as Kind<"snapshot">).payload.glasses?.battery).toMatchObject({
      state: "measured",
      level: 33,
      observedAt: iso(connectedAt),
    })
  })

  test("switching to real glasses afterwards is an ordinary connection", () => {
    glassesStore.setState(SIMULATED)
    start()
    disconnectLive()
    connectLive()
    advance(60_000)
    expect(entry(checkpoints().at(-1) as Kind<"usage_checkpoint">, "glasses_connection")?.deviceBinding).toMatchObject({
      kind: "serial",
      serial: "SN-LIVE-1",
    })
  })
})

describe("the seven-day cap on a session", () => {
  const WEEK = 7 * 24 * 60 * 60_000

  test("an engine session that reaches seven days ends there and a new session carries on", () => {
    start()
    const startedAt = clock.wall
    advance(WEEK + 30 * 60_000)

    const engine = checkpoints().flatMap((c) => c.payload.sessions.filter((s) => s.activity === "engine_active"))
    const ended = engine.filter((s) => s.ended)
    expect(ended).toHaveLength(1)
    expect(ended[0].elapsedMs).toBe(WEEK)
    const successor = engine.at(-1) as Checkpoint
    expect(successor.ended).toBe(false)
    expect(successor.activitySessionId).not.toBe(ended[0].activitySessionId)
    expect(successor.startedAt).toBe(iso(startedAt + WEEK))
    expect(successor.elapsedMs).toBe(30 * 60_000)
    // No session ever reports more than the cap, and the one before the cap grew steadily to it.
    expect(Math.max(...engine.map((s) => s.elapsedMs))).toBe(WEEK)
  })

  test("the time between the cap and the checkpoint that noticed it goes to the new session", () => {
    start()
    advance(WEEK - 60_000)
    // A checkpoint 90 s later than it should have been: both clocks agree, so the whole span was observed.
    clock.wall += 90_000
    clock.mono += 90_000
    collector.flushCheckpoint()
    const latest = checkpoints().at(-1) as Kind<"usage_checkpoint">
    const engine = latest.payload.sessions.filter((s) => s.activity === "engine_active")
    expect(engine.map((s) => [s.elapsedMs, s.ended])).toEqual([
      [WEEK, true],
      [30_000, false],
    ])
    expect(engine[1].startedAt).toBe(iso(Date.parse(engine[0].startedAt) + WEEK))
  })

  test("glasses and miniapp sessions carry their binding and package into the next session", () => {
    start()
    connectLive({serialNumber: ""}) // fixed as a provisional binding at the first report ...
    miniappRunningRegistry.add("com.a")
    // Flushes spaced as far apart as the reporter tolerates (both clocks agree), up to the one that crosses the cap.
    const step = 179_000
    const crossing = Math.ceil(WEEK / step)
    for (let flush = 1; flush <= crossing; flush += 1) {
      clock.wall += step
      clock.mono += step
      collector.flushCheckpoint()
      if (flush === 1) glassesStore.setState({serialNumber: "SN-LATE"}) // ... so a later serial does not change it
    }
    expect(gaps()).toHaveLength(0)
    const latest = (checkpoints().at(-1) as Kind<"usage_checkpoint">).payload.sessions
    const ended = latest.filter((s) => s.ended && s.activity !== "engine_active")
    expect(ended.map((s) => s.activity).sort()).toEqual(["glasses_connection", "miniapp_execution"])
    for (const closed of ended) expect(closed.elapsedMs).toBe(WEEK)
    const next = latest.filter((s) => !s.ended && s.activity !== "engine_active")
    expect(next.map((s) => s.activity).sort()).toEqual(["glasses_connection", "miniapp_execution"])
    expect(next.find((s) => s.activity === "miniapp_execution")?.packageName).toBe("com.a")
    const endedBinding = ended.find((s) => s.activity === "glasses_connection")?.deviceBinding
    expect(endedBinding?.kind).toBe("provisional")
    expect(next.find((s) => s.activity === "glasses_connection")?.deviceBinding).toEqual(endedBinding as never)
    for (const session of next) {
      expect(session.activitySessionId).not.toBe(ended.find((s) => s.activity === session.activity)?.activitySessionId)
      // What the last step carried past the cap.
      expect(session.elapsedMs).toBe(crossing * step - WEEK)
    }
  })
})

// --- safety -----------------------------------------------------------------------------------------------------

describe("failures stay inside Fleet", () => {
  test("a queue that cannot store anything never throws into a caller", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const broken = {
      enqueue: () => {
        throw new Error("disk full")
      },
      nextSequence: () => {
        throw new Error("disk full")
      },
    } as unknown as ReturnType<typeof createFleetQueue>
    const fragile = createFleetCollector({queue: broken, now: () => clock.wall, monotonic: () => clock.mono})
    try {
      expect(() => fragile.start({partition: PARTITION, collectorSessionId: SESSION})).not.toThrow()
      expect(() => connectLive()).not.toThrow()
      expect(() => miniappRunningRegistry.add("com.a")).not.toThrow()
      expect(() => setAppState("active")).not.toThrow()
      expect(() => fleetEvents.launch({packageName: "com.a", start: "user", outcome: "started"})).not.toThrow()
      expect(() => fleetEvents.photo({operationId: "r1", stage: "requested"})).not.toThrow()
      expect(() => advance(2 * 60_000)).not.toThrow()
      expect(() => fragile.flushCheckpoint()).not.toThrow()
      expect(() => fragile.stop("engine_stopped")).not.toThrow()
    } finally {
      fragile.stop("engine_stopped")
      warn.mockRestore()
    }
  })

  test("a glasses store in a shape nobody expected never throws into whoever updates it", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      start()
      expect(() => glassesStore.setState({connection: undefined as never})).not.toThrow()
      expect(() =>
        glassesStore.setState({connection: {state: "connected"}, deviceModel: undefined as never}),
      ).not.toThrow()
      expect(() => glassesStore.setState({...GLASSES_IDLE})).not.toThrow()
      collector.flushCheckpoint()
      expect(checkpoints().length).toBeGreaterThan(0)
    } finally {
      warn.mockRestore()
    }
  })

  test("a failing clock never throws into a caller", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bad = createFleetCollector({
      queue,
      now: () => Number.NaN,
      monotonic: () => clock.mono,
    })
    try {
      expect(() => bad.start({partition: PARTITION, collectorSessionId: SESSION})).not.toThrow()
      expect(() => fleetEvents.launch({packageName: "com.a", start: "user", outcome: "started"})).not.toThrow()
      expect(() => advance(2 * 60_000)).not.toThrow()
    } finally {
      bad.stop("engine_stopped")
      warn.mockRestore()
    }
  })

  test("what a warning says about a failure never includes the data", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const broken = {
      enqueue: () => {
        throw new Error("disk full")
      },
      nextSequence: () => 0,
    } as unknown as ReturnType<typeof createFleetQueue>
    const fragile = createFleetCollector({queue: broken, now: () => clock.wall, monotonic: () => clock.mono})
    try {
      connectLive()
      fragile.start({partition: PARTITION, collectorSessionId: SESSION})
      fleetEvents.launch({packageName: "com.secret.package", start: "user", outcome: "started"})
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).not.toContain("com.secret.package")
      expect(logged).not.toContain("SN-LIVE-1")
    } finally {
      fragile.stop("engine_stopped")
      warn.mockRestore()
    }
  })
})

describe("what Fleet reads", () => {
  const folder = new URL("..", import.meta.url)
  const sources = readdirSync(folder).filter((name) => name.endsWith(".ts"))

  test("the folder has sources to check", () => {
    expect(sources).toContain("fleetCollector.ts")
  })

  test.each(["deploymentStore", "isTelemetryAllowed", "posthog", "SupportProfileSync", "supportProfile"])(
    "nothing in the Fleet sources refers to %s",
    (forbidden) => {
      for (const name of sources) {
        const text = readFileSync(new URL(name, folder), "utf8")
        expect({file: name, found: text.toLowerCase().includes(forbidden.toLowerCase())}).toEqual({
          file: name,
          found: false,
        })
      }
    },
  )
})

describe("Phase 12: telemetry, crashes, installs and connection", () => {
  const CALL = "com.mentra.call"

  test("a miniapp's event is queued with its execution session and version, within the limits", () => {
    miniappRunningRegistry.add(CALL)
    start()
    fleetEvents.telemetry({
      packageName: CALL,
      versionName: "2.1.73",
      event: "call_ended",
      properties: {platform: "teams", duration_s: 312, Bad: 1, long: "x".repeat(70), nested: {a: 1}},
    })
    const [event] = ofKind("telemetry_event")
    expect(event!.recordId.startsWith("tel.")).toBe(true)
    expect(event!.payload).toEqual({
      packageName: CALL,
      versionName: "2.1.73",
      executionSessionId: expect.any(String),
      event: "call_ended",
      properties: {platform: "teams", duration_s: 312, long: "x".repeat(64)},
      droppedProperties: 2,
      cutValues: 1,
    })
    collector.flushCheckpoint()
    const execution = checkpoints().flatMap((record) => record.payload.sessions).find((s) => s.activity === "miniapp_execution")
    expect(event!.payload.executionSessionId).toBe(execution?.activitySessionId)
    expect(event!.capabilities).toContain("miniapp_telemetry")
  })

  test("an event over a limit or the rate is dropped and counted as the miniapp's loss", () => {
    start()
    fleetEvents.telemetry({packageName: CALL, event: "Not Valid", properties: {}})
    for (let i = 0; i < 61; i += 1) fleetEvents.telemetry({packageName: CALL, event: "tick", properties: {}})
    expect(ofKind("telemetry_event")).toHaveLength(60)
    expect(queue.takeTelemetryLosses(PARTITION, clock.wall)?.packages[CALL]).toEqual({overLimit: 2, evicted: 0, expired: 0, rejected: 0})
    advance(61_000)
    fleetEvents.telemetry({packageName: CALL, event: "tick", properties: {}})
    expect(ofKind("telemetry_event")).toHaveLength(61)
  })

  test("a failed launch keeps its reason", () => {
    start()
    fleetEvents.launch({packageName: CALL, start: "user", outcome: "failed", failureReason: "spawn_failed"})
    expect(ofKind("miniapp_launch")[0]!.payload).toMatchObject({outcome: "failed", failureReason: "spawn_failed"})
  })

  test("a crash and an install attempt are queued as they happened, with no text", () => {
    miniappRunningRegistry.add(CALL)
    start()
    fleetEvents.crash({packageName: CALL, versionName: "2.1.73", surface: "context", category: "unresponsive", outcome: "crash_loop_stopped", crashesInWindow: 4})
    fleetEvents.install({packageName: CALL, operation: "update", source: "assignment", fromVersion: "2.1.70", toVersion: "2.1.73", outcome: "failed", reason: "storage_full"})
    expect(ofKind("miniapp_crash")[0]!.payload).toMatchObject({packageName: CALL, category: "unresponsive", outcome: "crash_loop_stopped", crashesInWindow: 4, executionSessionId: expect.any(String)})
    expect(ofKind("miniapp_install")[0]!.payload).toEqual({packageName: CALL, operation: "update", source: "assignment", fromVersion: "2.1.70", toVersion: "2.1.73", outcome: "failed", reason: "storage_full"})
  })

  test("a lost link, its reconnect with the time it took, and a disconnect the person asked for", () => {
    connectLive()
    start()
    advance(60_000)
    disconnectLive()
    advance(9_000)
    connectLive()
    advance(60_000)
    fleetEvents.userDisconnect()
    disconnectLive()
    const events = ofKind("connection_event").map((record) => [record.payload.event, record.payload.category, record.payload.reconnectMs, record.deviceBinding?.kind])
    expect(events).toEqual([
      ["disconnected", "link_lost", undefined, "serial"],
      ["reconnected", "unknown", 9_000, "serial"],
      ["disconnected", "user_action", undefined, "serial"],
    ])
  })

  test("one failed connection between connected spells, however many attempts", () => {
    start()
    for (let i = 0; i < 3; i += 1) {
      glassesStore.setState({connection: {state: "connecting"}})
      glassesStore.setState({connection: {state: "disconnected"}})
    }
    expect(ofKind("connection_event").map((record) => record.payload.event)).toEqual(["connect_failed"])
  })
})
