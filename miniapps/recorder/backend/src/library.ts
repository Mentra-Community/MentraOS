/**
 * A person's recordings in the bucket: `users/<id>/<recordingId>.wav` (the audio) and `.json` (its record). A
 * recording is in the account once its record is: `save` writes it only when the audio is there at the record's size.
 *
 * There is no database: a library is a listing of the person's prefix and its records. The records read are kept in
 * memory by ETag, so listing and searching read only what changed since.
 */

import type {ObjectStore} from "./store"

/** One recording, as the backend stores it. */
export interface RecordingRecord {
  id: string
  /** Display title, e.g. "Recording — Dec 17, 3:30 PM". */
  title?: string
  /** File name, e.g. "Mentra Recording 2026-12-17 153012.wav". */
  name: string
  /** Epoch ms the recording started. */
  createdAt: number
  durationMs: number
  /** The WAV's size in bytes, header included. */
  bytes: number
  sampleRate: number
  /** True when the phone's storage quota cut the recording short. */
  truncated?: boolean
  transcript?: string
  /** The transcript's phrases, each with where it starts and ends in the audio. */
  segments?: TranscriptSegment[]
  /** Epoch ms the backend saved the record. */
  savedAt: number
}

/** One phrase of a transcript, at milliseconds into the audio. */
export interface TranscriptSegment {
  startMs: number
  endMs: number
  text: string
}

/** A record without its transcript, for lists. */
export type RecordingSummary = Omit<RecordingRecord, "transcript" | "segments"> & {hasTranscript: boolean}

export class LibraryError extends Error {
  constructor(
    readonly code: "invalid_arguments" | "not_found" | "audio_missing",
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message)
  }
}

/** A recording's id: the phone's blob key, safe as an object name. */
export const RECORDING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** The longest audio a record may describe: well over any phone's quota. */
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024 * 1024
export const MAX_TRANSCRIPT_CHARS = 2_000_000
export const MAX_TITLE_CHARS = 300
export const MAX_SEGMENTS = 50_000
export const MAX_SEGMENT_CHARS = 10_000
export const AUDIO_CONTENT_TYPE = "audio/wav"
/** How long a presigned upload or download link works. */
export const LINK_SECONDS = 15 * 60

const READ_CONCURRENCY = 16

export function checkId(id: unknown): string {
  if (typeof id !== "string" || !RECORDING_ID.test(id)) throw new LibraryError("invalid_arguments", "Not a recording id.")
  return id
}

function prefixOf(userId: string): string {
  return `users/${encodeURIComponent(userId)}/`
}

export function audioKey(userId: string, id: string): string {
  return `${prefixOf(userId)}${id}.wav`
}

export function recordKey(userId: string, id: string): string {
  return `${prefixOf(userId)}${id}.json`
}

const finite = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max

/** The record the phone sent, checked, or a LibraryError saying what is wrong. */
export function parseRecord(id: string, input: unknown, now = Date.now()): RecordingRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LibraryError("invalid_arguments", "The record must be an object.")
  const r = input as Record<string, unknown>
  const bad = (field: string) => new LibraryError("invalid_arguments", `The record's ${field} is missing or out of range.`)
  if (typeof r.name !== "string" || !r.name.trim() || r.name.length > MAX_TITLE_CHARS) throw bad("name")
  if (r.title !== undefined && (typeof r.title !== "string" || r.title.length > MAX_TITLE_CHARS)) throw bad("title")
  if (!finite(r.createdAt, 0, now + 24 * 3600_000)) throw bad("createdAt")
  if (!finite(r.durationMs, 0, 1e10)) throw bad("durationMs")
  if (!finite(r.bytes, 1, MAX_AUDIO_BYTES)) throw bad("bytes")
  if (!finite(r.sampleRate, 0, 384_000)) throw bad("sampleRate")
  if (r.truncated !== undefined && typeof r.truncated !== "boolean") throw bad("truncated")
  if (r.transcript !== undefined && (typeof r.transcript !== "string" || r.transcript.length > MAX_TRANSCRIPT_CHARS)) throw bad("transcript")
  const segments = r.segments === undefined ? undefined : parseSegments(r.segments, bad)
  return {
    id,
    ...(typeof r.title === "string" && r.title.trim() ? {title: r.title.trim()} : {}),
    name: r.name.trim(),
    createdAt: Math.round(r.createdAt),
    durationMs: Math.round(r.durationMs),
    bytes: Math.round(r.bytes),
    sampleRate: Math.round(r.sampleRate),
    ...(r.truncated === true ? {truncated: true} : {}),
    ...(typeof r.transcript === "string" && r.transcript.trim() ? {transcript: r.transcript.trim()} : {}),
    ...(segments?.length ? {segments} : {}),
    savedAt: now,
  }
}

/** A record's segments, checked: blank phrases are dropped. */
function parseSegments(input: unknown, bad: (field: string) => LibraryError): TranscriptSegment[] {
  if (!Array.isArray(input) || input.length > MAX_SEGMENTS) throw bad("segments")
  const segments: TranscriptSegment[] = []
  let chars = 0
  for (const s of input) {
    const seg = s as Record<string, unknown> | null
    if (!seg || typeof seg !== "object") throw bad("segments")
    const {startMs, endMs, text} = seg
    if (!finite(startMs, 0, 1e10) || !finite(endMs, startMs, 1e10)) throw bad("segments")
    if (typeof text !== "string" || text.length > MAX_SEGMENT_CHARS) throw bad("segments")
    chars += text.length
    if (chars > MAX_TRANSCRIPT_CHARS) throw bad("segments")
    if (text.trim()) segments.push({startMs: Math.round(startMs), endMs: Math.round(endMs), text: text.trim()})
  }
  return segments
}

function isRecord(value: unknown): value is RecordingRecord {
  const r = value as RecordingRecord | null
  return !!r && typeof r === "object" && typeof r.id === "string" && typeof r.createdAt === "number" && typeof r.name === "string"
}

export function summaryOf(record: RecordingRecord): RecordingSummary {
  const {transcript, segments: _segments, ...rest} = record
  return {...rest, hasTranscript: !!transcript}
}

/** Newest first; the id breaks a tie, so paging is stable. */
export function newestFirst(a: RecordingRecord, b: RecordingRecord): number {
  return b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

export class Library {
  /** Records read, by object key, with the ETag they were read at. */
  private readonly cache = new Map<string, {etag: string; record: RecordingRecord}>()

  constructor(
    private readonly store: ObjectStore,
    private readonly maxCached = 50_000,
  ) {}

  /** Every recording of the person, newest first. */
  async all(userId: string): Promise<RecordingRecord[]> {
    const objects = (await this.store.list(prefixOf(userId))).filter((o) => o.key.endsWith(".json"))
    const records: RecordingRecord[] = []
    let next = 0
    const work = async () => {
      while (next < objects.length) {
        const object = objects[next++]!
        const cached = this.cache.get(object.key)
        if (cached && object.etag && cached.etag === object.etag) {
          records.push(cached.record)
          continue
        }
        const value = await this.store.readJson(object.key)
        if (!isRecord(value)) continue
        if (object.etag) this.remember(object.key, object.etag, value)
        records.push(value)
      }
    }
    await Promise.all(Array.from({length: Math.min(READ_CONCURRENCY, objects.length)}, work))
    return records.sort(newestFirst)
  }

  async get(userId: string, id: string): Promise<RecordingRecord> {
    const value = await this.store.readJson(recordKey(userId, checkId(id)))
    if (!isRecord(value)) throw new LibraryError("not_found", "No such recording.", 404)
    return value
  }

  /** Where the phone uploads a recording's audio, and the headers to send with it. */
  uploadLink(userId: string, id: string): {url: string; method: "PUT"; headers: Record<string, string>; expiresAt: number} {
    const url = this.store.presignPut(audioKey(userId, checkId(id)), AUDIO_CONTENT_TYPE, LINK_SECONDS)
    return {url, method: "PUT", headers: {"Content-Type": AUDIO_CONTENT_TYPE}, expiresAt: Date.now() + LINK_SECONDS * 1000}
  }

  /** Saves a recording's record, once its audio is in the bucket at the record's size. */
  async save(userId: string, id: string, input: unknown): Promise<RecordingRecord> {
    const record = parseRecord(checkId(id), input)
    const size = await this.store.size(audioKey(userId, id))
    if (size === null) throw new LibraryError("audio_missing", "The recording's audio isn't uploaded.", 409)
    if (size !== record.bytes) {
      throw new LibraryError("audio_missing", `The uploaded audio is ${size} bytes, not ${record.bytes}: upload it again.`, 409)
    }
    await this.store.writeJson(recordKey(userId, id), record)
    return record
  }

  /** A link that downloads a recording's audio. */
  async audioLink(userId: string, id: string): Promise<{url: string; mimeType: string; bytes: number; expiresAt: number}> {
    const record = await this.get(userId, id)
    const size = await this.store.size(audioKey(userId, record.id))
    if (size === null) throw new LibraryError("not_found", "The recording's audio is gone.", 404)
    return {
      url: this.store.presignGet(audioKey(userId, record.id), LINK_SECONDS),
      mimeType: AUDIO_CONTENT_TYPE,
      bytes: size,
      expiresAt: Date.now() + LINK_SECONDS * 1000,
    }
  }

  /** Deletes the record, then the audio: the recording leaves the account at once. */
  async delete(userId: string, id: string): Promise<void> {
    const key = recordKey(userId, checkId(id))
    await this.store.delete(key)
    this.cache.delete(key)
    await this.store.delete(audioKey(userId, id))
  }

  private remember(key: string, etag: string, record: RecordingRecord): void {
    if (this.cache.size >= this.maxCached) this.cache.delete(this.cache.keys().next().value!)
    this.cache.set(key, {etag, record})
  }
}
