import {describe, expect, test} from "@jest/globals"

import {decode, encode, type Envelope, type Frame} from "../transport/envelope"
import type {FileLink, Link, MessageLink, OutgoingFile} from "../transport/links/types"
import {createTransport, NoRouteError} from "../transport/transport"

/** A link the test drives: up or down, and the glasses at its far end. */
class FakeLink implements MessageLink {
  readonly sent: Frame[] = []
  private readonly changes = new Set<(up: boolean) => void>()
  private readonly frames = new Set<(frame: string) => void>()
  /** Whether the glasses answer what arrives with an ack. */
  answers = true
  /** The glasses received it but the ack is lost, as when the link drops right after. */
  loseAcks = false
  /** The link is up but won't take a message, as Bluetooth with one over the BES's msg_coc. */
  refuses = false
  constructor(
    readonly name: Link,
    private isUp = true,
  ) {}
  up() {
    return this.isUp
  }
  set(up: boolean) {
    this.isUp = up
    this.changes.forEach((listener) => listener(up))
  }
  onChange(listener: (up: boolean) => void) {
    this.changes.add(listener)
    return () => this.changes.delete(listener)
  }
  onFrame(listener: (frame: string) => void) {
    this.frames.add(listener)
    return () => this.frames.delete(listener)
  }
  async send(text: string) {
    if (!this.isUp) throw new Error(`${this.name} is down`)
    if (this.refuses) throw new Error(`${this.name} refused it`)
    const frame = decode(text)!
    this.sent.push(frame)
    if (frame.type === "transport" && this.answers && !this.loseAcks) {
      setTimeout(() => this.deliver({...frame, type: "transport_ack"} as Frame), 0)
    }
  }
  /** The glasses send `frame` over this link. */
  deliver(frame: Frame) {
    this.frames.forEach((listener) => listener(encode(frame)))
  }
}

class FakeFileLink implements FileLink {
  readonly sent: string[] = []
  fail = false
  constructor(
    readonly name: Link,
    private isUp: boolean,
    private readonly fast: boolean,
  ) {}
  private readonly changes = new Set<(up: boolean) => void>()
  up() {
    return this.isUp
  }
  set(up: boolean) {
    this.isUp = up
    this.changes.forEach((listener) => listener(up))
  }
  onChange(listener: (up: boolean) => void) {
    this.changes.add(listener)
    return () => this.changes.delete(listener)
  }
  carries(file: OutgoingFile) {
    return this.fast || !file.needsFastLink
  }
  async send(_endpoint: string, file: OutgoingFile) {
    if (this.fail) throw new Error(`${this.name} failed`)
    this.sent.push(file.name)
  }
}

const timing = {ackMs: 20, messageGiveUpMs: 300, fileWaitMs: 200}
const file: OutgoingFile = {path: "/tmp/a.apk", name: "a.apk", size: 10, sha256: "00"}

function setup(bluetoothUp = true, wifiUp = false) {
  const bluetooth = new FakeLink("bluetooth", bluetoothUp)
  const wifi = new FakeLink("wifi", wifiUp)
  const besUpdate = new FakeLink("bes-update", false)
  const wifiFiles = new FakeFileLink("wifi", wifiUp, true)
  const bluetoothFiles = new FakeFileLink("bluetooth", bluetoothUp, false)
  const transport = createTransport(
    {
      messages: {"asg": [bluetooth, wifi], "bes-updater": [besUpdate]},
      files: {"asg": [wifiFiles, bluetoothFiles], "bes-updater": []},
    },
    {timing, session: "phone-1"},
  )
  return {transport, bluetooth, wifi, wifiFiles, bluetoothFiles}
}

const envelopes = (link: FakeLink) => link.sent.filter((frame): frame is Envelope => frame.type === "transport")

describe("messages", () => {
  test("go over Bluetooth when it is up, even with Wi-Fi up", async () => {
    const {transport, bluetooth, wifi} = setup(true, true)
    expect(await transport.send("asg", {type: "ota_start"})).toEqual({link: "bluetooth"})
    expect(envelopes(bluetooth)).toMatchObject([
      {endpoint: "asg", session: "phone-1", seq: 1, message: {type: "ota_start"}},
    ])
    expect(wifi.sent).toEqual([])
  })

  test("go over Wi-Fi when only Wi-Fi is up, as while the BES restarts", async () => {
    const {transport, wifi} = setup(false, true)
    expect(await transport.send("asg", {type: "ota_status"})).toEqual({link: "wifi"})
    expect(envelopes(wifi)).toHaveLength(1)
  })

  test("fail at once when no link is up", async () => {
    const {transport, bluetooth} = setup(false, false)
    await expect(transport.send("asg", {type: "ota_start"})).rejects.toBeInstanceOf(NoRouteError)
    expect(bluetooth.sent).toEqual([])
  })

  test("count up within the session", async () => {
    const {transport, bluetooth} = setup()
    await transport.send("asg", {type: "a"})
    await transport.send("asg", {type: "b"})
    expect(envelopes(bluetooth).map((envelope) => envelope.seq)).toEqual([1, 2])
  })

  test("a link lost mid-send retries the same message on the other link", async () => {
    const {transport, bluetooth, wifi} = setup(true, true)
    bluetooth.answers = false
    const sending = transport.send("asg", {type: "ota_start"})
    await new Promise((resolve) => setTimeout(resolve, 5))
    bluetooth.set(false)
    expect(await sending).toEqual({link: "wifi"})
    expect(envelopes(wifi).map((envelope) => envelope.seq)).toEqual(
      envelopes(bluetooth).map((envelope) => envelope.seq),
    )
  })

  test("a message Bluetooth refuses while up goes over Wi-Fi", async () => {
    const {transport, bluetooth, wifi} = setup(true, true)
    bluetooth.refuses = true
    expect(await transport.send("asg", {type: "big"})).toEqual({link: "wifi"})
    expect(envelopes(wifi)).toHaveLength(1)
  })

  test("a message only a refusing link could carry fails at its deadline, not by flooding it", async () => {
    const {transport, bluetooth} = setup(true, false)
    bluetooth.refuses = true
    await expect(transport.send("asg", {type: "big"})).rejects.toThrow("not acknowledged")
  })

  test("an unacknowledged send is tried again until the deadline, then fails", async () => {
    const {transport, bluetooth} = setup()
    bluetooth.answers = false
    await expect(transport.send("asg", {type: "ota_start"})).rejects.toThrow("not acknowledged")
    expect(envelopes(bluetooth).length).toBeGreaterThan(1)
    expect(new Set(envelopes(bluetooth).map((envelope) => envelope.seq))).toEqual(new Set([1]))
  })

  test("waits for a link to come back when the only one dropped mid-send", async () => {
    const {transport, bluetooth, wifi} = setup(true, false)
    bluetooth.answers = false
    const sending = transport.send("asg", {type: "ota_start"})
    await new Promise((resolve) => setTimeout(resolve, 5))
    bluetooth.set(false)
    setTimeout(() => wifi.set(true), 30)
    expect(await sending).toEqual({link: "wifi"})
  })

  test("only the BES update channel reaches the BES updater", async () => {
    const {transport, bluetooth, wifi} = setup(true, true)
    await expect(transport.send("bes-updater", {type: "x"})).rejects.toBeInstanceOf(NoRouteError)
    expect(bluetooth.sent).toEqual([])
    expect(wifi.sent).toEqual([])
    expect(transport.routes("bes-updater")).toEqual({messages: [], files: []})
  })
})

describe("from the glasses", () => {
  const fromGlasses = (seq: number, type = "photo_captured"): Envelope => ({
    type: "transport",
    v: 1,
    endpoint: "asg",
    session: "glasses-1",
    seq,
    message: {type},
  })

  test("each message is acknowledged on its link and delivered once, whichever link repeats it", () => {
    const {transport, bluetooth, wifi} = setup(true, true)
    const heard: string[] = []
    transport.onMessage(({message, link}) => heard.push(`${message.type} ${link}`))
    bluetooth.deliver(fromGlasses(1))
    wifi.deliver(fromGlasses(1)) // retried on Wi-Fi after its ack was lost
    wifi.deliver(fromGlasses(2, "ota_status"))
    expect(heard).toEqual(["photo_captured bluetooth", "ota_status wifi"])
    expect(bluetooth.sent).toMatchObject([{type: "transport_ack", session: "glasses-1", seq: 1}])
    expect(wifi.sent).toMatchObject([
      {type: "transport_ack", seq: 1},
      {type: "transport_ack", seq: 2},
    ])
  })

  test("a new glasses session starts its count again", () => {
    const {transport, bluetooth} = setup()
    const heard: number[] = []
    transport.onMessage(() => heard.push(heard.length))
    bluetooth.deliver(fromGlasses(1))
    bluetooth.deliver({...fromGlasses(1), session: "glasses-2"})
    expect(heard).toHaveLength(2)
  })

  test("frames of another version or shape are ignored", () => {
    const {transport, bluetooth} = setup()
    const heard: unknown[] = []
    transport.onMessage((message) => heard.push(message))
    bluetooth.deliver({...fromGlasses(1), v: 2} as unknown as Frame)
    expect(decode("{not json")).toBeNull()
    expect(
      decode(JSON.stringify({type: "transport", v: 1, endpoint: "asg", session: "s", seq: 0, message: {type: "x"}})),
    ).toBeNull()
    expect(heard).toEqual([])
  })
})

describe("files", () => {
  test("go over Wi-Fi when it is up", async () => {
    const {transport, wifiFiles, bluetoothFiles} = setup(true, true)
    await transport.sendFile("asg", file)
    expect(wifiFiles.sent).toEqual(["a.apk"])
    expect(bluetoothFiles.sent).toEqual([])
  })

  test("go over Bluetooth's data channel when only it is up", async () => {
    const {transport, bluetoothFiles} = setup(true, false)
    await transport.sendFile("asg", file)
    expect(bluetoothFiles.sent).toEqual(["a.apk"])
  })

  test("a file too big for Bluetooth waits for Wi-Fi", async () => {
    const {transport, wifiFiles, bluetoothFiles} = setup(true, false)
    const sending = transport.sendFile("asg", {...file, name: "system.zip", needsFastLink: true})
    setTimeout(() => wifiFiles.set(true), 30)
    await sending
    expect(wifiFiles.sent).toEqual(["system.zip"])
    expect(bluetoothFiles.sent).toEqual([])
  })

  test("a file with no link up by the deadline fails, naming what it waited for", async () => {
    const {transport} = setup(false, false)
    await expect(transport.sendFile("asg", file)).rejects.toThrow("waited 200 ms for wifi or bluetooth")
  })

  test("a file that fails on Wi-Fi goes over Bluetooth", async () => {
    const {transport, wifiFiles, bluetoothFiles} = setup(true, true)
    wifiFiles.fail = true
    const sending = transport.sendFile("asg", file)
    await new Promise((resolve) => setTimeout(resolve, 0))
    wifiFiles.set(false)
    await sending
    expect(bluetoothFiles.sent).toEqual(["a.apk"])
  })

  test("routes name the links up now", () => {
    const {transport} = setup(true, false)
    expect(transport.routes("asg")).toEqual({messages: ["bluetooth"], files: ["bluetooth"]})
  })
})
