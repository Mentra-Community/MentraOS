/// <reference types="bun-types" />
import {afterEach, beforeEach, describe, expect, jest, test} from "bun:test"

import {parseEnvelope, serializeEnvelope} from "./envelope"
import {MiniappRequestType, MiniappResponseType} from "./protocol"
import {MiniappSession} from "./session"
import type {Transport, TransportDisconnectHandler, TransportMessageHandler} from "./transport/types"

/** The phone's end of the bridge: records what the miniapp sends, and answers when told to. */
class Phone implements Transport {
  sent: string[] = []
  drop: TransportDisconnectHandler = () => {}
  private deliver: TransportMessageHandler = () => {}
  private opened = false
  async open() {
    this.opened = true
  }
  send(raw: string) {
    this.sent.push(raw)
  }
  onMessage(handler: TransportMessageHandler) {
    this.deliver = handler
  }
  onDisconnect(handler: TransportDisconnectHandler) {
    this.drop = handler
  }
  close() {
    this.opened = false
  }
  isOpen() {
    return this.opened
  }
  say(payload: object, requestId?: string) {
    this.deliver(serializeEnvelope({payload, ...(requestId ? {requestId} : {})} as never))
  }
  lastRequest() {
    return parseEnvelope(this.sent.at(-1)!)!
  }
  answer(data: unknown) {
    this.say({type: MiniappResponseType.REQUEST_RESULT, ok: true, data}, this.lastRequest().requestId)
  }
}

const TEN_MINUTES = 10 * 60_000
let phone: Phone
let session: MiniappSession

/** What `promise` did, as it does it: "pending" until it settles. */
function watch(promise: Promise<unknown>) {
  const seen: {state: "pending" | "resolved" | "rejected"; value?: unknown} = {state: "pending"}
  promise.then(
    (value) => Object.assign(seen, {state: "resolved", value}),
    (value) => Object.assign(seen, {state: "rejected", value}),
  )
  return seen
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(async () => {
  phone = new Phone()
  session = new MiniappSession({transport: phone, packageName: "com.test.person"})
  const connected = session.connect()
  await settle()
  phone.say({type: MiniappResponseType.CONNECT_ACK, userId: "u", packageName: "com.test.person"})
  await connected
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
  session.disconnect()
})

describe("requests that wait for a person have no time limit", () => {
  const requests: Array<[string, string, () => Promise<unknown>, unknown]> = [
    ["blob.importFile", MiniappRequestType.BLOB_IMPORT, () => session.blob.importFile(), {key: "k", bytes: 3}],
    ["blob.share", MiniappRequestType.BLOB_SHARE, () => session.blob.share("k"), {success: true}],
    ["system.share", MiniappRequestType.SHARE, () => session.system.share({text: "hi"}), {success: true}],
    [
      "system.download",
      MiniappRequestType.DOWNLOAD,
      () => session.system.download({url: "https://example.com/a.pdf"}),
      {success: true},
    ],
    ["glasses.requestWifiSetup", MiniappRequestType.REQUEST_WIFI_SETUP, () => session.glasses.requestWifiSetup(), null],
    // Permission prompts: the host limits its own work after them.
    ["location.getOnce", MiniappRequestType.LOCATION_POLL, () => session.location.getOnce(), {lat: 1, lng: 2}],
    ...(["whip", "srt", undefined] as const).map((ingest): (typeof requests)[number] => [
      `stream.startStream ${ingest ?? "managed"}`,
      MiniappRequestType.MANAGED_STREAM_START,
      () => session.stream.startStream({ingest}),
      {streamId: "m-1"},
    ]),
    [
      "stream.startStream direct",
      MiniappRequestType.STREAM_START,
      () => session.stream.startStream({direct: "rtmp://example.com/live"}),
      {streamId: "u-1"},
    ],
  ]
  for (const [name, type, ask, answer] of requests) {
    test(`${name} takes an answer that comes after ten minutes`, async () => {
      const seen = watch(ask())
      expect((phone.lastRequest().payload as {type: string}).type).toBe(type)
      jest.advanceTimersByTime(TEN_MINUTES)
      await settle()
      expect(seen.state).toBe("pending")
      phone.answer(answer)
      await settle()
      expect(seen).toEqual({state: "resolved", value: answer ?? undefined})
    })
  }

  for (const [name, , ask] of requests) {
    test(`${name} ends when the session closes`, async () => {
      const seen = watch(ask())
      session.disconnect()
      await settle()
      expect(seen).toMatchObject({state: "rejected", value: {code: "REQUEST_ABORTED"}})
    })
  }

  test("a request that waits on no one still times out", async () => {
    const seen = watch(session.blob.get("k"))
    jest.advanceTimersByTime(60_000)
    await settle()
    expect(seen).toMatchObject({state: "rejected", value: {code: "ACTION_TIMEOUT"}})
  })
})

describe("blob.importFile settles without a file", () => {
  test("cancelling the picker resolves to null, however long it was open", async () => {
    const seen = watch(session.blob.importFile())
    jest.advanceTimersByTime(TEN_MINUTES)
    phone.answer(null)
    await settle()
    expect(seen).toEqual({state: "resolved", value: null})
  })

  test("the bridge to the phone dropping rejects it", async () => {
    const seen = watch(session.blob.importFile())
    phone.drop("miniapp stopped")
    await settle()
    expect(seen).toMatchObject({state: "rejected", value: {code: "NOT_CONNECTED"}})
  })
})
