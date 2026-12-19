/// <reference types="bun-types" />

import {mock} from "bun:test"

/**
 * One CloudClientService stub for the whole bun process. Same reason as
 * `bluetoothSdkTestMock`: replacing the factory deletes methods other suites
 * installed on a different object.
 */
export const cloudClientService: Record<string, unknown> = {
  hasAudioSubscriptions: () => true,
  isConnected: () => true,
  sendAudioFrame: mock(() => {}),
  getSpeechGate: () => null,
  onAudioSubscriptionsChange: () => () => {},
  onConnectionChange: () => () => {},
  startManagedPhoto: mock(async () => ({})),
  awaitManagedPhotoReady: mock(async () => ({})),
  getCoreSession: () => null,
  getDeploymentUserId: () => null,
  resolveCoreSession: async () => null,
  signInToCore: async () => ({kind: "signed_in"}),
  onCoreSessionChanged: () => () => {},
  core: {
    supportProfile: {update: mock(async () => ({status: "accepted"}))},
    fleet: {
      report: mock(async () => ({kind: "unavailable", retryAfterSeconds: null})),
      reportAs: mock(async () => ({kind: "session_changed"})),
    },
  },
}

mock.module("../CloudClientService", () => ({
  cloudClientService,
}))
