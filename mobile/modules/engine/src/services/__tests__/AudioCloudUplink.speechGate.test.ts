/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, mock, setSystemTime, test} from "bun:test"

import {bluetoothSdk} from "./bluetoothSdkTestMock"
import {cloudClientService} from "./cloudClientServiceTestMock"

type Listener = (event: Record<string, unknown>) => void
const listeners = new Map<string, Listener>()
const setSpeechActivityDetection = mock(async (_enabled: boolean) => {})
const sent: number[] = []
let gateConfig: {enabled: boolean; preRollMs?: number; hangoverMs?: number} | null = {enabled: true}
let hasSubscriptions = true
let connected = true

function install(): void {
  Object.assign(bluetoothSdk, {
    addListener: (name: string, listener: Listener) => {
      listeners.set(name, listener)
      return {remove: () => listeners.delete(name)}
    },
    setSpeechActivityDetection,
  })
  Object.assign(cloudClientService, {
    hasAudioSubscriptions: () => hasSubscriptions,
    isConnected: () => connected,
    sendAudioFrame: (frame: Uint8Array) => sent.push(frame[0]),
    getSpeechGate: () => gateConfig,
    onAudioSubscriptionsChange: () => () => {},
    onConnectionChange: () => () => {},
  })
}
install()

const {startAudioCloudUplink, stopAudioCloudUplink, speechGatePolicy} = require("../AudioCloudUplink")
const {speechActivityService} = require("../SpeechActivityService")

let now = 1_000_000
/** One LC3 frame every 10 ms for `ms`; each frame's first byte counts up so order is visible. */
let nextId = 0
function audio(ms: number): void {
  for (let t = 0; t < ms; t += 10) {
    setSystemTime(new Date(now))
    listeners.get("mic_lc3")?.({lc3: [nextId++ % 256]})
    now += 10
  }
}
function speaking(value: boolean): void {
  setSystemTime(new Date(now))
  listeners.get("speech_activity")?.({speaking: value, silentForMs: value ? 0 : 300, timestamp: now})
}
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(async () => {
  stopAudioCloudUplink()
  await settle()
  listeners.clear()
  sent.length = 0
  nextId = 0
  gateConfig = {enabled: true, preRollMs: 1_000, hangoverMs: 2_000}
  hasSubscriptions = true
  connected = true
  setSpeechActivityDetection.mockReset()
  setSpeechActivityDetection.mockImplementation(async () => {})
  install()
  startAudioCloudUplink()
})

afterEach(() => {
  setSystemTime()
})

describe("AudioCloudUplink speech gate", () => {
  test("sends no audio to the cloud during silence, and turns the phone's detector on for it", async () => {
    audio(10)
    await settle()
    expect(setSpeechActivityDetection).toHaveBeenCalledWith(true)
    expect(speechActivityService.status).toBe("on")
    audio(60_000)
    expect(sent).toEqual([])
  })

  test("speech after a minute of silence arrives with its pre-roll, and continuous talk isn't cut", async () => {
    audio(60_000)
    await settle()
    const before = nextId
    speaking(true)
    audio(5_000)
    // The second before speech (99 frames) went first, in order, then every live frame.
    expect(sent).toHaveLength(99 + 500)
    expect(sent[0]).toBe((before - 99) % 256)
    for (let i = 1; i < sent.length; i++) expect(sent[i]).toBe((sent[i - 1] + 1) % 256)
    // Short pauses (the detector's silence, shorter than the hangover) send everything.
    speaking(false)
    audio(1_500)
    speaking(true)
    audio(3_000)
    expect(sent).toHaveLength(599 + 150 + 300)
  })

  test("holds audio back again once the hangover after speech is over", async () => {
    audio(10)
    await settle()
    speaking(true)
    audio(1_000)
    speaking(false)
    audio(2_000)
    const atEnd = sent.length
    audio(30_000)
    expect(sent.length).toBe(atEnd)
    expect(atEnd).toBe(1 + 100 + 200)
  })

  test("the cloud's thresholds apply", async () => {
    gateConfig = {enabled: true, preRollMs: 500, hangoverMs: 100}
    audio(5_000)
    await settle()
    speaking(true)
    audio(10)
    expect(sent).toHaveLength(50)
    speaking(false)
    audio(1_000)
    expect(sent).toHaveLength(50 + 10)
  })

  test("sends every frame when the cloud or this phone's setting turns it off", async () => {
    gateConfig = {enabled: false}
    audio(1_000)
    expect(sent).toHaveLength(100)
    await settle()
    expect(setSpeechActivityDetection).not.toHaveBeenCalledWith(true)
  })

  test("fails open when the detector can't start", async () => {
    setSpeechActivityDetection.mockImplementation(async (enabled: boolean) => {
      if (enabled) throw new Error("no model")
    })
    audio(500)
    await settle()
    expect(speechActivityService.status).toBe("failed")
    audio(1_000)
    // What was held while it started goes out, then everything.
    expect(sent).toHaveLength(150)
  })

  test("turning the gate off sends what it held and releases the detector", async () => {
    audio(2_000)
    await settle()
    gateConfig = {enabled: false}
    audio(10)
    // The held second, then the frame.
    expect(sent).toHaveLength(100)
    await settle()
    expect(setSpeechActivityDetection).toHaveBeenLastCalledWith(false)
  })

  test("drops held audio while the cloud can't take it, instead of sending it late", async () => {
    audio(10)
    await settle()
    connected = false
    audio(1_000)
    connected = true
    speaking(true)
    audio(10)
    expect(sent).toEqual([nextId - 1])
  })

  test("talk that runs on through a reconnect is sent once the cloud is back, without the gap's audio", async () => {
    audio(10)
    await settle()
    speaking(true)
    audio(100)
    connected = false
    audio(1_000)
    connected = true
    const before = sent.length
    audio(100)
    expect(sent).toHaveLength(before + 10)
    expect(sent.slice(before)).toEqual([...Array(10).keys()].map((i) => nextId - 10 + i))
  })

  test("speech the detector reports while it starts still opens the gate", async () => {
    let finish: () => void = () => {}
    setSpeechActivityDetection.mockImplementation((enabled: boolean) =>
      enabled ? new Promise<void>((resolve) => (finish = resolve)) : Promise.resolve(),
    )
    audio(500)
    await settle()
    expect(speechActivityService.status).toBe("starting")
    speaking(true)
    finish()
    await settle()
    expect(speechActivityService.status).toBe("on")
    audio(100)
    expect(sent).toHaveLength(50 + 10)
  })
})

describe("speechGatePolicy", () => {
  test("defaults to 1.5 s pre-roll and 2 s hangover, and bounds what the cloud asks", () => {
    expect(speechGatePolicy({enabled: true})).toEqual({preRollMs: 1_500, hangoverMs: 2_000})
    expect(speechGatePolicy({enabled: true, preRollMs: 600_000, hangoverMs: 600_000})).toEqual({
      preRollMs: 5_000,
      hangoverMs: 10_000,
    })
    expect(speechGatePolicy({enabled: false})).toBeNull()
    expect(speechGatePolicy(null)).toBeNull()
  })
})
