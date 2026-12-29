/**
 * RecordingLibrary — the Recorder's recordings: the ones on this phone and the ones in the person's Mentra account,
 * kept in sync with the Recorder backend (backend/).
 *
 * - The index (`session.storage`, `rec:<id>`) holds every recording's item, transcript included, and whether the
 *   account has it. It outlives the audio: once backed up, a recording's blob becomes cache (`blob.setCached`), which
 *   the phone may trim when it needs the room, and its blob `meta` goes with it.
 * - A sync, one at a time, sends the deletes made offline, backs up each recording only the phone holds (an upload
 *   link, `blob.upload`, then its record), and reads the account's list: recordings this phone doesn't know are added,
 *   backed-up ones the account no longer has are dropped (deleted on another phone).
 * - Playing or sharing a recording the phone doesn't hold downloads it again, as cache.
 *
 * The backend is the manifest's `backendUrl` setting, the one Core and the Mentra App use for the routed actions.
 * Without one (a build made without a backend), or signed out, everything stays on the phone as before.
 *
 * Backup is the `backupRecordings` setting, on unless a workspace admin turns it off. Off, a sync only sends the
 * deletes: nothing new goes to the account and nothing comes from it, and what the account already holds stays there
 * (still played, shared and deleted from this phone).
 */

import type {BlobMeta, MiniappSession} from "@mentra/miniapp/background"

import type {RecordingItem, TranscriptSegment} from "../shared/types"

const ENTRY_PREFIX = "rec:"
/** The manifest's setting that turns backup off (a workspace admin's, in Mentra Portal). */
export const BACKUP_SETTING = "backupRecordings"
const PENDING_DELETES = "pending-deletes"
/** A failed sync tries again after a minute, then less and less often, up to every half hour. */
const RETRY_MS = 60_000
const MAX_RETRY_MS = 30 * 60_000
/** Opening the screen syncs at most this often. */
const OPEN_SYNC_MS = 30_000

interface Entry {
  item: RecordingItem
  /** True once the account has it (its record saved after its audio). */
  cloud: boolean
  /** The item changed here (renamed) since the account's record was saved: the next sync saves it again. */
  recordStale?: boolean
}

/** An entry's item, marked `cloud` once it is backed up. */
function itemOfEntry(e: Entry): RecordingItem {
  return e.cloud ? {...e.item, cloud: true} : e.item
}

interface RecordSummary {
  id: string
  title?: string
  name: string
  createdAt: number
  durationMs: number
  bytes: number
  sampleRate: number
  truncated?: boolean
  transcript?: string
  segments?: TranscriptSegment[]
}

class BackendError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** A blob's metadata as the library item the screen shows. */
export function itemOfBlob(m: BlobMeta): RecordingItem {
  return {
    id: m.key,
    name: m.name ?? m.key,
    title: typeof m.meta?.title === "string" ? m.meta.title : undefined,
    createdAt: m.createdAt,
    bytes: m.bytes,
    durationMs: Number(m.meta?.durationMs ?? 0),
    sampleRate: Number(m.meta?.sampleRate ?? 0),
    truncated: m.meta?.truncated === true,
    transcript: typeof m.meta?.transcript === "string" ? m.meta.transcript : undefined,
    segments: segmentsOf(m.meta?.segments),
  }
}

/** A blob's `segments` meta (JSON): the well-formed phrases, or undefined. */
function segmentsOf(value: unknown): TranscriptSegment[] | undefined {
  let parsed: unknown = value
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(parsed)) return undefined
  const segments = parsed.filter(
    (s): s is TranscriptSegment =>
      !!s && typeof s.text === "string" && Number.isFinite(s.startMs) && Number.isFinite(s.endMs),
  )
  return segments.length ? segments : undefined
}

function itemOfRecord(r: RecordSummary): RecordingItem {
  return {
    id: r.id,
    name: r.name,
    title: r.title,
    createdAt: r.createdAt,
    bytes: r.bytes,
    durationMs: r.durationMs,
    sampleRate: r.sampleRate,
    truncated: r.truncated === true,
    transcript: r.transcript,
    segments: segmentsOf(r.segments),
  }
}

/** The blob meta a downloaded recording is stored with, as the phone records it. */
function blobMetaOf(item: RecordingItem): Record<string, string | number | boolean> {
  return {
    durationMs: item.durationMs,
    sampleRate: item.sampleRate,
    channels: 1,
    bitsPerSample: 16,
    ...(item.title ? {title: item.title} : {}),
    ...(item.truncated ? {truncated: true} : {}),
    ...(item.transcript ? {transcript: item.transcript} : {}),
    ...(item.segments?.length ? {segments: JSON.stringify(item.segments)} : {}),
  }
}

/** The record the account keeps of an item. */
function recordOf(item: RecordingItem, bytes: number) {
  return {
    name: item.name,
    title: item.title,
    createdAt: item.createdAt,
    durationMs: item.durationMs,
    bytes,
    sampleRate: item.sampleRate,
    truncated: item.truncated === true,
    transcript: item.transcript,
    segments: item.segments,
  }
}

export class RecordingLibrary {
  private readonly entries = new Map<string, Entry>()
  private pendingDeletes = new Set<string>()
  private loaded = false
  private backendUrl: string | null | undefined
  private syncing: Promise<void> | null = null
  private again = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  private lastOpenSync = 0
  private stopped = false
  private unwatchSettings: (() => void) | null = null

  constructor(
    private readonly session: MiniappSession,
    /** Called whenever the list changes (an upload, a recording from the account, a remote delete). */
    private readonly onChange: () => void,
    private readonly retryMs = RETRY_MS,
  ) {}

  // ── The list ─────────────────────────────────────────────────────────────

  /** Reads the index and reconciles it with the blobs on the phone. */
  async load(): Promise<void> {
    let stored: Record<string, string> = {}
    try {
      stored = await this.session.storage.getAll()
    } catch (err) {
      console.log("Recorder: library index unreadable", err)
    }
    this.entries.clear()
    for (const [key, value] of Object.entries(stored)) {
      if (!key.startsWith(ENTRY_PREFIX)) continue
      try {
        const entry = JSON.parse(value) as Entry
        if (entry?.item?.id) this.entries.set(entry.item.id, entry)
      } catch {
        /* a broken entry: dropped */
      }
    }
    try {
      this.pendingDeletes = new Set(JSON.parse(stored[PENDING_DELETES] ?? "[]") as string[])
    } catch {
      this.pendingDeletes = new Set()
    }
    await this.reconcile()
    this.loaded = true
    this.watchSettings()
  }

  /**
   * Adds the blobs the index doesn't know (new recordings, and ones from before the index) and drops the entries of
   * recordings that are neither on the phone nor in the account.
   */
  async reconcile(): Promise<void> {
    let blobs: BlobMeta[]
    try {
      blobs = await this.session.blob.list()
    } catch (err) {
      console.log("Recorder: list failed", err)
      return
    }
    const onPhone = new Set<string>()
    const writes: Record<string, string> = {}
    for (const blob of blobs) {
      onPhone.add(blob.key)
      const known = this.entries.get(blob.key)
      if (known && known.item.bytes === blob.bytes) continue
      // New, or rewritten since: the blob is the truth, and the account's copy (if any) is redone.
      const entry: Entry = {item: itemOfBlob(blob), cloud: false}
      this.entries.set(blob.key, entry)
      writes[ENTRY_PREFIX + blob.key] = JSON.stringify(entry)
    }
    const gone = [...this.entries.values()].filter((e) => !e.cloud && !onPhone.has(e.item.id)).map((e) => e.item.id)
    for (const id of gone) this.entries.delete(id)
    await this.persist(writes, gone)
  }

  /** Every recording, newest first, with whether the account has it. */
  items(): RecordingItem[] {
    return [...this.entries.values()]
      .map(itemOfEntry)
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
  }

  item(id: string): RecordingItem | undefined {
    const entry = this.entries.get(id)
    return entry && itemOfEntry(entry)
  }

  // ── Changes on the phone ─────────────────────────────────────────────────

  /** A recording was saved: back it up. */
  async saved(): Promise<void> {
    await this.reconcile()
    this.requestSync()
  }

  /** Deletes a recording from the phone and from the account. */
  /** Gives a recording a new title, here and, at the next sync, in the account. Null when there is no such recording. */
  async rename(id: string, title: string): Promise<RecordingItem | null> {
    const entry = this.entries.get(id)
    if (!entry) return null
    entry.item = {...entry.item, title}
    entry.recordStale = true
    await this.persist({[ENTRY_PREFIX + id]: JSON.stringify(entry)}, [])
    this.onChange()
    void this.requestSync()
    return itemOfEntry(entry)
  }

  async remove(id: string): Promise<void> {
    try {
      await this.session.blob.delete(id)
    } catch (err) {
      console.log("Recorder: delete failed", err)
    }
    this.entries.delete(id)
    if (await this.backend()) this.pendingDeletes.add(id)
    await this.persist({[PENDING_DELETES]: JSON.stringify([...this.pendingDeletes])}, [id])
    this.requestSync()
  }

  /** Deletes every recording, on the phone and in the account. */
  async clear(): Promise<void> {
    try {
      await this.session.blob.clear()
    } catch (err) {
      console.log("Recorder: clear failed", err)
    }
    const ids = [...this.entries.keys()]
    if (await this.backend()) for (const id of ids) this.pendingDeletes.add(id)
    this.entries.clear()
    await this.persist({[PENDING_DELETES]: JSON.stringify([...this.pendingDeletes])}, ids)
    this.requestSync()
  }

  /** Downloads a backed-up recording the phone no longer holds, as cache; null when the account doesn't have it either. */
  async download(id: string): Promise<BlobMeta | null> {
    const entry = this.entries.get(id)
    if (!entry?.cloud) return null
    try {
      const link = await this.request<{url: string}>("GET", `/api/recordings/${encodeURIComponent(id)}/audio`)
      if (!link) return null
      return await this.session.blob.setFromUrl(id, link.url, {
        cache: true,
        mimeType: "audio/wav",
        name: entry.item.name,
        meta: blobMetaOf(entry.item),
      })
    } catch (err) {
      console.log("Recorder: download failed", err)
      return null
    }
  }

  // ── Sync ─────────────────────────────────────────────────────────────────

  /** The screen opened: sync, at most every half minute. */
  opened(): void {
    if (Date.now() - this.lastOpenSync < OPEN_SYNC_MS) return
    this.lastOpenSync = Date.now()
    this.requestSync()
  }

  /** Runs a sync now, or once more after the one running. */
  requestSync(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.syncing) {
      this.again = true
      return this.syncing
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.syncing = (async () => {
      do {
        this.again = false
        await this.syncOnce()
      } while (this.again && !this.stopped)
    })().finally(() => {
      this.syncing = null
    })
    return this.syncing
  }

  stop(): void {
    this.stopped = true
    this.unwatchSettings?.()
    this.unwatchSettings = null
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private async syncOnce(): Promise<void> {
    if (!this.loaded || !(await this.backend())) return
    try {
      await this.sendDeletes()
      if (await this.backupOn()) {
        await this.backUp()
        await this.pull()
      }
      this.failures = 0
    } catch (err) {
      this.failures++
      const delay = Math.min(this.retryMs * 2 ** (this.failures - 1), MAX_RETRY_MS)
      console.log(`Recorder: sync failed, again in ${Math.round(delay / 1000)}s`, (err as Error)?.message ?? err)
      if (!this.stopped) {
        if (this.retryTimer) clearTimeout(this.retryTimer)
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          void this.requestSync()
        }, delay)
      }
    }
  }

  private async sendDeletes(): Promise<void> {
    for (const id of [...this.pendingDeletes]) {
      try {
        await this.request("DELETE", `/api/recordings/${encodeURIComponent(id)}`)
      } catch (err) {
        // A recording the account can't hold (its id refused) was never in it.
        if (!(err instanceof BackendError && err.status === 400)) throw err
      }
      this.pendingDeletes.delete(id)
      await this.persist({[PENDING_DELETES]: JSON.stringify([...this.pendingDeletes])}, [])
    }
  }

  private async backUp(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      if (this.stopped) return
      if (entry.cloud && !entry.recordStale) continue
      try {
        if (entry.cloud) await this.saveRecord(entry)
        else await this.backUpOne(entry)
      } catch (err) {
        // One recording the backend refuses (400) waits on its own; anything else stops this sync to retry it.
        if (!(err instanceof BackendError && err.status === 400)) throw err
        console.log(`Recorder: the backend refused ${entry.item.id}`, err.message)
      }
    }
  }

  private async backUpOne(entry: Entry): Promise<void> {
    const id = entry.item.id
    const blob = await this.session.blob.get(id)
    if (!blob) return
    const path = `/api/recordings/${encodeURIComponent(id)}`
    const link = await this.request<{url: string; method?: "PUT" | "POST"; headers?: Record<string, string>}>(
      "POST",
      `${path}/upload`,
      {bytes: blob.bytes},
    )
    if (!link) return
    await this.session.blob.upload(id, link.url, {method: link.method ?? "PUT", headers: link.headers})
    // The index's item, which a rename may have changed since the blob was saved.
    const sent = entry.item
    await this.request("PUT", path, recordOf(sent, blob.bytes))
    if (this.entries.get(id) !== entry) {
      // Deleted or re-recorded while it uploaded: the delete waiting for it goes next.
      this.again = true
      return
    }
    entry.cloud = true
    if (entry.item === sent) entry.recordStale = false
    else this.again = true
    await this.persist({[ENTRY_PREFIX + id]: JSON.stringify(entry)}, [])
    // Backed up: the phone may trim it when it needs the room, and download it again when it's played.
    await this.session.blob.setCached(id, true).catch((err) => console.log("Recorder: setCached failed", err))
    this.onChange()
  }

  /** Saves a backed-up recording's record again (it was renamed here): its audio is already in the account. */
  private async saveRecord(entry: Entry): Promise<void> {
    const id = entry.item.id
    const sent = entry.item
    await this.request("PUT", `/api/recordings/${encodeURIComponent(id)}`, recordOf(sent, sent.bytes))
    if (this.entries.get(id) !== entry) return
    if (entry.item === sent) entry.recordStale = false
    else this.again = true
    await this.persist({[ENTRY_PREFIX + id]: JSON.stringify(entry)}, [])
  }

  private async pull(): Promise<void> {
    const list = await this.request<{recordings: RecordSummary[]}>("GET", "/api/recordings")
    if (!list || !Array.isArray(list.recordings)) return
    const inAccount = new Set(list.recordings.map((r) => r.id))
    const writes: Record<string, string> = {}
    const removed: string[] = []
    for (const summary of list.recordings) {
      if (this.pendingDeletes.has(summary.id)) continue
      const known = this.entries.get(summary.id)
      if (known) {
        // On the phone and in the account (backed up from another install, or before the index knew it).
        if (!known.cloud && known.item.bytes === summary.bytes) {
          known.cloud = true
          writes[ENTRY_PREFIX + summary.id] = JSON.stringify(known)
        } else if (known.cloud && !known.recordStale && (summary.title ?? undefined) !== known.item.title) {
          // Renamed on another phone.
          known.item = {...known.item, title: summary.title}
          writes[ENTRY_PREFIX + summary.id] = JSON.stringify(known)
        }
        continue
      }
      const full = await this.request<{recording: RecordSummary}>("GET", `/api/recordings/${encodeURIComponent(summary.id)}`)
      if (!full?.recording) continue
      const entry: Entry = {item: itemOfRecord(full.recording), cloud: true}
      this.entries.set(summary.id, entry)
      writes[ENTRY_PREFIX + summary.id] = JSON.stringify(entry)
    }
    for (const entry of [...this.entries.values()]) {
      if (!entry.cloud || inAccount.has(entry.item.id)) continue
      // Deleted in the account (on another phone): gone here too.
      this.entries.delete(entry.item.id)
      removed.push(entry.item.id)
      await this.session.blob.delete(entry.item.id).catch(() => {})
    }
    if (Object.keys(writes).length || removed.length) {
      // Written as they are now: a rename while this pull waited on the backend is kept.
      for (const key of Object.keys(writes)) {
        const entry = this.entries.get(key.slice(ENTRY_PREFIX.length))
        if (entry) writes[key] = JSON.stringify(entry)
        else delete writes[key]
      }
      await this.persist(writes, removed)
      this.onChange()
    }
  }

  // ── Plumbing ─────────────────────────────────────────────────────────────

  /** Whether backup is on: unless the `backupRecordings` setting is `false`. Read at each sync, as an admin may change it. */
  private async backupOn(): Promise<boolean> {
    try {
      return (await this.session.configuration.get<boolean>(BACKUP_SETTING)) !== false
    } catch {
      return true
    }
  }

  /** A change to the settings: the backend is read again, and a sync runs (backup turned back on catches up). */
  private watchSettings(): void {
    if (this.unwatchSettings || this.stopped) return
    try {
      this.unwatchSettings = this.session.configuration.onChange((changed) => {
        if (changed.includes("backendUrl")) this.backendUrl = undefined
        if (changed.includes("backendUrl") || changed.includes(BACKUP_SETTING)) void this.requestSync()
      })
    } catch (err) {
      console.log("Recorder: settings not watched", err)
    }
  }

  private async backend(): Promise<string | null> {
    if (this.backendUrl !== undefined) return this.backendUrl
    let url: unknown
    try {
      url = await this.session.configuration.get("backendUrl")
    } catch {
      url = undefined
    }
    this.backendUrl = typeof url === "string" && /^https?:\/\//.test(url.trim()) ? url.trim().replace(/\/+$/, "") : null
    if (!this.backendUrl) console.log("Recorder: no backend set; recordings stay on this phone")
    return this.backendUrl
  }

  /** A JSON request to the backend with the person's token; null for a 404 (nothing there). */
  private async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T | null> {
    const base = await this.backend()
    if (!base) throw new Error("no backend")
    const res = await this.session.auth.fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? undefined : {"Content-Type": "application/json"},
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (res.status === 404) return null
    const data = (await res.json().catch(() => null)) as (T & {error?: unknown}) | null
    if (!res.ok) throw new BackendError(res.status, `${method} ${path} answered ${res.status}: ${String(data?.error ?? "")}`)
    return data
  }

  private async persist(writes: Record<string, string>, removed: string[]): Promise<void> {
    try {
      if (Object.keys(writes).length) await this.session.storage.setMultiple(writes)
      for (const id of removed) await this.session.storage.delete(ENTRY_PREFIX + id)
    } catch (err) {
      console.log("Recorder: library index write failed", err)
    }
  }

  /** Forwards a routed action to the backend: for Mentra Apps whose runtime doesn't call routes itself. */
  async action(id: string, params: Record<string, unknown>): Promise<unknown> {
    if (!(await this.backend())) throw new Error("Recorder has no backend: its recordings are on the phone only")
    const base = this.backendUrl!
    const res = await this.session.auth.fetch(`${base}/mcp/${id}`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(params ?? {}),
    })
    const data = (await res.json().catch(() => null)) as {result?: unknown; error?: {message?: string}} | null
    if (!data || data.error || !("result" in data)) throw new Error(data?.error?.message ?? `Recorder backend answered ${res.status}`)
    return data.result
  }
}
