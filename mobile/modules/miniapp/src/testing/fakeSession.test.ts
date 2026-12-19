import {describe, expect, test} from "bun:test"

import type {Rpc} from "../modules/ui"
import {fakeSession} from "./index"

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])

describe("fakeSession", () => {
  test("hears what is said, half-said first when it is long", async () => {
    const fake = fakeSession()
    const heard: Array<[string, boolean]> = []
    fake.session.transcription.on(({text, isFinal}) => heard.push([text, isFinal]))
    await fake.say("there is a dent in the door")
    await fake.say("all done")
    expect(heard).toEqual([
      ["there is a dent", false],
      ["there is a dent in the door", true],
      ["all done", true],
    ])
  })

  test("the camera hands out the photos shown, kept in blob storage", async () => {
    const fake = fakeSession({photos: {dent: JPEG}})
    fake.show("dent", "dent")
    const taken = await fake.session.camera.takePhoto({size: "low"})
    expect(await fake.session.blob.bytes(taken.key)).toEqual(JPEG)
    const camera = fake.session.camera.open({sound: true})
    const capture = await camera.capture()
    await capture.captured
    expect((await capture.photo()).mimeType).toBe("image/jpeg")
    expect(fake.taken.map(({name, options}) => [name, options])).toEqual([
      ["dent", {size: "low"}],
      ["dent", {sound: true}],
    ])
    expect(fake.photoName((await fake.session.blob.bytes(taken.key))!)).toBe("dent")
    await expect(fake.session.camera.takePhoto()).rejects.toThrow("show(name)")
    expect(() => fake.show("tire")).toThrow("No photo named tire")
  })

  test("records what is said, played and sent to the screen, and answers the screen's calls", async () => {
    const fake = fakeSession<{state: {n: number}; ping: Rpc<{at: number}, {pong: number}>}>()
    fake.session.ui.handle("ping", ({at}) => ({pong: at}))
    fake.session.ui.send("state", {n: 1})
    fake.session.ui.send("state", {n: 2})
    await fake.session.speaker.speak("Saved.")
    await fake.session.speaker.play({audioUrl: "ding.mp3"})
    expect(fake.spoken).toEqual(["Saved."])
    expect(fake.called(fake.session.speaker.play)).toEqual([[{audioUrl: "ding.mp3"}]])
    expect(fake.last("state")).toEqual({n: 2})
    expect(await fake.request("ping", {at: 3})).toEqual({pong: 3})
  })

  test("a blob keeps the details it was stored with, a stream's merged with what it closes with", async () => {
    const fake = fakeSession()
    await fake.session.blob.set("a", new Uint8Array([1]), {meta: {kind: "photo"}})
    expect((await fake.session.blob.get("a"))?.meta).toEqual({kind: "photo"})
    const writer = await fake.session.blob.createWriteStream("b", {mimeType: "audio/wav", meta: {title: "Standup"}})
    await writer.write(new Uint8Array([1, 2]))
    expect(await writer.close({seconds: 12})).toMatchObject({bytes: 2, meta: {title: "Standup", seconds: 12}})
    expect((await fake.session.blob.list()).map((blob) => blob.meta)).toEqual([
      {kind: "photo"},
      {title: "Standup", seconds: 12},
    ])
    expect((await fake.session.blob.copy("b", "c")).meta).toEqual({title: "Standup", seconds: 12})
    await fake.session.blob.set("plain", new Uint8Array([1]))
    expect(await fake.session.blob.get("plain")).not.toHaveProperty("meta")
  })

  test("fetches and blob transfers go to the fetch given, and settle", async () => {
    const calls: string[] = []
    const fake = fakeSession({
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${url}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
        return new Response(init?.method === "PUT" ? null : "hello")
      },
    })
    // A string is base64, as in the SDK.
    await fake.session.blob.set("a", "aGVsbG8=")
    expect(new TextDecoder().decode((await fake.session.blob.bytes("a"))!)).toBe("hello")
    await fake.session.blob.upload("a", "https://bucket/a")
    await fake.session.blob.setFromUrl("b", "https://bucket/b")
    void fake.session.auth.fetch("https://backend/api")
    await fake.settled()
    expect(calls).toEqual(["PUT https://bucket/a", "GET https://bucket/b", "GET https://backend/api"])
    expect(new TextDecoder().decode((await fake.session.blob.bytes("b"))!)).toBe("hello")
  })

  test("an upload the server refuses rejects, as on the phone", async () => {
    const fake = fakeSession({fetch: async () => new Response(null, {status: 503})})
    await fake.session.blob.set("a", new Uint8Array([1]))
    await expect(fake.session.blob.upload("a", "https://bucket/a")).rejects.toThrow("503")
  })

  test("storage, connection and the button reach the miniapp", async () => {
    const fake = fakeSession({storage: {k: "v"}})
    const events: string[] = []
    fake.session.glasses.onConnection(({connected}) => events.push(`connected ${connected}`))
    fake.session.input.onButtonPress(({pressType}) => events.push(`press ${pressType}`))
    expect(fake.session.capabilities).toBeNull()
    fake.connect()
    fake.press()
    expect(fake.session.capabilities).not.toBeNull()
    expect(events).toEqual(["connected true", "press short"])
    expect(await fake.session.storage.get("k")).toBe("v")
    await fake.session.storage.set("k2", "v2")
    expect(fake.storage.get("k2")).toBe("v2")
  })

  test("connecting reports the glasses' capabilities, named by the model connected", () => {
    const modes = [{width: 1280, height: 720, fps: [15, 24, 30]}]
    const fake = fakeSession({glasses: {camera: {video: {canRecord: true, canStream: true, modes}}}})
    const reported: unknown[] = []
    fake.session.onCapabilitiesChange((capabilities) => reported.push(capabilities))
    fake.connect(true, "Mentra Live 2")
    expect(fake.session.capabilities?.camera?.video.modes).toEqual(modes)
    expect(fake.session.capabilities?.modelName).toBe("Mentra Live 2")
    fake.connect(false)
    expect(reported).toEqual([{camera: {video: {canRecord: true, canStream: true, modes}}, modelName: "Mentra Live 2"}, null])
  })

  test("every on… function can be emitted to, typed from the SDK", () => {
    const fake = fakeSession()
    const heard: string[] = []
    fake.session.imu.onAccel(({x}) => heard.push(`accel ${x}`))
    fake.session.input.onTouch("double_tap", (data) => heard.push(`touch ${data.kind}`))
    const unsubscribe = fake.session.location.onUpdate(({lat}) => heard.push(`lat ${lat}`))
    fake.emit(fake.session.imu.onAccel, {x: 1, y: 0, z: 0, timestamp: 1})
    fake.emit(fake.session.input.onTouch, {kind: "double_tap"})
    fake.emit(fake.session.location.onUpdate, {lat: 2, lng: 3})
    unsubscribe()
    fake.emit(fake.session.location.onUpdate, {lat: 4, lng: 5})
    expect(heard).toEqual(["accel 1", "touch double_tap", "lat 2"])
  })

  test("every call is recorded, and any can be answered by the script", async () => {
    const fake = fakeSession()
    await fake.session.led.blink("green", 100, 100, 2)
    fake.session.dashboard.setContent("main", "Recording")
    await expect(fake.session.navigation.computeRoute({} as never)).rejects.toThrow("answer()")
    fake.answer(fake.session.location.getOnce, async () => ({lat: 1, lng: 2}))
    expect(await fake.session.location.getOnce()).toEqual({lat: 1, lng: 2})
    expect(fake.called(fake.session.led.blink)).toEqual([["green", 100, 100, 2]])
    expect(fake.calls.map(({api}) => api)).toEqual([
      "led.blink",
      "dashboard.setContent",
      "navigation.computeRoute",
      "location.getOnce",
    ])
  })

  test("a setting this Mentra App can't read throws as an older app's does", async () => {
    const fake = fakeSession({configuration: {modes: [], defaultMode: "auto"}, unsupported: ["modes"]})
    await expect(fake.session.configuration.get("modes")).rejects.toMatchObject({code: "NEEDS_NEWER_APP"})
    expect(await fake.session.configuration.get("defaultMode")).toBe("auto")
  })

  test("configuration, permissions, actions and the screen are scriptable", async () => {
    const fake = fakeSession({configuration: {mode: "auto"}, denied: ["camera"]})
    const changes: string[][] = []
    fake.session.configuration.onChange((keys) => changes.push(keys))
    expect(await fake.session.configuration.get("mode")).toBe("auto")
    fake.configure("mode", "manual")
    expect(await fake.session.configuration.get("mode")).toBe("manual")
    expect(changes).toEqual([["mode"]])
    expect(fake.session.camera.hasPermission).toBe(false)
    fake.permit("camera", true)
    expect(fake.session.permissions.has("camera")).toBe(true)
    fake.session.actions.handle("greet", ({name}) => `hello ${name}`)
    expect(await fake.invoke("greet", {name: "Ada"})).toBe("hello Ada")
    let opened = 0
    fake.session.ui.onOpen(() => opened++)
    fake.open()
    expect(opened).toBe(1)
  })

  test("a fake host's screen gets the frames the SDK sends it, and its calls are answered with their ids", async () => {
    type Channels = {state: {n: number}; add: Rpc<{n: number}, number>; fail: Rpc<object, never>; tap: {at: number}}
    const frames: unknown[] = []
    const fake = fakeSession<Channels>({screen: (frame) => frames.push(frame), blobUrl: (key) => `http://host/${key}`})
    const taps: number[] = []
    let opened = 0
    fake.session.ui.onOpen(() => opened++)
    fake.session.ui.handle("add", ({n}) => n + 1)
    fake.session.ui.handle("fail", () => {
      throw Object.assign(new Error("nope"), {code: "NOPE"})
    })
    fake.session.ui.on("tap", ({at}) => taps.push(at))
    fake.fromScreen({type: "UI_OPEN"})
    fake.session.ui.send("state", {n: 1})
    fake.fromScreen({type: "UI_MESSAGE", channel: "add", payload: {n: 2}, seq: 1, requestId: "r1"})
    fake.fromScreen({type: "UI_MESSAGE", channel: "fail", payload: {}, seq: 2, requestId: "r2"})
    fake.fromScreen({type: "UI_MESSAGE", channel: "tap", payload: {at: 5}, seq: 3})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(opened).toBe(1)
    expect(taps).toEqual([5])
    expect(frames).toEqual([
      {type: "UI_SEND", channel: "state", payload: {n: 1}, seq: 1},
      {type: "UI_SEND", channel: "add", payload: {ok: true, result: 3}, seq: 2, requestId: "r1"},
      {
        type: "UI_SEND",
        channel: "fail",
        payload: {ok: false, error: {message: "nope", code: "NOPE"}},
        seq: 3,
        requestId: "r2",
      },
    ])
    expect((await fake.session.blob.set("a", new Uint8Array([1]))).url).toBe("http://host/a")
  })
})
