/// <reference types="bun-types" />

import {beforeEach, expect, mock, test} from "bun:test"

import {bluetoothSdk} from "./bluetoothSdkTestMock"

type Listener = (event: Record<string, unknown>) => void
const listeners = new Map<string, Listener>()
const setSpeechActivityDetection = mock(async (_enabled: boolean) => {})
Object.assign(bluetoothSdk, {
  addListener: (name: string, listener: Listener) => {
    listeners.set(name, listener)
    return {remove: () => listeners.delete(name)}
  },
  setSpeechActivityDetection,
})

const {SpeechActivityService} = require("../SpeechActivityService")

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  listeners.clear()
  setSpeechActivityDetection.mockReset()
  setSpeechActivityDetection.mockImplementation(async () => {})
})

test("one native detector for every feature: on while any asks, released when none does", async () => {
  const service = new SpeechActivityService()
  service.setDemand("miniapps", true)
  service.setDemand("cloud-uplink", true)
  await settle()
  expect(setSpeechActivityDetection.mock.calls).toEqual([[true]])
  expect(service.status).toBe("on")

  service.setDemand("miniapps", false)
  await settle()
  expect(setSpeechActivityDetection.mock.calls).toEqual([[true]])

  service.setDemand("cloud-uplink", false)
  await settle()
  expect(setSpeechActivityDetection.mock.calls).toEqual([[true], [false]])
  expect(service.status).toBe("off")
  expect(listeners.has("speech_activity")).toBe(false)
})

test("tracks transitions while running and reads silent while it isn't", async () => {
  const service = new SpeechActivityService()
  const changes: Array<[string, boolean]> = []
  service.onChange(() => changes.push([service.status, service.speaking]))
  service.setDemand("cloud-uplink", true)
  listeners.get("speech_activity")?.({speaking: true, silentForMs: 0, timestamp: 1})
  await settle()
  listeners.get("speech_activity")?.({speaking: false, silentForMs: 300, timestamp: 2})
  service.setDemand("cloud-uplink", false)
  expect(changes).toEqual([
    ["starting", false],
    ["starting", true],
    ["on", true],
    ["on", false],
    ["off", false],
  ])
})

test("reports failure when native can't start the detector", async () => {
  setSpeechActivityDetection.mockImplementation(async (enabled: boolean) => {
    if (enabled) throw new Error("model missing")
  })
  const service = new SpeechActivityService()
  service.setDemand("cloud-uplink", true)
  await settle()
  expect(service.status).toBe("failed")
  expect(service.speaking).toBe(false)
})
