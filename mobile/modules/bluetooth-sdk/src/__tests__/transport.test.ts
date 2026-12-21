import {describe, expect, test} from "@jest/globals"

// eslint-disable-next-line no-restricted-imports
import {
  createTransport,
  GlassesError,
  type Body,
  type GlassesEvent,
  type Link,
  type MessageOptions,
  type NativeTransport,
  type Node,
  type OutgoingFile,
} from "../transport/transport"

/** The native SDK's transport, which the wrapper hands everything to. */
class FakeNative implements NativeTransport {
  readonly sent: Array<{to: Node; type: string; body: Body; options: MessageOptions}> = []
  readonly requests: Array<{to: Node; type: string; options: MessageOptions; timeoutMs: number}> = []
  readonly files: Array<{to: Node; name: string}> = []
  failure: Error | null = null
  eventListener: ((event: GlassesEvent) => void) | null = null
  async send(to: Node, type: string, body: Body, options: MessageOptions) {
    this.sent.push({to, type, body, options})
    if (this.failure) throw this.failure
    return {link: "bluetooth" as Link}
  }
  async request(
    to: Node,
    type: string,
    _body: Body,
    options: MessageOptions,
    timeoutMs: number,
    onProgress: (body: Body) => void,
  ) {
    this.requests.push({to, type, options, timeoutMs})
    if (this.failure) throw this.failure
    onProgress({percent: 50})
    return {fov: 90}
  }
  on(listener: (event: GlassesEvent) => void) {
    this.eventListener = listener
    return () => {
      this.eventListener = null
    }
  }
  onSession() {
    return () => {}
  }
  async sendFile(to: Node, file: OutgoingFile, onProgress?: (sent: number, total: number) => void) {
    this.files.push({to, name: file.name})
    if (this.failure) throw this.failure
    onProgress?.(file.size, file.size)
    return {link: "wifi" as Link}
  }
  onFile() {
    return () => {}
  }
  routes() {
    return {messages: ["bluetooth"] as Link[], files: ["wifi"] as Link[]}
  }
}

const file: OutgoingFile = {path: "/tmp/a.apk", name: "a.apk", size: 10, sha256: "00"}
const coded = (code: string, message: string) => Object.assign(new Error(message), {code})

describe("the transport", () => {
  test("hands an event to the native transport, which says which link carried it", async () => {
    const native = new FakeNative()
    await expect(createTransport(native).send("asg", "request_battery_state")).resolves.toEqual({link: "bluetooth"})
    expect(native.sent).toEqual([{to: "asg", type: "request_battery_state", body: {}, options: {}}])
  })

  test("resolves a request with its ok's body, with its progress, waiting 10 s by default", async () => {
    const native = new FakeNative()
    const progress: Body[] = []
    await expect(
      createTransport(native).request(
        "asg",
        "get_fov",
        {},
        {key: "fov", ttl: 500, onProgress: (body) => progress.push(body)},
      ),
    ).resolves.toEqual({fov: 90})
    expect(native.requests).toEqual([{to: "asg", type: "get_fov", options: {key: "fov", ttl: 500}, timeoutMs: 10_000}])
    expect(progress).toEqual([{percent: 50}])
  })

  test("hands a file to the native transport, with its progress", async () => {
    const native = new FakeNative()
    const progress: number[] = []
    await expect(createTransport(native).sendFile("bes", file, (sent) => progress.push(sent))).resolves.toEqual({
      link: "wifi",
    })
    expect(native.files).toEqual([{to: "bes", name: "a.apk"}])
    expect(progress).toEqual([10])
  })

  test("hears the glasses' events until unsubscribed", () => {
    const native = new FakeNative()
    const heard: GlassesEvent[] = []
    const stop = createTransport(native).on((event) => heard.push(event))
    native.eventListener?.({from: "asg", type: "battery_status", body: {level: 80}})
    stop()
    expect(native.eventListener).toBeNull()
    expect(heard).toEqual([{from: "asg", type: "battery_status", body: {level: 80}}])
  })

  test("fails with GlassesError carrying the native code", async () => {
    const native = new FakeNative()
    native.failure = coded("peer_restarted", "asg restarted")
    const transport = createTransport(native)
    for (const sending of [
      transport.send("asg", "take_photo"),
      transport.request("asg", "get_fov"),
      transport.sendFile("asg", file),
    ]) {
      const error = await sending.catch((e) => e)
      expect(error).toBeInstanceOf(GlassesError)
      expect(error.code).toBe("peer_restarted")
      expect(error.message).toBe("asg restarted")
    }
  })
})
