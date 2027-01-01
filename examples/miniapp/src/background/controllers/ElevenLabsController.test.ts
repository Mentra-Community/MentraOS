// Regression tests for the ElevenLabs controller stop path: mic PCM buffered
// below the flush threshold must still land in the committed WAV recording.

import {expect, test} from "bun:test"

import {bytesToBase64} from "@mentra/miniapp/background"
import type {MiniappSession} from "@mentra/miniapp/background"

import {ELEVENLABS_RECORDING_BLOB_KEY, WAV_HEADER_BYTES} from "../elevenLabsHelpers"
import type {ElevenLabsSnapshot} from "../../shared/types"
import {ElevenLabsController} from "./ElevenLabsController"

type UiHandler = (payload: unknown, ctx?: {signal: AbortSignal}) => Promise<unknown> | unknown

/** The controller flushes buffered PCM only once ~1.5s of 16kHz mono accumulates. */
const CAPTURE_FLUSH_BYTES = 48 * 1024

function createFixture() {
  const handlers = new Map<string, UiHandler>()
  const snapshots: ElevenLabsSnapshot[] = []
  const blobOps: string[] = []
  let micHandler: ((chunk: {data: string; sampleRate?: number; format?: string}) => void) | null = null
  let writer: {
    ops: string[]
    cursor: number
    extent: number
    closedMeta: Record<string, unknown> | null
    aborted: boolean
  } | null = null

  const session = {
    ui: {
      send: (channel: string, payload: unknown) => {
        if (channel === "elevenlabs:update") snapshots.push(payload as ElevenLabsSnapshot)
      },
      onOpen: (_cb: () => void) => () => {},
      handle: (channel: string, handler: UiHandler) => {
        handlers.set(channel, handler)
        return () => handlers.delete(channel)
      },
    },
    blob: {
      get: async () => null,
      delete: async () => {
        blobOps.push("delete")
      },
      createWriteStream: async () => {
        blobOps.push("create")
        const w = {
          ops: [] as string[],
          cursor: 0,
          extent: 0,
          closedMeta: null as Record<string, unknown> | null,
          aborted: false,
          async write(chunk: Uint8Array) {
            w.cursor += chunk.byteLength
            w.extent = Math.max(w.extent, w.cursor)
            w.ops.push(`write:${chunk.byteLength}`)
          },
          async writeAt(offset: number, chunk: Uint8Array) {
            w.extent = Math.max(w.extent, offset + chunk.byteLength)
            w.ops.push(`writeAt:${offset}:${chunk.byteLength}`)
          },
          async close(meta?: Record<string, unknown>) {
            w.closedMeta = meta ?? null
            w.ops.push("commit")
            return {
              key: ELEVENLABS_RECORDING_BLOB_KEY,
              uri: "file:///fixture/elevenlabs-conversation.wav",
              mimeType: "audio/wav",
              bytes: w.extent,
              createdAt: 0,
              updatedAt: 0,
            }
          },
          async abort() {
            w.aborted = true
            w.ops.push("abort")
          },
        }
        writer = w
        return writer
      },
    },
    mic: {
      onAudioChunk: (cb: (chunk: {data: string; sampleRate?: number; format?: string}) => void) => {
        micHandler = cb
        return () => {
          micHandler = null
        }
      },
      stop: () => {},
    },
    speaker: {
      createStream: async () => {
        throw new Error("createStream not expected in this test")
      },
      play: async () => {},
      stop: () => {},
    },
  }

  return {
    session: session as unknown as MiniappSession,
    handlers,
    snapshots,
    blobOps,
    getWriter: () => writer!,
    getMicHandler: () => micHandler,
  }
}

class FakeWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSED = 3
  static created: FakeWebSocket[] = []
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onclose: ((event: {code: number; reason: string; wasClean: boolean}) => void) | null = null
  onmessage: ((event: {data: string}) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  sent: string[] = []

  constructor(readonly url: string) {
    FakeWebSocket.created.push(this)
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN
      this.onopen?.()
    })
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
    queueMicrotask(() => this.onclose?.({code: 1000, reason: "", wasClean: true}))
  }
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${description}`)
}

test("short recording below flush threshold is committed on Stop", async () => {
  const fixture = createFixture()
  const controller = new ElevenLabsController(fixture.session)
  controller.start()

  const originalFetch = globalThis.fetch
  const OriginalWebSocket = globalThis.WebSocket
  globalThis.fetch = async () =>
    new Response(JSON.stringify({signed_url: "ws://fixture/convai"}), {
      status: 200,
      headers: {"content-type": "application/json"},
    })
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket

  try {
    const startHandler = fixture.handlers.get("elevenlabs:start")
    expect(startHandler).toBeDefined()
    expect(await startHandler!({}, undefined)).toEqual({ok: true})

    await waitFor(() => fixture.getMicHandler() !== null, "mic subscription")
    await waitFor(
      () => fixture.getWriter().ops.includes("write:44"),
      "placeholder WAV header write",
    )

    // One 3200-byte frame (~100ms) — far below the flush threshold, so it stays
    // in the in-memory capture buffer until finalize.
    expect(3200).toBeLessThan(CAPTURE_FLUSH_BYTES)
    const pcm = new Uint8Array(3200)
    fixture.getMicHandler()!({data: bytesToBase64(pcm), sampleRate: 16000, format: "pcm16"})
    const socket = FakeWebSocket.created[FakeWebSocket.created.length - 1]!
    await waitFor(
      () => socket.sent.some((message) => message.includes("user_audio_chunk")),
      "PCM forwarded to local WebSocket",
    )

    const stopHandler = fixture.handlers.get("elevenlabs:stop")
    expect(stopHandler).toBeDefined()
    expect(await stopHandler!({}, undefined)).toEqual({ok: true})

    const snapshot = fixture.snapshots[fixture.snapshots.length - 1]
    expect(snapshot?.recording.status).toBe("ready")
    expect(snapshot?.recording.bytes).toBe(WAV_HEADER_BYTES + 3200)
    expect(snapshot?.recording.durationMs).toBe(100)
    expect(snapshot?.recording.sampleRate).toBe(16000)

    const writer = fixture.getWriter()
    expect(writer.aborted).toBe(false)
    expect(writer.ops).not.toContain("abort")
    expect(writer.ops).toContain("commit")
    const closedMeta = writer.closedMeta as {sampleRate?: number; durationMs?: number} | null
    expect(closedMeta?.sampleRate).toBe(16000)
    expect(closedMeta?.durationMs).toBe(100)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.WebSocket = OriginalWebSocket
  }
})
