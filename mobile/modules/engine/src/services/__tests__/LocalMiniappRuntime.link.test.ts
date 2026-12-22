import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"

// The handlers that ship, pulled from the runtime's source as the camera session tests do, on a host whose fast links
// (the Bluetooth SDK's) and Wi-Fi prompt are fakes.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = ["openMiniappLink", "closeMiniappLink"]
  .map((name) => {
    const start = source.search(new RegExp(`^  private (?:async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing runtime method ${name}`)
    const rest = source.slice(start)
    return rest.slice(0, rest.search(/^ {2}}$/m) + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)

const APP = "com.mentra.ai"

function fixture(opts: {failures?: unknown[]; wifiTurnedOn?: boolean; whileAsked?: () => Promise<void>} = {}) {
  const failures = [...(opts.failures ?? [])]
  const links: Array<{consumer: string; opens: number; closes: number}> = []
  const createLink = (consumer: string) => {
    const link = {consumer, opens: 0, closes: 0}
    links.push(link)
    return {
      openFast: async () => {
        link.opens++
        const failure = failures.shift()
        if (failure) throw failure
      },
      closeFast: async () => {
        link.closes++
      },
    }
  }
  const isPhoneWifiOff = (error: {code?: string}) => error?.code === "SOFTAP_WIFI_DISABLED"
  const Host = new Function("createLink", "isPhoneWifiOff", "MiniappErrorCode", "LOG_TAG", `${compiled}; return Host`)(
    createLink,
    isPhoneWifiOff,
    {INTERNAL: "INTERNAL"},
    "[test]",
  )
  const host = new Host()
  const results: unknown[] = []
  const asked: string[] = []
  host.miniappLinks = new Map()
  host.photoWifi = {
    ensureWifi: async (packageName: string) => {
      asked.push(packageName)
      await opts.whileAsked?.()
      return opts.wifiTurnedOn ?? false
    },
  }
  host.sendResult = (_app: string, requestId: string, success: boolean, _data: unknown, error?: {code: string}) =>
    results.push(error ? {requestId, success, code: error.code} : {requestId, success})
  return {host, links, results, asked}
}

test("a miniapp's fast link is its own, held until it closes it", async () => {
  const {host, links, results} = fixture()
  await host.openMiniappLink(APP, "q1")
  await host.openMiniappLink(APP, "q2")
  expect(links).toEqual([{consumer: `miniapp ${APP}`, opens: 2, closes: 0}])
  await host.closeMiniappLink(APP)
  await host.closeMiniappLink(APP)
  expect(links[0].closes).toBe(1)
  expect(results).toEqual([
    {requestId: "q1", success: true},
    {requestId: "q2", success: true},
  ])
})

test("with the phone's Wi-Fi off the person is asked, and the link is tried again once it is on", async () => {
  const {host, links, results, asked} = fixture({failures: [{code: "SOFTAP_WIFI_DISABLED"}], wifiTurnedOn: true})
  await host.openMiniappLink(APP, "q1")
  expect(asked).toEqual([APP])
  expect(links[0].opens).toBe(2)
  expect(results).toEqual([{requestId: "q1", success: true}])
})

test("a person who leaves the Wi-Fi off gets PHONE_WIFI_OFF, and the next open starts afresh", async () => {
  const {host, links, results} = fixture({failures: [{code: "SOFTAP_WIFI_DISABLED"}]})
  await host.openMiniappLink(APP, "q1")
  expect(results).toEqual([{requestId: "q1", success: false, code: "PHONE_WIFI_OFF"}])
  await host.openMiniappLink(APP, "q2")
  expect(links.length).toBe(2)
})

test("the link's own failure keeps its code", async () => {
  const {host, results} = fixture({failures: [Object.assign(new Error("denied"), {code: "WIFI_PERMISSION_DENIED"})]})
  await host.openMiniappLink(APP, "q1")
  expect(results).toEqual([{requestId: "q1", success: false, code: "WIFI_PERMISSION_DENIED"}])
})

test("a link closed while the person answers the Wi-Fi prompt is not opened again", async () => {
  const closer: {close?: () => Promise<void>} = {}
  const f = fixture({failures: [{code: "SOFTAP_WIFI_DISABLED"}], wifiTurnedOn: true, whileAsked: () => closer.close!()})
  closer.close = () => f.host.closeMiniappLink(APP)
  await f.host.openMiniappLink(APP, "q1")
  expect(f.links).toEqual([{consumer: `miniapp ${APP}`, opens: 1, closes: 1}])
  expect(f.results).toEqual([{requestId: "q1", success: false, code: "FAST_LINK_CLOSED"}])
  expect(f.host.miniappLinks.size).toBe(0)
})
