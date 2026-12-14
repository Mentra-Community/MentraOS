import {describe, expect, test} from "@jest/globals"

import type {FileLink, Link, OutgoingFile} from "../transport/links/types"
import {
  createTransport,
  NoRouteError,
  type Endpoint,
  type GlassesMessage,
  type NativeMessages,
} from "../transport/transport"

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

/** The native SDK's transport, which the wrapper hands every message to. */
class FakeNative implements NativeMessages {
  readonly sent: Array<{endpoint: Endpoint; message: GlassesMessage}> = []
  readonly asked: Endpoint[] = []
  failure: string | null = null
  async send(endpoint: Endpoint, message: GlassesMessage) {
    this.sent.push({endpoint, message})
    if (this.failure) throw new Error(this.failure)
    return {link: "bluetooth" as Link}
  }
  routes(endpoint: Endpoint): Link[] {
    this.asked.push(endpoint)
    return ["bluetooth"]
  }
}

const timing = {fileWaitMs: 200}
const file: OutgoingFile = {path: "/tmp/a.apk", name: "a.apk", size: 10, sha256: "00"}

function setup(bluetoothUp = true, wifiUp = false) {
  const native = new FakeNative()
  const wifiFiles = new FakeFileLink("wifi", wifiUp, true)
  const bluetoothFiles = new FakeFileLink("bluetooth", bluetoothUp, false)
  const transport = createTransport({files: {"asg": [wifiFiles, bluetoothFiles], "bes-updater": []}}, native, {timing})
  return {transport, native, wifiFiles, bluetoothFiles}
}

describe("messages", () => {
  test("go to the native transport, which says which link carried them", async () => {
    const {transport, native} = setup()
    await expect(transport.send("asg", {type: "request_battery_state"})).resolves.toEqual({link: "bluetooth"})
    expect(native.sent).toEqual([{endpoint: "asg", message: {type: "request_battery_state"}}])
  })

  test("one the native transport couldn't deliver fails with NoRouteError", async () => {
    const {transport, native} = setup()
    native.failure = "the glasses don't serve the transport"
    const sending = transport.send("asg", {type: "take_photo"})
    await expect(sending).rejects.toBeInstanceOf(NoRouteError)
    await expect(sending).rejects.toThrow("No route to asg: the glasses don't serve the transport")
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
    const {transport, native} = setup(true, false)
    expect(transport.routes("asg")).toEqual({messages: ["bluetooth"], files: ["bluetooth"]})
    expect(native.asked).toEqual(["asg"])
  })
})
