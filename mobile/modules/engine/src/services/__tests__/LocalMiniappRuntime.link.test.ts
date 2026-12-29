import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"

// The handlers that ship, pulled from the runtime's source as the camera session tests do, on a host whose fast links
// (the Bluetooth SDK's) and Wi-Fi prompt are fakes.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = ["openMiniappLink", "bringUpMiniappLink", "watchMiniappLinks", "closeMiniappLink"]
  .map((name) => {
    const start = source.search(new RegExp(`^  private (?:async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing runtime method ${name}`)
    const rest = source.slice(start)
    return rest.slice(0, rest.search(/^ {2}}$/m) + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)

const APP = "com.mentra.ai"

function fixture(
  opts: {failures?: unknown[]; wifiTurnedOn?: boolean; noFastLink?: boolean; alreadyUp?: boolean; whileAsked?: () => Promise<void>} = {},
) {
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
  const linkListeners: Array<(state: {glasses: string; fast: string}) => void> = []
  const onLinkChange = (listener: (state: {glasses: string; fast: string}) => void) => {
    linkListeners.push(listener)
    return () => {}
  }
  let state = {glasses: "connected", fast: opts.alreadyUp ? "up" : "down"}
  let radioChange: (enabled: boolean) => void = () => {}
  const onPhoneWifiRadioChange = (listener: (enabled: boolean) => void) => {
    radioChange = listener
    return () => {}
  }
  const Host = new Function(
    "createLink",
    "isPhoneWifiOff",
    "onLinkChange",
    "linkState",
    "onPhoneWifiRadioChange",
    "MiniappErrorCode",
    "LOG_TAG",
    `${compiled}; return Host`,
  )(createLink, isPhoneWifiOff, onLinkChange, () => state, onPhoneWifiRadioChange, {INTERNAL: "INTERNAL"}, "[test]")
  const host = new Host()
  const results: unknown[] = []
  const asked: string[] = []
  host.miniappLinks = new Map()
  host.miniappLinkWatch = null
  host.glassesHaveFastLink = () => opts.noFastLink !== true
  host.photoWifi = {
    ensureWifi: async (packageName: string) => {
      asked.push(packageName)
      await opts.whileAsked?.()
      return opts.wifiTurnedOn ?? false
    },
  }
  host.sendResult = (_app: string, requestId: string, success: boolean, _data: unknown, error?: {code: string}) =>
    results.push(error ? {requestId, success, code: error.code} : {requestId, success})
  const linkChange = (next: typeof state) => {
    state = next
    linkListeners.forEach((listener) => listener(next))
  }
  return {host, links, results, asked, linkChange, radio: (enabled: boolean) => radioChange(enabled)}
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

test("a wanted link is brought back when the glasses connect without it, and not once closed", async () => {
  const {host, links, linkChange} = fixture({
    failures: [Object.assign(new Error("no glasses"), {code: "SOFTAP_UNAVAILABLE"})],
  })
  await host.openMiniappLink(APP, "q1")
  linkChange({glasses: "connected", fast: "down"})
  await Bun.sleep(0)
  expect(links[0].opens).toBe(2)
  linkChange({glasses: "connected", fast: "up"})
  linkChange({glasses: "disconnected", fast: "down"})
  await Bun.sleep(0)
  expect(links[0].opens).toBe(2)
  await host.closeMiniappLink(APP)
  linkChange({glasses: "connected", fast: "down"})
  await Bun.sleep(0)
  expect(links[0].opens).toBe(2)
})

test("glasses without a fast link answer FAST_LINK_UNAVAILABLE and are never asked", async () => {
  const {host, links, results, linkChange} = fixture({noFastLink: true})
  await host.openMiniappLink(APP, "q1")
  linkChange({glasses: "connected", fast: "down"})
  await Bun.sleep(0)
  expect(links[0].opens).toBe(0)
  expect(results).toEqual([{requestId: "q1", success: false, code: "FAST_LINK_UNAVAILABLE"}])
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

test("FAST_LINK_UNAVAILABLE before the glasses are known doesn't stick: the next open tries again", async () => {
  const {host, links, results} = fixture({noFastLink: true})
  await host.openMiniappLink(APP, "q1")
  host.glassesHaveFastLink = () => true
  await host.openMiniappLink(APP, "q2")
  expect(results).toEqual([
    {requestId: "q1", success: false, code: "FAST_LINK_UNAVAILABLE"},
    {requestId: "q2", success: true},
  ])
  expect(links[0].opens).toBe(1)
})

test("lost association or socket retries without prompting, even if recovery reads Wi-Fi off", async () => {
  const {host, asked, links, linkChange, radio} = fixture({failures: [null, {code: "SOFTAP_WIFI_DISABLED"}]})
  await host.openMiniappLink(APP, "q1")
  linkChange({glasses: "connected", fast: "up"})
  linkChange({glasses: "connected", fast: "down"})
  await Bun.sleep(0)
  expect(asked).toEqual([])
  expect(links[0].opens).toBe(2)
  radio(true)
  await Bun.sleep(0)
  expect(links[0].opens).toBe(3)
  expect(links[0].closes).toBe(0)
})

test("a second open sharing a failed recovery preserves the original hold", async () => {
  const {host, links, linkChange, radio} = fixture({failures: [null, {code: "PHONE_WIFI_OFF"}]})
  await host.openMiniappLink(APP, "q1")
  linkChange({glasses: "connected", fast: "up"})
  linkChange({glasses: "connected", fast: "down"})
  await host.openMiniappLink(APP, "q2")
  await Bun.sleep(0)
  radio(true)
  await Bun.sleep(0)
  expect(links[0].opens).toBe(3)
  expect(links[0].closes).toBe(0)
})

test("a confirmed radio switch off asks even before link loss, with no wait for the answer", async () => {
  let finish!: () => void
  const {host, asked, links, linkChange, radio} = fixture({
    alreadyUp: true,
    whileAsked: () => new Promise<void>((resolve) => (finish = resolve)),
  })
  await host.openMiniappLink(APP, "q1")
  radio(false)
  linkChange({glasses: "connected", fast: "down"})
  await Bun.sleep(0)
  expect(asked).toEqual([APP])
  expect(links[0].opens).toBe(2)
  expect(links[0].closes).toBe(0)
  finish()
  await host.closeMiniappLink(APP)
  radio(false)
  expect(asked).toEqual([APP])
})

test("a radio switch off after association loss still reaches the holder, but not disconnected glasses", async () => {
  const {host, asked, linkChange, radio} = fixture()
  await host.openMiniappLink(APP, "q1")
  linkChange({glasses: "connected", fast: "down"})
  radio(false)
  expect(asked).toEqual([APP])
  linkChange({glasses: "disconnected", fast: "down"})
  radio(true)
  radio(false)
  expect(asked).toEqual([APP])
})
