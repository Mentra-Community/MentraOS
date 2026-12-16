import {describe, expect, mock, test} from "bun:test"
import type {MiniappSession} from "@mentra/miniapp/background"
import {WAV_HEADER_BYTES} from "../elevenLabsHelpers"
import {ElevenLabsController} from "./ElevenLabsController"

function captureFixture() {
  const write = mock(async (_data: Uint8Array) => {})
  const writer = {
    write,
    writeAt: mock(async (_offset: number, _data: Uint8Array) => {}),
    close: mock(async (_metadata: {durationMs: number}) => ({
      uri: "file:///elevenlabs-conversation.wav",
      bytes: WAV_HEADER_BYTES + write.mock.calls.slice(1).reduce((size, [data]) => size + data.byteLength, 0),
    })),
    abort: mock(async () => {}),
  }
  const session = {
    blob: {createWriteStream: async () => writer},
  } as unknown as MiniappSession
  return {controller: new ElevenLabsController(session), writer}
}

describe("ElevenLabs recording finalization", () => {
  test("saves a short recording still buffered when the conversation ends", async () => {
    const {controller, writer} = captureFixture()
    const pcm = new Uint8Array([1, 2, 3, 4])
    await controller["ensureCapture"]()
    controller["appendCapturePcm"](pcm)
    await controller["finalizeCapture"]()

    expect(writer.write).toHaveBeenNthCalledWith(2, pcm)
    const [offset, header] = writer.writeAt.mock.calls[0]!
    expect(offset).toBe(0)
    expect(new DataView(header.buffer, header.byteOffset).getUint32(40, true)).toBe(pcm.length)
    expect(writer.close).toHaveBeenCalledTimes(1)
    expect(writer.abort).not.toHaveBeenCalled()
    expect(controller["recording"].status).toBe("ready")
  })

  test("commits buffered writes queued before stop without losing the final samples", async () => {
    const {controller, writer} = captureFixture()
    const first = new Uint8Array(64 * 1024).fill(1)
    const tail = new Uint8Array([2, 3])
    await controller["ensureCapture"]()
    controller["appendCapturePcm"](first)
    controller["appendCapturePcm"](tail)
    await controller["finalizeCapture"]()

    const samples = writer.write.mock.calls.slice(1).flatMap(([bytes]) => [...bytes])
    expect(samples.length).toBe(first.length + tail.length)
    expect(samples.slice(-2)).toEqual([...tail])
    expect(controller["recording"].bytes).toBe(WAV_HEADER_BYTES + first.length + tail.length)
  })

  test("waits for a write already in progress before patching the WAV header", async () => {
    const {controller, writer} = captureFixture()
    await controller["ensureCapture"]()
    const started = Promise.withResolvers<void>()
    const drained = Promise.withResolvers<void>()
    writer.write.mockImplementationOnce(async () => {
      started.resolve()
      await drained.promise
    })
    const first = new Uint8Array(64 * 1024)
    const tail = new Uint8Array([2, 3])
    controller["appendCapturePcm"](first)
    await started.promise
    controller["appendCapturePcm"](tail)

    const finalized = controller["finalizeCapture"]()
    expect(writer.writeAt).not.toHaveBeenCalled()
    drained.resolve()
    await finalized

    expect(writer.write).toHaveBeenNthCalledWith(3, tail)
    const [, header] = writer.writeAt.mock.calls[0]!
    expect(new DataView(header.buffer, header.byteOffset).getUint32(40, true)).toBe(first.length + tail.length)
    expect(writer.close).toHaveBeenCalledTimes(1)
  })

  test("still aborts an empty recording", async () => {
    const {controller, writer} = captureFixture()
    await controller["ensureCapture"]()
    await controller["finalizeCapture"]()

    expect(writer.abort).toHaveBeenCalledTimes(1)
    expect(writer.close).not.toHaveBeenCalled()
    expect(controller["recording"].status).toBe("none")
  })
})
