import {beforeEach, describe, expect, test} from "bun:test"
import {readFileSync} from "node:fs"

import {MiniappErrorCode, MiniappRequestType} from "@mentra/miniapp"

// The wake word's sensitivity is one phone-wide setting that no miniapp owns or resets, so the host takes it only
// from a system miniapp. Exercise the real handler without booting the runtime, as the other isolated suites do.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const start = source.search(/^ {2}private async handleMicSetWakeWordSensitivity\(/m)
if (start < 0) throw new Error("Missing runtime method handleMicSetWakeWordSensitivity")
const rest = source.slice(start)
const method = rest.slice(0, rest.search(/^ {2}}$/m) + 3)
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${method} }`)

const ai = "com.mentra.ai"
const thirdParty = "com.example.voice"

interface Result {
  ok: boolean
  error?: {code: string; message: string}
}
interface Host {
  connectedApps: Map<string, {installedManifest: {permissions: Array<{type: string}>}}>
  isSystemPackage: (pkg: string) => boolean
  sendResult: (pkg: string, requestId: string | undefined, ok: boolean, data?: unknown, error?: unknown) => void
  handleMicSetWakeWordSensitivity: (pkg: string, payload: Record<string, unknown>, requestId?: string) => Promise<void>
}

let written: Array<Record<string, unknown>>

const HostClass = new Function(
  "MiniappErrorCode",
  "MiniappRequestType",
  "LOG_TAG",
  "BluetoothSdkInternal",
  "logPermissionNotDeclared",
  "isSystemDevelopmentApp",
  `${compiled}; return Host`,
)(
  MiniappErrorCode,
  MiniappRequestType,
  "LocalMiniappRuntime",
  {
    updateBluetoothSettings: async (settings: Record<string, unknown>) => {
      written.push(settings)
    },
  },
  () => {},
  () => false,
) as new () => Host

function harness() {
  const host = new HostClass()
  const results: Result[] = []
  const withMic = {installedManifest: {permissions: [{type: "MICROPHONE"}]}}
  host.connectedApps = new Map([
    [ai, withMic],
    [thirdParty, withMic],
  ])
  host.isSystemPackage = (pkg) => pkg === ai
  host.sendResult = (_pkg, _id, ok, _data, error) => results.push({ok, error: error as Result["error"]})
  return {host, results}
}

beforeEach(() => {
  written = []
})

describe("mic.setWakeWordSensitivity", () => {
  test("a system miniapp sets the phone's sensitivity", async () => {
    const {host, results} = harness()
    await host.handleMicSetWakeWordSensitivity(ai, {level: "low"}, "r1")
    expect(results).toEqual([{ok: true, error: undefined}])
    expect(written).toEqual([
      {wake_word_sensitivity: "low", wake_word_strong_score: "", wake_word_strong_frames: "", wake_word_cooldown_ms: ""},
    ])
  })

  test("a miniapp that isn't a system miniapp is refused, even with MICROPHONE, and nothing is written", async () => {
    const {host, results} = harness()
    await host.handleMicSetWakeWordSensitivity(thirdParty, {level: "high", strongScore: 0.9}, "r2")
    expect(results).toHaveLength(1)
    expect(results[0]?.ok).toBe(false)
    expect(results[0]?.error?.code).toBe(MiniappErrorCode.NOT_PERMITTED)
    expect(written).toEqual([])
  })
})
