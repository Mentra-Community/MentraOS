import {afterEach, describe, expect, test} from "bun:test"
import {startDevtoolsHub, withDevtoolsAgent, type DevtoolsHub} from "./devtools.js"

let hub: DevtoolsHub | null = null
afterEach(() => hub?.stop())

/** The phone's side: what the hub sends it, and a way to answer as its page. */
function fakePhone() {
  const sent: Record<string, unknown>[] = []
  return {sent, link: {send: (frame: Record<string, unknown>) => void sent.push(frame)}}
}

/** A DevTools client on the hub, keeping what it receives. */
async function client(port: number) {
  const received: Record<string, unknown>[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/miniapp`)
  ws.onmessage = (event) => received.push(JSON.parse(String(event.data)))
  await new Promise((open) => (ws.onopen = open))
  return {ws, received, send: (message: object) => ws.send(JSON.stringify(message))}
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10)
  expect(check()).toBe(true)
}

describe("the page's DevTools", () => {
  test("the agent runs before the page's own scripts", () => {
    const html = withDevtoolsAgent('<!doctype html><html><head><script src="app.js"></script></head></html>')
    expect(html.indexOf("chobitsu")).toBeLessThan(html.indexOf('src="app.js"'))
    expect(html.indexOf("chobitsu")).toBeGreaterThan(html.indexOf("<head>"))
    expect(html).toContain('postMessage(JSON.stringify(frame))')
  })

  test("clients share the page; screenshots come from the phone; a new page gets what each turned on", async () => {
    hub = startDevtoolsHub({port: 19229, title: "com.example", log: () => {}})
    const phone = fakePhone()
    const a = await client(hub.port)
    a.send({id: 1, method: "Runtime.evaluate", params: {}})
    await until(() => a.received.length === 1)
    expect(a.received[0]).toMatchObject({id: 1, error: {message: expect.stringContaining("No page")}})

    // A web page open in the developer's browser can't connect; Chrome's DevTools frontend can.
    const page = (origin: string) => fetch(`http://127.0.0.1:${hub!.port}/devtools/page/miniapp`, {
      headers: {Origin: origin, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="},
    })
    expect((await page("https://example.com")).status).toBe(403)
    expect((await page("devtools://devtools")).status).not.toBe(403)

    hub.fromPhone(phone.link, {type: "cdp-ready"})
    expect(await (await fetch(`http://127.0.0.1:${hub.port}/json`)).json()).toMatchObject([{id: "miniapp", type: "page"}])
    const b = await client(hub.port)
    a.send({id: 7, method: "DOM.enable"})
    b.send({id: 7, method: "Runtime.evaluate", params: {expression: "1"}})
    await until(() => phone.sent.length === 2)
    // Both clients used id 7: the page sees two ids, and each answer reaches its own client.
    const [first, second] = phone.sent.map((frame) => JSON.parse(frame.message as string))
    expect(first.id).not.toBe(second.id)
    hub.fromPhone(phone.link, {type: "cdp", message: JSON.stringify({id: second.id, result: {result: {value: 1}}})})
    hub.fromPhone(phone.link, {type: "cdp", message: JSON.stringify({method: "DOM.childNodeInserted", params: {}})})
    await until(() => b.received.length === 2 && a.received.some((m) => m.method === "DOM.childNodeInserted"))
    expect(b.received[0]).toEqual({id: 7, result: {result: {value: 1}}})

    a.send({id: 8, method: "Page.captureScreenshot"})
    await until(() => phone.sent.length === 3)
    expect(phone.sent[2]).toMatchObject({type: "screenshot"})
    hub.fromPhone(phone.link, {type: "screenshot", id: phone.sent[2]!.id, data: "anBn"})
    await until(() => a.received.some((m) => m.id === 8))
    expect(a.received.find((m) => m.id === 8)).toEqual({id: 8, result: {data: "anBn"}})

    // A save opens a new page: A's DOM.enable is replayed to it, and A is told its document changed.
    hub.fromPhone(phone.link, {type: "cdp-ready"})
    expect(JSON.parse(phone.sent[3]!.message as string)).toMatchObject({method: "DOM.enable"})
    await until(() => a.received.some((m) => m.method === "DOM.documentUpdated"))
    expect(phone.sent).toHaveLength(4)
    a.ws.close()
    b.ws.close()
  })
})

describe("DevTools' mirror of the page", () => {
  test("its frames are the phone's screen captures, sized as the page, one after each acknowledgement", async () => {
    hub = startDevtoolsHub({port: 19239, title: "com.example", log: () => {}})
    const phone = fakePhone()
    hub.fromPhone(phone.link, {type: "cdp-ready"})
    const a = await client(hub.port)
    a.send({id: 1, method: "Page.startScreencast", params: {format: "jpeg"}})
    await until(() => a.received.some((m) => m.id === 1) && phone.sent.length === 1)
    // The page is asked its size, not to draw itself.
    const size = JSON.parse(phone.sent[0]!.message as string)
    expect(size).toMatchObject({method: "Runtime.evaluate"})
    hub.fromPhone(phone.link, {type: "cdp", message: JSON.stringify({id: size.id, result: {result: {value: "[390,844]"}}})})
    await until(() => phone.sent.length === 2)
    expect(phone.sent[1]).toMatchObject({type: "screenshot"})
    hub.fromPhone(phone.link, {type: "screenshot", id: phone.sent[1]!.id, data: "ZnJhbWU="})
    await until(() => a.received.some((m) => m.method === "Page.screencastFrame"))
    const frame = a.received.find((m) => m.method === "Page.screencastFrame") as {params: {data: string; sessionId: number; metadata: {deviceWidth: number; deviceHeight: number}}}
    expect(frame.params).toMatchObject({data: "ZnJhbWU=", metadata: {deviceWidth: 390, deviceHeight: 844}})
    // No new capture until DevTools acknowledges the frame.
    await Bun.sleep(700)
    expect(phone.sent).toHaveLength(2)
    a.send({id: 2, method: "Page.screencastFrameAck", params: {sessionId: frame.params.sessionId}})
    // Each frame asks the page its size again: unfolding the phone changes it.
    await until(() => phone.sent.length === 3)
    const resized = JSON.parse(phone.sent[2]!.message as string)
    hub.fromPhone(phone.link, {type: "cdp", message: JSON.stringify({id: resized.id, result: {result: {value: "[884,1013]"}}})})
    await until(() => phone.sent.length === 4)
    hub.fromPhone(phone.link, {type: "screenshot", id: phone.sent[3]!.id, data: "ZnJhbWU="})
    await until(() => a.received.filter((m) => m.method === "Page.screencastFrame").length === 2)
    expect(a.received.filter((m) => m.method === "Page.screencastFrame")[1]).toMatchObject({params: {metadata: {deviceWidth: 884, deviceHeight: 1013}}})
    a.send({id: 3, method: "Page.stopScreencast"})
    await until(() => a.received.some((m) => m.id === 3))
    await Bun.sleep(700)
    expect(phone.sent).toHaveLength(4)
    a.ws.close()
  })
})
