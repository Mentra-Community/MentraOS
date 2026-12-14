import {describe, expect, test} from "@jest/globals"

// eslint-disable-next-line no-restricted-imports
import {
  createTransport,
  NoRouteError,
  type Endpoint,
  type GlassesMessage,
  type Link,
  type NativeTransport,
  type OutgoingFile,
} from "../transport/transport"

/** The native SDK's transport, which the wrapper hands every message and file to. */
class FakeNative implements NativeTransport {
  readonly sent: Array<{endpoint: Endpoint; message: GlassesMessage}> = []
  readonly files: Array<{endpoint: Endpoint; name: string}> = []
  failure: string | null = null
  async send(endpoint: Endpoint, message: GlassesMessage) {
    this.sent.push({endpoint, message})
    if (this.failure) throw new Error(this.failure)
    return {link: "bluetooth" as Link}
  }
  async sendFile(endpoint: Endpoint, file: OutgoingFile, onProgress?: (sent: number, total: number) => void) {
    this.files.push({endpoint, name: file.name})
    if (this.failure) throw new Error(this.failure)
    onProgress?.(file.size, file.size)
    return {link: "wifi" as Link}
  }
  routes() {
    return {messages: ["bluetooth"] as Link[], files: ["wifi"] as Link[]}
  }
}

const file: OutgoingFile = {path: "/tmp/a.apk", name: "a.apk", size: 10, sha256: "00"}

describe("the transport", () => {
  test("hands a message to the native transport, which says which link carried it", async () => {
    const native = new FakeNative()
    const transport = createTransport(native)
    await expect(transport.send("asg", {type: "request_battery_state"})).resolves.toEqual({link: "bluetooth"})
    expect(native.sent).toEqual([{endpoint: "asg", message: {type: "request_battery_state"}}])
  })

  test("hands a file to the native transport, with its progress", async () => {
    const native = new FakeNative()
    const progress: number[] = []
    await expect(createTransport(native).sendFile("asg", file, (sent) => progress.push(sent))).resolves.toEqual({
      link: "wifi",
    })
    expect(native.files).toEqual([{endpoint: "asg", name: "a.apk"}])
    expect(progress).toEqual([10])
  })

  test("fails what the native transport couldn't deliver with NoRouteError, saying it once", async () => {
    const native = new FakeNative()
    native.failure = "No route to asg: the glasses don't serve the transport"
    const transport = createTransport(native)
    for (const sending of [transport.send("asg", {type: "take_photo"}), transport.sendFile("asg", file)]) {
      await expect(sending).rejects.toBeInstanceOf(NoRouteError)
      await expect(sending).rejects.toThrow(/^No route to asg: the glasses don't serve the transport$/)
    }
  })

  test("names the links up now", () => {
    expect(createTransport(new FakeNative()).routes("asg")).toEqual({messages: ["bluetooth"], files: ["wifi"]})
  })
})
