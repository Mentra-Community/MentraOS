import {describe, expect, test} from "bun:test"

import {MAX_ACTION_TRANSCRIPT_CHARS} from "./actions"
import {createApp, type Caller} from "./app"
import {audioKey, Library, recordKey} from "./library"
import {memoryStore} from "./store"

const quiet = {info() {}, warn() {}, error() {}}

/** Tokens are "<userId>" for the phone, "<userId>@<clientId>" for an AI client or website. */
function setup() {
  const store = memoryStore()
  const library = new Library(store)
  const app = createApp({
    library,
    logger: quiet,
    verify: async (authorization): Promise<Caller> => {
      const token = authorization?.replace(/^Bearer /, "")
      if (!token) throw new Error("no token")
      const [mentraUserId, clientId] = token.split("@")
      return {mentraUserId: mentraUserId!, clientId: clientId ?? null}
    },
  })
  const call = async (method: string, path: string, token: string | null, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: {...(token ? {Authorization: `Bearer ${token}`} : {}), ...(body !== undefined ? {"Content-Type": "application/json"} : {})},
      ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
    })
    return {status: res.status, body: (await res.json()) as any}
  }
  return {store, library, call}
}

function record(id: string, createdAt: number, extra: Record<string, unknown> = {}) {
  return {name: `${id}.wav`, title: `Recording ${id}`, createdAt, durationMs: 61_000, bytes: 1000, sampleRate: 16000, ...extra}
}

/** Back a recording up as the phone does: upload link, the upload, then the record. */
async function backUp(t: ReturnType<typeof setup>, user: string, id: string, createdAt: number, extra: Record<string, unknown> = {}) {
  const link = await t.call("POST", `/api/recordings/${id}/upload`, user, {bytes: 1000})
  expect(link.status).toBe(200)
  t.store.put(audioKey(user, id), 1000)
  const saved = await t.call("PUT", `/api/recordings/${id}`, user, record(id, createdAt, extra))
  expect(saved.status).toBe(200)
  return saved.body.recording
}

describe("the phone's routes", () => {
  test("a token is required", async () => {
    const t = setup()
    expect((await t.call("GET", "/api/recordings", null)).status).toBe(401)
    expect((await t.call("POST", "/mcp/list_recordings", null, {})).body.error.code).toBe("unauthorized")
    expect((await t.call("GET", "/healthz", null)).status).toBe(200)
  })

  test("a recording is backed up once its audio is uploaded at its size", async () => {
    const t = setup()
    const link = await t.call("POST", "/api/recordings/rec-a/upload", "u1", {bytes: 1000})
    expect(link.body).toMatchObject({url: "memory://PUT/users/u1/rec-a.wav", method: "PUT", headers: {"Content-Type": "audio/wav"}})

    // Not uploaded yet: no record.
    const early = await t.call("PUT", "/api/recordings/rec-a", "u1", record("rec-a", 1))
    expect(early.status).toBe(409)
    expect(t.store.keys()).toEqual([])

    // Uploaded at another size: still no record.
    t.store.put(audioKey("u1", "rec-a"), 999)
    expect((await t.call("PUT", "/api/recordings/rec-a", "u1", record("rec-a", 1))).status).toBe(409)

    t.store.put(audioKey("u1", "rec-a"), 1000)
    const saved = await t.call("PUT", "/api/recordings/rec-a", "u1", record("rec-a", 1, {transcript: "  hello there  "}))
    expect(saved.status).toBe(200)
    expect(saved.body.recording).toMatchObject({id: "rec-a", transcript: "hello there", bytes: 1000})
    expect(t.store.keys()).toEqual(["users/u1/rec-a.json", "users/u1/rec-a.wav"])
  })

  test("lists are newest first, without transcripts, and per person", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-old", 1000, {transcript: "old words"})
    await backUp(t, "u1", "rec-new", 2000)
    await backUp(t, "u2", "rec-other", 3000)
    const list = await t.call("GET", "/api/recordings", "u1")
    expect(list.body.recordings.map((r: any) => r.id)).toEqual(["rec-new", "rec-old"])
    expect(list.body.recordings[1]).toMatchObject({hasTranscript: true})
    expect(list.body.recordings[1].transcript).toBeUndefined()
    expect((await t.call("GET", "/api/recordings/rec-old", "u1")).body.recording.transcript).toBe("old words")
    expect((await t.call("GET", "/api/recordings/rec-other", "u1")).status).toBe(404)
  })

  test("a changed record is read again, an unchanged one from memory", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-a", 1, {transcript: "first"})
    let reads = 0
    const readJson = t.store.readJson.bind(t.store)
    t.store.readJson = async (key) => (reads++, readJson(key))
    await t.library.all("u1")
    await t.library.all("u1")
    expect(reads).toBe(1)
    await t.call("PUT", "/api/recordings/rec-a", "u1", record("rec-a", 1, {transcript: "second"}))
    expect((await t.library.all("u1"))[0]!.transcript).toBe("second")
    expect(reads).toBe(2)
  })

  test("deleting removes the record and the audio, and is safe to repeat", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-a", 1)
    expect((await t.call("DELETE", "/api/recordings/rec-a", "u1")).body).toEqual({deleted: true})
    expect(t.store.keys()).toEqual([])
    expect((await t.call("DELETE", "/api/recordings/rec-a", "u1")).status).toBe(200)
  })

  test("only the phone's own token changes recordings", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-a", 1)
    expect((await t.call("PUT", "/api/recordings/rec-a", "u1@mcp:claude", record("rec-a", 1))).status).toBe(403)
    expect((await t.call("DELETE", "/api/recordings/rec-a", "u1@mcp:claude")).status).toBe(403)
    expect((await t.call("POST", "/api/recordings/rec-b/upload", "u1@mcp:claude", {})).status).toBe(403)
    expect((await t.call("GET", "/api/recordings", "u1@mcp:claude")).status).toBe(200)
  })

  test("ids and records are checked", async () => {
    const t = setup()
    expect((await t.call("POST", "/api/recordings/..%2Fx/upload", "u1", {})).status).toBe(400)
    t.store.put(audioKey("u1", "rec-a"), 1000)
    expect((await t.call("PUT", "/api/recordings/rec-a", "u1", {...record("rec-a", 1), bytes: -1})).status).toBe(400)
    expect((await t.call("PUT", "/api/recordings/rec-a", "u1", "nope")).status).toBe(400)
  })

  test("a person's id can't reach another prefix", () => {
    expect(recordKey("a/b", "rec-1")).toBe("users/a%2Fb/rec-1.json")
  })

  test("the audio comes back as a link", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-a", 1)
    const audio = await t.call("GET", "/api/recordings/rec-a/audio", "u1")
    expect(audio.body).toMatchObject({url: "memory://GET/users/u1/rec-a.wav", mimeType: "audio/wav", bytes: 1000})
  })
})

describe("routed actions", () => {
  test("list_recordings pages newest first, within since and until", async () => {
    const t = setup()
    for (let i = 1; i <= 5; i++) await backUp(t, "u1", `rec-${i}`, Date.UTC(2026, 11, i), {transcript: `day ${i}`})
    const first = await t.call("POST", "/mcp/list_recordings", "u1@mcp:claude", {limit: 2})
    expect(first.body.result.recordings.map((r: any) => r.recordingId)).toEqual(["rec-5", "rec-4"])
    expect(first.body.result.recordings[0]).toMatchObject({startedAt: "2026-12-05T00:00:00.000Z", duration: "1:01", transcriptPreview: "day 5"})
    const second = await t.call("POST", "/mcp/list_recordings", "u1", {limit: 2, cursor: first.body.result.nextCursor})
    expect(second.body.result.recordings.map((r: any) => r.recordingId)).toEqual(["rec-3", "rec-2"])
    const last = await t.call("POST", "/mcp/list_recordings", "u1", {limit: 2, cursor: second.body.result.nextCursor})
    expect(last.body.result).toEqual({recordings: [expect.objectContaining({recordingId: "rec-1"})]})

    const window = await t.call("POST", "/mcp/list_recordings", "u1", {since: "2026-12-02T00:00:00Z", until: "2026-12-04T00:00:00Z"})
    expect(window.body.result.recordings.map((r: any) => r.recordingId)).toEqual(["rec-3", "rec-2"])

    const bad = await t.call("POST", "/mcp/list_recordings", "u1", {cursor: "junk"})
    expect(bad.body.error.code).toBe("invalid_arguments")
  })

  test("get_recording has the transcript and the audio's link", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-a", 1, {transcript: "x".repeat(MAX_ACTION_TRANSCRIPT_CHARS + 10)})
    const got = await t.call("POST", "/mcp/get_recording", "u1@mcp:claude", {recording_id: "rec-a"})
    expect(got.body.result).toMatchObject({
      recordingId: "rec-a",
      transcriptCut: true,
      transcriptChars: MAX_ACTION_TRANSCRIPT_CHARS + 10,
      audio: {url: "memory://GET/users/u1/rec-a.wav", mimeType: "audio/wav", bytes: 1000},
    })
    expect(got.body.result.transcript.length).toBe(MAX_ACTION_TRANSCRIPT_CHARS)
    expect((await t.call("POST", "/mcp/get_recording", "u1", {recording_id: "rec-zzz"})).body.error.code).toBe("not_found")
    expect((await t.call("POST", "/mcp/get_recording", "u1", {})).body.error.code).toBe("invalid_arguments")
  })

  test("get_recording with timestamps has each phrase and when it was said", async () => {
    const t = setup()
    const segments = [
      {startMs: 0, endMs: 1200, text: "Good morning."},
      {startMs: 65_000, endMs: 67_500, text: "Budget is due Friday."},
    ]
    await backUp(t, "u1", "rec-a", 1, {transcript: "Good morning. Budget is due Friday.", segments})
    await backUp(t, "u1", "rec-b", 2, {transcript: "No times kept."})
    const plain = await t.call("POST", "/mcp/get_recording", "u1@mcp:claude", {recording_id: "rec-a"})
    expect(plain.body.result.transcript).toBe("Good morning. Budget is due Friday.")
    expect(plain.body.result).not.toHaveProperty("segments")
    const timed = await t.call("POST", "/mcp/get_recording", "u1@mcp:claude", {recording_id: "rec-a", timestamps: true})
    expect(timed.body.result.segments).toEqual([
      {at: "0:00", startMs: 0, endMs: 1200, text: "Good morning."},
      {at: "1:05", startMs: 65_000, endMs: 67_500, text: "Budget is due Friday."},
    ])
    expect(timed.body.result).not.toHaveProperty("transcript")
    // A recording without times answers its text.
    const old = await t.call("POST", "/mcp/get_recording", "u1", {recording_id: "rec-b", timestamps: true})
    expect(old.body.result.transcript).toBe("No times kept.")
    // Lists don't carry segments.
    const list = await t.call("GET", "/api/recordings", "u1")
    expect(list.body.recordings[1]).not.toHaveProperty("segments")
    expect(list.body.recordings[1].hasTranscript).toBe(true)
  })

  test("segments are checked", async () => {
    const t = setup()
    await t.call("POST", "/api/recordings/rec-a/upload", "u1", {bytes: 1000})
    t.store.put(audioKey("u1", "rec-a"), 1000)
    for (const segments of [
      "x",
      [{startMs: 5, endMs: 1, text: "backwards"}],
      [{startMs: -1, endMs: 1, text: "before"}],
      [{startMs: 0, endMs: 1, text: 3}],
      [null],
    ]) {
      expect((await t.call("PUT", "/api/recordings/rec-a", "u1", record("rec-a", 1, {segments}))).status).toBe(400)
    }
    const saved = await t.call("PUT", "/api/recordings/rec-a", "u1", record("rec-a", 1, {segments: [{startMs: 0, endMs: 1, text: "  "}, {startMs: 1, endMs: 2, text: " hi "}]}))
    expect(saved.status).toBe(200)
    const got = await t.call("POST", "/mcp/get_recording", "u1", {recording_id: "rec-a", timestamps: true})
    expect(got.body.result.segments).toEqual([{at: "0:00", startMs: 1, endMs: 2, text: "hi"}])
  })

  test("search_recordings says when in the recording a match is said", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-1", 1, {
      transcript: "Hello there. The budget moved.",
      segments: [
        {startMs: 0, endMs: 900, text: "Hello there."},
        {startMs: 3_000, endMs: 4_000, text: "The budget moved."},
      ],
    })
    const found = await t.call("POST", "/mcp/search_recordings", "u1", {query: "budget"})
    expect(found.body.result.recordings[0]).toMatchObject({recordingId: "rec-1", at: "0:03", atMs: 3_000})
  })

  test("search_recordings finds every word in titles and transcripts, with a snippet", async () => {
    const t = setup()
    await backUp(t, "u1", "rec-1", 1, {transcript: "We talked about the quarterly budget and hiring."})
    await backUp(t, "u1", "rec-2", 2, {transcript: "Budget review moved to Friday."})
    await backUp(t, "u1", "rec-3", 3, {transcript: "Nothing relevant."})
    const found = await t.call("POST", "/mcp/search_recordings", "u1", {query: "budget"})
    expect(found.body.result.recordings.map((r: any) => r.recordingId)).toEqual(["rec-2", "rec-1"])
    expect(found.body.result.total).toBe(2)
    expect(found.body.result.recordings[1].snippet).toContain("quarterly budget")
    const both = await t.call("POST", "/mcp/search_recordings", "u1", {query: "hiring budget"})
    expect(both.body.result.recordings.map((r: any) => r.recordingId)).toEqual(["rec-1"])
    expect((await t.call("POST", "/mcp/search_recordings", "u1", {query: " "})).body.error.code).toBe("invalid_arguments")
  })
})
