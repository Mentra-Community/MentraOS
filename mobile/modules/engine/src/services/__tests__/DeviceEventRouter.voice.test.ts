/// <reference types="bun-types" />

import {afterAll, beforeEach, expect, mock, test} from "bun:test"

import {bluetoothSdk} from "./bluetoothSdkTestMock"

const listeners = new Map<string, (event: Record<string, unknown>) => unknown>()
Object.assign(bluetoothSdk, {
  addListener: (name: string, listener: (event: Record<string, unknown>) => unknown) => {
    listeners.set(name, listener)
    return {remove: () => listeners.delete(name)}
  },
})

const forwarded: Array<[string, unknown]> = []
let wakeWordSubscribers = 0
mock.module("../LocalMiniappRuntime", () => ({
  default: {
    forwardEvent: (stream: string, data: unknown) => forwarded.push([stream, data]),
    forwardEventTo: (stream: string, data: unknown, accept: (appId: string) => boolean) => {
      const sent = ["com.mentra.ai", "com.mentra.realtime@dev"].filter(accept)
      for (const appId of sent) forwarded.push([`${stream}->${appId}`, data])
      return sent
    },
    hasStreamSubscribers: (stream: string) => stream === "wake_word" && wakeWordSubscribers > 0,
  },
}))
mock.module("../LocalSttFallbackCoordinator", () => ({default: {}}))
const prepareForPlayback = mock(async () => {})
mock.module("../AudioPlaybackService", () => ({default: {prepareForPlayback}}))
let forwardWakeEvents = true
mock.module("../WakeWordService", () => ({
  wakeWordService: {onNativeEvent: (event: unknown) => (forwardWakeEvents ? event : null), reload},
}))
let wakeWordHandler: string | null = null
const reload = mock((_reason: string) => {})
let keywordsChanged: (() => void) | undefined
let engineChanged: (() => void) | undefined
mock.module("../wakeWordDevelopment", () => ({
  wakeWordHandlerPackage: () => wakeWordHandler,
  isWakeWordHandler: (appId: string, handler: string) => appId.split("@")[0] === handler,
  onWakeWordKeywordsChange: (onChange: () => void) => {
    keywordsChanged = onChange
    return () => {
      keywordsChanged = undefined
    }
  },
  onWakeWordEngineChange: (onChange: () => void) => {
    engineChanged = onChange
    return () => {
      engineChanged = undefined
    }
  },
}))
mock.module("../PhonePhotoCoordinator", () => ({phonePhotoCoordinator: {}}))
mock.module("../PhoneStreamCoordinator", () => ({phoneStreamCoordinator: {}}))
mock.module("../GlassesReadiness", () => ({isGlassesConnected: () => false}))
mock.module("../../stores/glasses", () => ({
  useGlassesStore: {getState: () => ({}), subscribe: () => () => {}},
}))
mock.module("../../stores/settings", () => ({useSettingsStore: {getState: () => ({})}}))
mock.module("../../stores/apps", () => ({useAppStatusStore: {getState: () => ({apps: []})}}))
mock.module("../PairingIdentity", () => ({retirePendingSelectionOnPromotion: () => {}}))
mock.module("../../utils/GlobalEventEmitter", () => ({default: {emit: () => {}}}))
mock.module("../asg/asgCameraApi", () => ({asgCameraApi: {}}))

const {startDeviceEventRouter, stopDeviceEventRouter} = await import("../DeviceEventRouter")

beforeEach(() => {
  stopDeviceEventRouter()
  listeners.clear()
  forwarded.length = 0
  prepareForPlayback.mockClear()
  wakeWordSubscribers = 0
  forwardWakeEvents = true
  wakeWordHandler = null
  reload.mockClear()
  startDeviceEventRouter()
})

afterAll(stopDeviceEventRouter)

test("native speech activity reaches miniapps as one vad event per transition", () => {
  listeners.get("speech_activity")?.({speaking: true, silentForMs: 0, timestamp: 10})
  listeners.get("speech_activity")?.({speaking: false, silentForMs: 300, timestamp: 900})
  expect(forwarded).toEqual([
    ["vad", {status: true, silentForMs: 0, timestamp: 10}],
    ["vad", {status: false, silentForMs: 300, timestamp: 900}],
  ])
  // Raw microphone PCM no longer produces vad events in JavaScript.
  expect(listeners.has("mic_pcm")).toBe(false)
})

test("any wake-word detection with subscribers warms up playback", () => {
  const detected = {kind: "detected", phrase: "Hey Mentra", timestamp: 1}
  listeners.get("wake_word")?.(detected)
  expect(prepareForPlayback).not.toHaveBeenCalled()
  wakeWordSubscribers = 1
  listeners.get("wake_word")?.(detected)
  listeners.get("wake_word")?.({kind: "ready", phrase: "Hey Mentra", timestamp: 2})
  expect(prepareForPlayback).toHaveBeenCalledTimes(1)
  expect(forwarded.filter(([stream]) => stream === "wake_word")).toHaveLength(3)
})

test("wake-word events the service holds back are not forwarded", () => {
  forwardWakeEvents = false
  listeners.get("wake_word")?.({kind: "ready", phrase: "Hey Mentra", timestamp: 2})
  expect(forwarded).toEqual([])
})

test("with a wake-word handler set, detections go to that package alone and status to everyone", () => {
  wakeWordHandler = "com.mentra.realtime"
  wakeWordSubscribers = 2
  listeners.get("wake_word")?.({kind: "detected", phrase: "Hey Mentra", timestamp: 1})
  listeners.get("wake_word")?.({kind: "ready", phrase: "Hey Mentra", timestamp: 2})
  expect(forwarded.map(([stream]) => stream)).toEqual(["wake_word->com.mentra.realtime@dev", "wake_word"])
})

test("a change to the wake-word keywords or engine setting reloads the detector until the router stops", () => {
  keywordsChanged?.()
  engineChanged?.()
  expect(reload.mock.calls).toEqual([["keywords changed"], ["engine changed"]])
  stopDeviceEventRouter()
  expect(keywordsChanged).toBeUndefined()
  expect(engineChanged).toBeUndefined()
})
