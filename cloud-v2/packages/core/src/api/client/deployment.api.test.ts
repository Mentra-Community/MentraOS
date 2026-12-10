import {afterEach, describe, expect, test} from "bun:test"
import {Hono} from "hono"
import clientDeployment, {DEFAULT_MINIAPP_PACKAGES, deploymentDefaultMiniapps} from "./deployment.api"
import type {AppEnv} from "../../types/hono.types"

describe("GET /api/client/deployment", () => {
  test("serves Mentra's default miniapps without a session", async () => {
    const app = new Hono<AppEnv>().route("/api/client/deployment", clientDeployment)
    const response = await app.request("/api/client/deployment")
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({miniapps: {defaults: [...DEFAULT_MINIAPP_PACKAGES]}})
  })

  test("lists each package once, in the app's package-name form", () => {
    expect(new Set(DEFAULT_MINIAPP_PACKAGES).size).toBe(DEFAULT_MINIAPP_PACKAGES.length)
    for (const name of DEFAULT_MINIAPP_PACKAGES) expect(name).toMatch(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/)
  })
})

describe("where each default miniapp installs from (deploymentDefaultMiniapps)", () => {
  const saved = process.env.CLOUD_CORE_MINIAPPS_URL
  afterEach(() => {
    if (saved === undefined) delete process.env.CLOUD_CORE_MINIAPPS_URL
    else process.env.CLOUD_CORE_MINIAPPS_URL = saved
  })

  test("each default, in order, at its folder on the deployment's miniapp host: the address phones install it from", () => {
    process.env.CLOUD_CORE_MINIAPPS_URL = "https://miniapps.staging.mentraglass.com"
    const defaults = deploymentDefaultMiniapps()
    expect(defaults.map(entry => entry.packageName)).toEqual([...DEFAULT_MINIAPP_PACKAGES])
    expect(defaults.find(entry => entry.packageName === "com.mentra.notes")).toEqual({
      packageName: "com.mentra.notes",
      url: "https://miniapps.staging.mentraglass.com/com.mentra.notes/",
    })
  })

  test("no address without a host, or with one that isn't HTTPS", () => {
    for (const host of [undefined, "", "  ", "http://miniapps.mentraglass.com/"]) {
      if (host === undefined) delete process.env.CLOUD_CORE_MINIAPPS_URL
      else process.env.CLOUD_CORE_MINIAPPS_URL = host
      expect(deploymentDefaultMiniapps().every(entry => entry.url === null)).toBe(true)
    }
  })
})
