/**
 * The phone's sync against the real backend (backend/src) in this process: each phone is a fake session whose
 * `auth.fetch`, `blob.upload` and `blob.setFromUrl` reach the backend's routes, and its presigned links reach an
 * in-memory bucket.
 */

import {describe, expect, it} from "bun:test"
import {fakeSession} from "@mentra/miniapp/testing"
import type {MiniappSession} from "@mentra/miniapp/background"

import {createApp} from "../../backend/src/app"
import {Library} from "../../backend/src/library"
import {memoryStore} from "../../backend/src/store"
import {RecordingLibrary} from "./library"

const BACKEND = "https://recorder.test"
const quiet = {info() {}, warn() {}, error() {}}

function cloud() {
  const store = memoryStore()
  const audio = new Map<string, Uint8Array>()
  const app = createApp({
    library: new Library(store),
    logger: quiet,
    verify: async (authorization) => {
      if (!authorization) throw new Error("no token")
      return {mentraUserId: authorization.replace(/^Bearer /, ""), clientId: null}
    },
  })
  let online = true
  const requests: string[] = []
  /** A phone signed in as `user`, with `recordings` already on it. */
  const phone = (
    user: string,
    {backendUrl = BACKEND as string | null, settings = {} as Record<string, unknown>} = {},
  ) => {
    const fake = fakeSession({
      userId: user,
      configuration: {...(backendUrl ? {backendUrl} : {}), ...settings},
      fetch: async (url, init) => {
        if (!online) throw new TypeError("Network request failed")
        const method = init?.method ?? "GET"
        requests.push(`${method} ${url}`)
        const memory = /^memory:\/\/(PUT|GET)\/(.+)$/.exec(url)
        if (memory) {
          const [, verb, key] = memory
          if (verb === "PUT") {
            const bytes = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer())
            audio.set(key!, bytes)
            store.put(key!, bytes.length)
            return new Response(null, {status: 200})
          }
          const bytes = audio.get(key!)
          return bytes ? new Response(bytes) : new Response(null, {status: 404})
        }
        const headers = new Headers(init?.headers)
        headers.set("Authorization", `Bearer ${user}`)
        return app.request(url.replace(BACKEND, ""), {...init, headers})
      },
    })
    const changes: number[] = []
    const library = new RecordingLibrary(fake.session as unknown as MiniappSession, () => changes.push(Date.now()), 5)
    return {fake, session: fake.session as unknown as MiniappSession, library, changes}
  }
  return {
    store,
    requests,
    phone,
    setOnline(value: boolean) {
      online = value
    },
  }
}

async function record(session: MiniappSession, key: string, createdAt: number, transcript?: string) {
  await session.blob.set(key, new Uint8Array(100).fill(3), {
    mimeType: "audio/wav",
    name: `${key}.wav`,
    meta: {title: `Recording ${key}`, durationMs: 3000, sampleRate: 16000, ...(transcript ? {transcript} : {})},
  })
  // The fake keeps its own creation time; the library reads it from the blob.
  const meta = await session.blob.get(key)
  Object.assign(meta!, {createdAt})
}

describe("RecordingLibrary", () => {
  it("backs a saved recording up, and lists it as backed up", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    await record(p.session, "rec-a", 1000, "hello world")
    await p.library.saved()
    await p.library.requestSync()

    expect(c.store.keys()).toEqual(["users/u1/rec-a.json", "users/u1/rec-a.wav"])
    expect(p.library.items()).toEqual([expect.objectContaining({id: "rec-a", cloud: true, transcript: "hello world"})])
    expect(p.changes.length).toBeGreaterThan(0)
  })

  it("keeps an offline recording on the phone and backs it up once back online", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    c.setOnline(false)
    await record(p.session, "rec-a", 1000)
    await p.library.saved()
    await p.library.requestSync()
    expect(p.library.items()[0]).not.toHaveProperty("cloud")
    expect(c.store.keys()).toEqual([])

    c.setOnline(true)
    // The retry after the failure (5 ms here).
    await new Promise((resolve) => setTimeout(resolve, 30))
    await p.library.requestSync()
    expect(p.library.items()[0]).toMatchObject({id: "rec-a", cloud: true})
  })

  it("shows another phone's recordings, downloads one to play it, and follows its deletion", async () => {
    const c = cloud()
    const first = c.phone("u1")
    await first.library.load()
    await record(first.session, "rec-a", 1000, "from the first phone")
    await first.library.saved()
    await first.library.requestSync()

    const second = c.phone("u1")
    await second.library.load()
    await second.library.requestSync()
    expect(second.library.items()).toEqual([expect.objectContaining({id: "rec-a", cloud: true, transcript: "from the first phone"})])
    expect(await second.session.blob.get("rec-a")).toBeNull()

    const downloaded = await second.library.download("rec-a")
    expect(downloaded).toMatchObject({key: "rec-a", bytes: 100, meta: expect.objectContaining({transcript: "from the first phone"})})

    await first.library.remove("rec-a")
    await first.library.requestSync()
    expect(c.store.keys()).toEqual([])
    await second.library.requestSync()
    expect(second.library.items()).toEqual([])
    expect(await second.session.blob.get("rec-a")).toBeNull()
  })

  it("carries a recording's timed transcript to the account and to another phone", async () => {
    const c = cloud()
    const first = c.phone("u1")
    await first.library.load()
    const segments = [
      {startMs: 0, endMs: 1200, text: "hello"},
      {startMs: 1500, endMs: 2900, text: "world"},
    ]
    await first.session.blob.set("rec-a", new Uint8Array(100).fill(3), {
      mimeType: "audio/wav",
      name: "rec-a.wav",
      meta: {title: "Recording rec-a", durationMs: 3000, sampleRate: 16000, transcript: "hello world", segments: JSON.stringify(segments)},
    })
    await first.library.saved()
    await first.library.requestSync()
    expect(first.library.items()[0]).toMatchObject({segments})

    const second = c.phone("u1")
    await second.library.load()
    await second.library.requestSync()
    expect(second.library.items()[0]).toMatchObject({id: "rec-a", segments})
    const downloaded = await second.library.download("rec-a")
    expect(JSON.parse(String(downloaded!.meta!.segments))).toEqual(segments)
  })

  it("renames a recording here, in the account, and on another phone", async () => {
    const c = cloud()
    const first = c.phone("u1")
    await first.library.load()
    await record(first.session, "rec-a", 1000)
    await first.library.saved()
    await first.library.requestSync()
    const second = c.phone("u1")
    await second.library.load()
    await second.library.requestSync()

    expect(await first.library.rename("rec-a", "Standup")).toMatchObject({id: "rec-a", title: "Standup", cloud: true})
    expect(await first.library.rename("rec-zzz", "Nope")).toBeNull()
    await first.library.requestSync()
    expect(first.library.items()[0]).toMatchObject({title: "Standup", cloud: true})
    // The audio isn't uploaded again: only the record is saved.
    expect(c.requests.filter((r) => r.startsWith("PUT memory://")).length).toBe(1)

    await second.library.requestSync()
    expect(second.library.items()[0]).toMatchObject({title: "Standup"})
    // The second phone's download carries the new title.
    expect((await second.library.download("rec-a"))!.meta).toMatchObject({title: "Standup"})
  })

  it("keeps a rename made offline, and saves it once back online", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    await record(p.session, "rec-a", 1000)
    await p.library.saved()
    await p.library.requestSync()
    c.setOnline(false)
    await p.library.rename("rec-a", "Offline name")
    await p.library.requestSync()
    expect(p.library.items()[0]).toMatchObject({title: "Offline name"})

    c.setOnline(true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    await p.library.requestSync()
    const other = c.phone("u1")
    await other.library.load()
    await other.library.requestSync()
    expect(other.library.items()[0]).toMatchObject({title: "Offline name"})
    // The first phone's next pull doesn't put the old title back.
    await p.library.requestSync()
    expect(p.library.items()[0]).toMatchObject({title: "Offline name"})
  })

  it("sends a delete made offline when back online", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    await record(p.session, "rec-a", 1000)
    await p.library.saved()
    await p.library.requestSync()

    c.setOnline(false)
    await p.library.remove("rec-a")
    expect(c.store.keys()).toHaveLength(2)

    c.setOnline(true)
    await p.library.requestSync()
    expect(c.store.keys()).toEqual([])
    // It doesn't come back from the account's list.
    expect(p.library.items()).toEqual([])
  })

  it("keeps a recording whose audio the phone trimmed, from its index", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    await record(p.session, "rec-a", 1000, "kept words")
    await p.library.saved()
    await p.library.requestSync()

    // The phone trims the cached blob; the Recorder restarts.
    await p.session.blob.delete("rec-a")
    const restarted = new RecordingLibrary(p.session, () => {}, 5)
    await restarted.load()
    expect(restarted.items()).toEqual([expect.objectContaining({id: "rec-a", cloud: true, transcript: "kept words"})])
    // What playing and sharing it read: backed up, so they download it first.
    expect(restarted.item("rec-a")).toMatchObject({id: "rec-a", cloud: true})
  })

  it("backs up recordings made before it, at its first start", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await record(p.session, "rec-old", 500)
    await p.library.load()
    await p.library.requestSync()
    expect(c.store.keys()).toContain("users/u1/rec-old.json")
  })

  it("backs nothing up while a workspace admin has backup off, still sends deletes, and catches up once it is on", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    await record(p.session, "rec-a", 1000)
    await p.library.saved()
    await p.library.requestSync()
    expect(c.store.keys().sort()).toEqual(["users/u1/rec-a.json", "users/u1/rec-a.wav"])

    // Off: a new recording stays on the phone.
    p.fake.configure("backupRecordings", false)
    await record(p.session, "rec-b", 2000)
    await p.library.saved()
    await p.library.requestSync()
    expect(c.store.keys().sort()).toEqual(["users/u1/rec-a.json", "users/u1/rec-a.wav"])
    expect(p.library.item("rec-b")).not.toHaveProperty("cloud")

    // A backed-up recording deleted while off still leaves the account.
    await p.library.remove("rec-a")
    await p.library.requestSync()
    expect(c.store.keys()).toEqual([])

    // Turned back on, the next sync backs up what was made meanwhile.
    p.fake.configure("backupRecordings", true)
    await p.library.requestSync()
    expect(c.store.keys().sort()).toEqual(["users/u1/rec-b.json", "users/u1/rec-b.wav"])
    expect(p.library.item("rec-b")).toMatchObject({cloud: true})
    p.library.stop()
  })

  it("keeps everything on the phone without a backend", async () => {
    const c = cloud()
    const p = c.phone("u1", {backendUrl: null})
    await p.library.load()
    await record(p.session, "rec-a", 1000)
    await p.library.saved()
    await p.library.requestSync()
    expect(c.requests).toEqual([])
    expect(p.library.items()).toEqual([expect.objectContaining({id: "rec-a"})])
    await expect(p.library.action("list_recordings", {})).rejects.toThrow("no backend")
  })

  it("forwards a routed action to the backend for older Mentra Apps", async () => {
    const c = cloud()
    const p = c.phone("u1")
    await p.library.load()
    await record(p.session, "rec-a", 1000, "budget talk")
    await p.library.saved()
    await p.library.requestSync()
    const result = (await p.library.action("search_recordings", {query: "budget"})) as {recordings: unknown[]}
    expect(result.recordings).toEqual([expect.objectContaining({recordingId: "rec-a"})])
  })
})
