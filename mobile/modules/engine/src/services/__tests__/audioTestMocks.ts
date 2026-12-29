/// <reference types="bun-types" />

import {mock} from "bun:test"

import {bluetoothSdk} from "./bluetoothSdkTestMock"
import {cloudClientService} from "./cloudClientServiceTestMock"

type Lc3Event = {lc3: number[]}

let onLc3Frame: ((event: Lc3Event) => void) | null = null

export const removeAudioListener = mock(() => {})
export const addAudioListener = mock((_event: string, listener: (event: Lc3Event) => void) => {
  onLc3Frame = listener
  return {remove: removeAudioListener}
})
export const getGlassesMediaVolume = mock(async () => ({level: 10, statusCode: 0}))
export const pcmStreamOpen = mock(async () => {})
export const pcmStreamWrite = mock(async () => ({bufferedMs: 120}))
export const pcmStreamClose = mock(async () => ({durationMs: 1_500}))
export const pcmStreamAbort = mock(async () => {})
export const pcmStreamPlayUrl = mock(
  async (
    _id: string,
    _url: string,
    _rate: number,
    _volume: number,
    _jitterMs?: number,
    _headers?: Record<string, string>,
  ) => ({durationMs: 2_000}),
)
export const setGlassesMediaVolume = mock(async () => ({level: 10, statusCode: 0}))
export const setOwnAppAudioPlaying = mock(async () => {})
export const configureAudioSessionForPlayback = mock(async (): Promise<boolean> => false)
export const sendAudioFrame = mock(() => {})
export const setCameraFovOverride = mock(async (request: Record<string, unknown>) => ({
  requestId: "ack-1",
  fov: "preset" in request ? (request.preset === "wide" ? 118 : 102) : request.fov,
  roiPosition: "preset" in request ? "center" : request.roiPosition ?? "center",
  timestamp: 1,
}))
export const releaseCameraFovOverride = mock(async (_leaseId: string) => ({ready: true}))
export const updateBluetoothSettings = mock(async (_patch: Record<string, unknown>) => {})

export function emitLc3Frame(lc3: number[]): void {
  onLc3Frame?.({lc3})
}

function installAudioBluetoothSdk(): void {
  Object.assign(bluetoothSdk, {
    addListener: addAudioListener,
    configureAudioSessionForPlayback,
    getGlassesMediaVolume,
    pcmStreamAbort,
    pcmStreamClose,
    pcmStreamOpen,
    pcmStreamPlayUrl,
    pcmStreamWrite,
    releaseCameraFovOverride,
    setCameraFovOverride,
    setGlassesMediaVolume,
    setOwnAppAudioPlaying,
    updateBluetoothSettings,
  })
}

function installAudioCloudClient(): void {
  Object.assign(cloudClientService, {
    hasAudioSubscriptions: () => true,
    isConnected: () => true,
    sendAudioFrame,
    getSpeechGate: () => null,
    onAudioSubscriptionsChange: () => () => {},
    onConnectionChange: () => () => {},
  })
}

installAudioBluetoothSdk()
installAudioCloudClient()

export function resetAudioTestMocks(): void {
  installAudioBluetoothSdk()
  installAudioCloudClient()
  onLc3Frame = null
  addAudioListener.mockClear()
  removeAudioListener.mockClear()
  getGlassesMediaVolume.mockClear()
  pcmStreamAbort.mockClear()
  pcmStreamClose.mockClear()
  pcmStreamOpen.mockClear()
  pcmStreamPlayUrl.mockClear()
  pcmStreamWrite.mockClear()
  setGlassesMediaVolume.mockClear()
  setOwnAppAudioPlaying.mockClear()
  configureAudioSessionForPlayback.mockClear()
  configureAudioSessionForPlayback.mockImplementation(async () => false)
  sendAudioFrame.mockClear()
  setCameraFovOverride.mockClear()
  releaseCameraFovOverride.mockClear()
  updateBluetoothSettings.mockClear()
}
