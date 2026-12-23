/// <reference types="bun-types" />
import {afterEach, beforeEach, describe, expect, jest, test} from "bun:test"

import {parseEnvelope, serializeEnvelope} from "./envelope"
import {MiniappRequestType, MiniappResponseType} from "./protocol"
import {MiniappSession} from "./session"
import type {Transport, TransportDisconnectHandler, TransportMessageHandler} from "./transport/types"

/** The phone's end of the bridge: records what the miniapp sends, and answers when told to. */
class Phone implements Transport {
  sent: string[] = []
  /** What sending throws, as a transport that isn't there does. */
  broken: Error | null = null
  drop: TransportDisconnectHandler = () => {}
  private deliver: TransportMessageHandler = () => {}
  private opened = false
  async open() {
    this.opened = true
  }
  send(raw: string) {
    if (this.broken) throw this.broken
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

describe("the SDK waits for the Mentra App's answer, however long it takes", () => {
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
    ["blob.get", MiniappRequestType.BLOB_GET, () => session.blob.get("k"), {key: "k"}],
    [
      "camera.takePhoto from the glasses",
      MiniappRequestType.PHOTO_V2,
      () => session.camera.takePhoto({source: "glasses"}),
      {key: "photo/1"},
    ],
    ["camera.takePhoto", MiniappRequestType.PHOTO_V2, () => session.camera.takePhoto(), {key: "photo/1"}],
    ["camera.takePhoto, timeoutMs 0", MiniappRequestType.PHOTO_V2, () => session.camera.takePhoto({timeoutMs: 0}), {}],
    [
      "actions.invoke",
      MiniappRequestType.ACTION_INVOKE,
      () => session.actions.invoke("com.other", "run", {}, {timeoutMs: 120_000}),
      "done",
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
})

describe("a photo's own timeoutMs", () => {
  test("ends the wait, and the photo that comes later goes nowhere", async () => {
    const seen = watch(session.camera.takePhoto({source: "glasses", timeoutMs: 24_000}))
    jest.advanceTimersByTime(23_999)
    await settle()
    expect(seen.state).toBe("pending")
    jest.advanceTimersByTime(1)
    await settle()
    expect(seen).toMatchObject({state: "rejected", value: {code: "ACTION_TIMEOUT"}})
    phone.answer({key: "photo/1"})
    await settle()
    expect(seen.state).toBe("rejected")
  })

  test("applies to each stage of a capture", async () => {
    const capture = session.camera.capture({timeoutMs: 24_000})
    phone.answer(null)
    await settle()
    const captured = watch(capture.captured)
    await settle()
    jest.advanceTimersByTime(20_000)
    phone.answer(null)
    await settle()
    expect(captured.state).toBe("resolved")
    const photo = watch(capture.photo())
    await settle()
    jest.advanceTimersByTime(23_999)
    await settle()
    expect(photo.state).toBe("pending")
    jest.advanceTimersByTime(1)
    await settle()
    expect(photo).toMatchObject({state: "rejected", value: {code: "ACTION_TIMEOUT"}})
  })

  test("longer than a minute is honored", async () => {
    const seen = watch(session.camera.takePhoto({source: "glasses", timeoutMs: 90_000}))
    jest.advanceTimersByTime(89_000)
    phone.answer({key: "photo/1"})
    await settle()
    expect(seen.state).toBe("resolved")
  })
})

describe("a request that can't reach the Mentra App rejects at once", () => {
  const notConnected = {state: "rejected", value: {code: "NOT_CONNECTED"}}
  const connect = (transport: Phone) => {
    const other = new MiniappSession({transport, packageName: "com.test.other", connectTimeoutMs: 20})
    return {other, connected: watch(other.connect())}
  }
  const ack = (transport: Phone) =>
    transport.say({type: MiniappResponseType.CONNECT_ACK, userId: "u", packageName: "com.test.other"})

  test("made after the bridge dropped", async () => {
    phone.drop("miniapp stopped")
    const sent = phone.sent.length
    const seen = watch(session.blob.get("k"))
    await settle()
    expect(seen).toMatchObject(notConnected)
    expect(phone.sent.length).toBe(sent)
  })

  test("whose send throws, and the next one still works", async () => {
    session.on("error", () => {})
    phone.broken = new Error("not connected")
    const seen = watch(session.blob.get("k"))
    await settle()
    expect(seen).toMatchObject(notConnected)
    phone.broken = null
    const next = watch(session.blob.get("k"))
    phone.answer({key: "k"})
    await settle()
    expect(next.state).toBe("resolved")
  })

  test("queued before the handshake, whose send then throws", async () => {
    const transport = new Phone()
    const {other} = connect(transport)
    other.on("error", () => {})
    const seen = watch(other.blob.get("k"))
    await settle()
    transport.broken = new Error("not connected")
    ack(transport)
    await settle()
    expect(seen).toMatchObject(notConnected)
    other.disconnect()
  })

  test("made after a failed handshake, until connect() is called again", async () => {
    const transport = new Phone()
    const {other, connected} = connect(transport)
    other.on("error", () => {})
    await settle()
    jest.advanceTimersByTime(20)
    await settle()
    expect(connected.state).toBe("rejected")
    const lost = watch(other.blob.get("k"))
    await settle()
    expect(lost).toMatchObject(notConnected)

    const again = watch(other.connect())
    const queued = watch(other.blob.get("k"))
    await settle()
    ack(transport)
    await settle()
    expect(again.state).toBe("resolved")
    transport.answer({key: "k"})
    await settle()
    expect(queued.state).toBe("resolved")
    other.disconnect()
  })

  test("made after a failed handshake, until the host's answer comes late", async () => {
    const transport = new Phone()
    const {other, connected} = connect(transport)
    other.on("error", () => {})
    await settle()
    jest.advanceTimersByTime(20)
    await settle()
    expect(connected.state).toBe("rejected")
    const lost = watch(other.blob.get("k"))
    await settle()
    ack(transport)
    await settle()
    // Rejected as it was made: the late answer doesn't send it.
    expect(lost).toMatchObject(notConnected)

    const seen = watch(other.blob.get("k"))
    await settle()
    transport.answer({key: "k"})
    await settle()
    expect(seen.state).toBe("resolved")
    other.disconnect()
  })

  test("but one made before the first connection waits for it", async () => {
    const transport = new Phone()
    const other = new MiniappSession({transport, packageName: "com.test.other"})
    const seen = watch(other.blob.get("k"))
    void other.connect()
    await settle()
    ack(transport)
    await settle()
    transport.answer({key: "k"})
    await settle()
    expect(seen.state).toBe("resolved")
    other.disconnect()
  })

  test("a handshake that completes late lets requests through again", async () => {
    const transport = new Phone()
    const {other} = connect(transport)
    other.on("error", () => {})
    await settle()
    jest.advanceTimersByTime(20)
    await settle()
    ack(transport)
    await settle()
    const seen = watch(other.blob.get("k"))
    transport.answer({key: "k"})
    await settle()
    expect(seen.state).toBe("resolved")
    other.disconnect()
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
