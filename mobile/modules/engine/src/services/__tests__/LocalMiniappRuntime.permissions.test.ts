import {describe, expect, test} from "bun:test"
import {readFileSync} from "node:fs"

import {preferDevCopy} from "../devCopyRouting"
import {miniappPermissionStatus} from "../miniappPermissionStatus"
import type {ClientApp} from "../../types"

// miniapp_apps_permissions' handler, run as written in the runtime (its other isolated handler suites do the same).
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = ["handleMiniappsPermissions", "resolveInteropTarget"]
  .map((name) => {
    const start = source.search(new RegExp(`^  (?:private|public) (?:async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing runtime method ${name}`)
    const rest = source.slice(start)
    const end = rest.search(/^ {2}}$/m)
    if (end < 0) throw new Error(`Missing end of runtime method ${name}`)
    return rest.slice(0, end + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)

interface Host {
  interopApps: () => ClientApp[]
  requireSystemCaller: () => boolean
  sendResult: (caller: string, requestId: string | undefined, ok: boolean, result?: unknown, error?: unknown) => void
  auditInterop: (entry: object) => void
  handleMiniappsPermissions: (caller: string, payload: Record<string, unknown>, requestId?: string) => Promise<void>
}

const maps = "com.mentra.navigation"

/** The host with `apps` installed; nothing is granted but location. Resolves with what the caller was sent. */
async function ask(apps: ClientApp[], packageName: string) {
  const HostClass = new Function(
    "MiniappErrorCode",
    "LOG_TAG",
    "preferDevCopy",
    "miniappPermissionStatus",
    "checkRequiredPermissionFeature",
    `${compiled}; return Host`,
  )(
    {APP_NOT_FOUND: "APP_NOT_FOUND", INTERNAL: "INTERNAL"},
    "TEST",
    preferDevCopy,
    miniappPermissionStatus,
    async (feature: string) => feature === "location",
  ) as new () => Host
  const host = new HostClass()
  const sent: Array<{ok: boolean; result?: unknown; error?: unknown}> = []
  host.interopApps = () => apps
  host.requireSystemCaller = () => true
  host.sendResult = (_caller, _id, ok, result, error) => void sent.push({ok, result, error})
  host.auditInterop = () => {}
  await host.handleMiniappsPermissions("com.mentra.ai", {packageName}, "r1")
  return sent[0]
}

const app = (packageName: string, permissions: string[]) =>
  ({packageName, local: true, permissions: permissions.map((type) => ({type}))}) as unknown as ClientApp

describe("miniapp_apps_permissions finds the dev copy", () => {
  test("an app installed only as a dev copy is found by its package name", async () => {
    const answer = await ask([app(`${maps}@dev`, ["LOCATION", "CALENDAR"])], maps)
    expect(answer).toEqual({ok: true, result: {required: ["location", "calendar"], missing: ["calendar"]}})
  })

  test("with both installed, the dev copy's permissions are the ones judged", async () => {
    const answer = await ask([app(maps, ["LOCATION"]), app(`${maps}@dev`, ["LOCATION", "CALENDAR"])], maps)
    expect(answer?.result).toEqual({required: ["location", "calendar"], missing: ["calendar"]})
  })

  test("with no dev copy the release answers, and an unknown app is still not found", async () => {
    expect((await ask([app(maps, ["LOCATION"])], maps))?.result).toEqual({required: ["location"], missing: []})
    expect(await ask([app(maps, ["LOCATION"])], "com.example.none")).toMatchObject({
      ok: false,
      error: {code: "APP_NOT_FOUND"},
    })
  })
})
