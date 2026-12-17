/**
 * Recorder's routed actions (`miniapp.json` `actions[].route`), for AI clients through the Mentra MCP and for Mentra
 * AI on the phone. Each takes the person's arguments and answers a result that fits an action result (the phone's
 * 256 KB cap, Core's 1 MB): audio is a link, never bytes, and a long transcript is cut.
 */

import {LibraryError, newestFirst, type Library, type RecordingRecord, type TranscriptSegment} from "./library"

/** get_recording's longest transcript: about 150 KB, under the phone's 256 KB action result. */
export const MAX_ACTION_TRANSCRIPT_CHARS = 150_000
const PREVIEW_CHARS = 200
const SNIPPET_CHARS = 120

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = (s % 60).toString().padStart(2, "0")
  return h ? `${h}:${m.toString().padStart(2, "0")}:${r}` : `${m}:${r}`
}

function limitOf(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback
  const n = typeof value === "string" ? Number(value) : value
  if (typeof n !== "number" || !Number.isFinite(n) || n < 1) throw new LibraryError("invalid_arguments", "limit must be a positive number.")
  return Math.min(Math.floor(n), max)
}

/** An ISO time or epoch milliseconds, as epoch ms. */
function timeOf(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined
  const ms = typeof value === "number" ? value : typeof value === "string" ? (/^\d+$/.test(value) ? Number(value) : Date.parse(value)) : NaN
  if (!Number.isFinite(ms)) throw new LibraryError("invalid_arguments", `${name} must be an ISO time.`)
  return ms
}

/** A page's place: the last recording it returned. */
function encodeCursor(record: RecordingRecord): string {
  return Buffer.from(JSON.stringify([record.createdAt, record.id])).toString("base64url")
}

function decodeCursor(cursor: unknown): [number, string] | undefined {
  if (cursor === undefined || cursor === null || cursor === "") return undefined
  try {
    const value = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"))
    if (Array.isArray(value) && typeof value[0] === "number" && typeof value[1] === "string") return [value[0], value[1]]
  } catch {
    /* falls through */
  }
  throw new LibraryError("invalid_arguments", "cursor is not a nextCursor this tool returned.")
}

function listed(record: RecordingRecord) {
  const transcript = record.transcript ?? ""
  return {
    recordingId: record.id,
    title: record.title ?? record.name,
    startedAt: new Date(record.createdAt).toISOString(),
    duration: clock(record.durationMs),
    durationMs: record.durationMs,
    hasTranscript: !!transcript,
    ...(transcript ? {transcriptPreview: transcript.length > PREVIEW_CHARS ? `${transcript.slice(0, PREVIEW_CHARS)}…` : transcript} : {}),
  }
}

export async function listRecordings(library: Library, userId: string, params: Record<string, unknown>) {
  const limit = limitOf(params.limit, 20, 50)
  const since = timeOf(params.since, "since")
  const until = timeOf(params.until, "until")
  const after = decodeCursor(params.cursor)
  const records = (await library.all(userId)).filter(
    (r) =>
      (since === undefined || r.createdAt >= since) &&
      (until === undefined || r.createdAt < until) &&
      (!after || newestFirst(r, {createdAt: after[0], id: after[1]} as RecordingRecord) > 0),
  )
  const page = records.slice(0, limit)
  return {
    recordings: page.map(listed),
    ...(records.length > limit ? {nextCursor: encodeCursor(page[page.length - 1]!)} : {}),
  }
}

/** The segments that fit get_recording's budget, each with its place as a clock ("1:05"). */
function timedSegments(segments: TranscriptSegment[]) {
  const out: Array<TranscriptSegment & {at: string}> = []
  let chars = 0
  for (const s of segments) {
    chars += s.text.length + 40
    if (chars > MAX_ACTION_TRANSCRIPT_CHARS) return {segments: out, cut: true}
    out.push({at: clock(s.startMs), startMs: s.startMs, endMs: s.endMs, text: s.text})
  }
  return {segments: out, cut: false}
}

function flag(value: unknown): boolean {
  return value === true || value === "true"
}

export async function getRecording(library: Library, userId: string, params: Record<string, unknown>) {
  const record = await library.get(userId, params.recording_id as string)
  const timed = flag(params.timestamps) && record.segments?.length ? timedSegments(record.segments) : null
  const audio = await library.audioLink(userId, record.id).catch((error) => {
    if (error instanceof LibraryError && error.code === "not_found") return null
    throw error
  })
  const transcript = record.transcript ?? ""
  const cut = transcript.length > MAX_ACTION_TRANSCRIPT_CHARS
  return {
    ...listed(record),
    transcriptPreview: undefined,
    fileName: record.name,
    sampleRate: record.sampleRate,
    bytes: record.bytes,
    ...(record.truncated ? {truncated: true} : {}),
    ...(timed
      ? {segments: timed.segments, ...(timed.cut ? {transcriptCut: true, segmentCount: record.segments!.length} : {})}
      : {
          transcript: cut ? transcript.slice(0, MAX_ACTION_TRANSCRIPT_CHARS) : transcript,
          ...(cut ? {transcriptCut: true, transcriptChars: transcript.length} : {}),
        }),
    audio: audio && {url: audio.url, mimeType: audio.mimeType, bytes: audio.bytes, expiresAt: new Date(audio.expiresAt).toISOString()},
  }
}

/** The first phrase that holds the words searched for: where in the audio they are said. */
function segmentWith(segments: TranscriptSegment[] | undefined, needle: string): TranscriptSegment | undefined {
  return segments?.find((s) => s.text.toLowerCase().includes(needle))
}

function snippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_CHARS)
  const end = Math.min(text.length, at + length + SNIPPET_CHARS)
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`
}

/** Recordings whose title or transcript holds every word of the query, newest first. */
export async function searchRecordings(library: Library, userId: string, params: Record<string, unknown>) {
  const query = typeof params.query === "string" ? params.query.trim() : ""
  if (!query) throw new LibraryError("invalid_arguments", "query is required.")
  const limit = limitOf(params.limit, 10, 50)
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const matches = []
  for (const record of await library.all(userId)) {
    const transcript = record.transcript ?? ""
    const haystack = `${record.title ?? record.name}\n${transcript}`.toLowerCase()
    if (!words.every((w) => haystack.includes(w))) continue
    const lower = transcript.toLowerCase()
    const phrase = lower.indexOf(query.toLowerCase())
    const at = phrase >= 0 ? phrase : lower.indexOf(words[0]!)
    const segment = at >= 0 ? segmentWith(record.segments, phrase >= 0 ? query.toLowerCase() : words[0]!) : undefined
    matches.push({
      ...listed(record),
      transcriptPreview: undefined,
      ...(at >= 0 ? {snippet: snippet(transcript, at, phrase >= 0 ? query.length : words[0]!.length)} : {}),
      ...(segment ? {at: clock(segment.startMs), atMs: segment.startMs} : {}),
    })
  }
  return {recordings: matches.slice(0, limit), total: matches.length}
}
