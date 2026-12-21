/// <reference types="bun-types" />

import {mock} from "bun:test"

import {holdCameraLight} from "../../../../bluetooth-sdk/src/camera-light"
import {holdCameraWarm} from "../../../../bluetooth-sdk/src/camera-warm"

/**
 * One BluetoothSdk stub for the whole bun process.
 *
 * bun's `mock.module` patches a process-wide registry — last factory wins — so
 * every suite that replaced `@mentra/bluetooth-sdk/internal` with its own object
 * silently deleted the methods the other suites installed. The factory here is
 * registered once and always returns this same object; each file just assigns
 * the methods it cares about.
 */
export const bluetoothSdk: Record<string, unknown> = {}

/** The SDK's glasses Wi-Fi service: suites that hold the link inject their own. */
class GlassesWifiError extends Error {
  constructor(
    readonly stage: "enable" | "join",
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}
/** A suite that calls the SDK's own holdGlassesWifi sets `hold`. */
export const glassesWifiStub: {hold?: (options: unknown) => Promise<unknown>} = {}
const glassesWifi = {
  GlassesWifiError,
  holdGlassesWifi: async (options: unknown) => {
    if (glassesWifiStub.hold) return glassesWifiStub.hold(options)
    throw new Error("holdGlassesWifi is not stubbed in this suite")
  },
  holdGlassesWifiIfUp: async () => null,
  backgroundDelay: () => new Promise<void>(() => {}),
  whenGlassesReady: async () => "ready" as const,
  glassesWifiLink: {
    isScoped: () => false,
    request: async () => ({status: 200, headers: {}, bodyBase64: ""}),
    cancel: async () => {},
  },
  openCameraSession: () => ({
    capture: async () => {
      throw new Error("openCameraSession is not stubbed in this suite")
    },
    ready: async () => {},
    close: async () => {},
  }),
}

mock.module("@mentra/bluetooth-sdk/internal", () => ({
  __esModule: true,
  default: bluetoothSdk,
  // The SDK's own held warm-up, over whatever warmUpCamera / stopCameraWarmUp / addListener a suite installs.
  holdCameraWarm,
  // The SDK's held camera light, over whatever holdCameraLightLease / releaseCameraLight a suite installs.
  holdCameraLight,
  ...glassesWifi,
}))
mock.module("@mentra/bluetooth-sdk/glasses-wifi", () => glassesWifi)
