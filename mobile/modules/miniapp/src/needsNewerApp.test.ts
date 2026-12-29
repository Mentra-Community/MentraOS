/// <reference types="bun-types" />
import {describe, expect, test} from "bun:test"

import {parseEnvelope, serializeEnvelope} from "./envelope"
import {NeedsNewerMentraAppError} from "./needsNewerApp"
import {MiniappErrorCode, MiniappRequestType, MiniappResponseType} from "./protocol"
import {MiniappSession} from "./session"
import type {Transport, TransportMessageHandler} from "./transport/types"

class FakeTransport implements Transport {
  sent: string[] = []
  private handler: TransportMessageHandler | null = null
  private open_ = false
  async open() {
    this.open_ = true
  }
  send(raw: string) {
    this.sent.push(raw)
  }
  onMessage(handler: TransportMessageHandler) {
    this.handler = handler
  }
  onDisconnect() {}
  close() {
    this.open_ = false
  }
  isOpen() {
    return this.open_
  }
  deliver(payload: object) {
    this.handler?.(serializeEnvelope({payload} as never))
  }
  types(): string[] {
    return this.sent.map((raw) => (parseEnvelope(raw)!.payload as {type: string}).type)
  }
}

/** A connected session whose host's CONNECT_ACK carries `ack`. */
async function connected(ack: Record<string, unknown>) {
  const transport = new FakeTransport()
  const session = new MiniappSession({transport, packageName: "com.test.compat"})
  const connecting = session.connect()
  await Promise.resolve()
  transport.deliver({type: MiniappResponseType.CONNECT_ACK, userId: "u", packageName: "com.test.compat", ...ack})
  await connecting
  return {session, transport}
}

const ack = (requestTypes: string[]) => ({requestTypes})

describe("a request this Mentra App doesn't implement", () => {
  test("is refused before sending, with the standard error naming it", async () => {
    const {session, transport} = await connected(ack([MiniappRequestType.CONNECT]))
    const sent = transport.sent.length
    const failure = session.sendRequest({type: MiniappRequestType.CAMERA_SESSION_READY})
    await expect(failure).rejects.toBeInstanceOf(NeedsNewerMentraAppError)
    await expect(failure).rejects.toMatchObject({
      code: MiniappErrorCode.NEEDS_NEWER_APP,
      unsupported: MiniappRequestType.CAMERA_SESSION_READY,
    })
    session.sendOneShot({type: MiniappRequestType.TELEMETRY_CAPTURE})
    expect(transport.sent.length).toBe(sent)
  })

  test("is refused when it was queued before CONNECT_ACK, and a supported one is still sent", async () => {
    const transport = new FakeTransport()
    const session = new MiniappSession({transport, packageName: "com.test.compat"})
    const connecting = session.connect()
    const unsupported = session.sendRequest({type: MiniappRequestType.CAMERA_SESSION_READY})
    const supported = session.sendRequest({type: MiniappRequestType.BLOB_USAGE})
    await Promise.resolve()
    transport.deliver({
      type: MiniappResponseType.CONNECT_ACK,
      userId: "u",
      packageName: "com.test.compat",
      requestTypes: [MiniappRequestType.CONNECT, MiniappRequestType.BLOB_USAGE],
    })
    await connecting
    await expect(unsupported).rejects.toBeInstanceOf(NeedsNewerMentraAppError)
    expect(transport.types()).toEqual([MiniappRequestType.CONNECT, MiniappRequestType.BLOB_USAGE])
    session.disconnect()
    await supported.catch(() => {})
  })

  test("only request types are checked: a host listing them all, as the engine does, gets every frame, UI_SEND too", async () => {
    // The engine's CONNECT_ACK lists Object.values(MiniappRequestType); the UI channel's frames are relayed apart.
    const {session, transport} = await connected(ack(Object.values(MiniappRequestType)))
    session.sendOneShot({type: "UI_SEND", channel: "state", payload: {}, seq: 0})
    for (const type of Object.values(MiniappRequestType)) session.sendOneShot({type})
    expect(transport.types()).toEqual([MiniappRequestType.CONNECT, "UI_SEND", ...Object.values(MiniappRequestType)])
  })

  test("is sent to a host that doesn't list its request types", async () => {
    const {session, transport} = await connected({})
    void session.sendRequest({type: MiniappRequestType.CAMERA_SESSION_READY}).catch(() => {})
    expect(transport.types()).toContain(MiniappRequestType.CAMERA_SESSION_READY)
    session.disconnect()
  })
})

describe("a setting value this Mentra App doesn't understand", () => {
  test("throws the standard error from configuration.get, and leaves the others readable", async () => {
    const {session} = await connected({configuration: {name: "Site A"}, configurationUnsupported: ["form"]})
    await expect(session.configuration.get("form")).rejects.toMatchObject({
      code: MiniappErrorCode.NEEDS_NEWER_APP,
      unsupported: 'setting "form"',
    })
    expect(await session.configuration.get("name")).toBe("Site A")
  })

  test("is announced as a change when an update makes it readable", async () => {
    const {session, transport} = await connected({configurationUnsupported: ["form"]})
    const changes: string[][] = []
    session.configuration.onChange((keys) => changes.push(keys))
    transport.deliver({type: MiniappResponseType.CONFIGURATION_UPDATE, configuration: {form: {fields: [], tables: []}}})
    expect(changes).toEqual([["form"]])
    expect(await session.configuration.get("form")).toEqual({fields: [], tables: []})
  })
})
