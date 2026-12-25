/**
 * The glasses' gallery over the glasses transport (design_docs/platform/connectivity/fast-link/
 * spec.md, "Gallery sync over the transport"). The list, fetches, acks and restores are glasses
 * messages; each file comes as a transport file named `gallery/<name>`, which the transport carries
 * over its route for files, by priority. No link is picked here.
 */
import * as RNFS from "@dr.pogodin/react-native-fs"
import {glassesTransport, type IncomingFile} from "@mentra/bluetooth-sdk/transport"

import {type CaptureGroup} from "../../types/asg"
import {BgTimer} from "../../utils/timers"

/** The name prefix of gallery files from the glasses. */
const FILE_PREFIX = "gallery/"

/** What the glasses list: every capture that may be synced, newest first. */
export type GalleryList = {captures: CaptureGroup[]; server_time: number}

/**
 * How long the glasses may take to send a file once they have the fetch: theirs is 15 s plus
 * size at 10 kB/s, so the phone waits a little longer and hears their own failure first.
 */
const fetchTimeoutMs = (size: number) => 30_000 + Math.ceil(size / 10)

function aborted(): Error {
  const error = new Error("Sync cancelled")
  error.name = "AbortError"
  return error
}

/** How long a fetch waits for the transport's Wi-Fi socket: past its 5 s retry. */
export const WIFI_ROUTE_WAIT_MS = 10_000
const WIFI_ROUTE_POLL_MS = 100

/**
 * The transport's Wi-Fi socket opens a moment after the glasses Wi-Fi link comes up, and the
 * glasses pick a file's route once, when they start sending it: a fetch sent before the socket is
 * open goes over Bluetooth for good. After the wait the fetch goes anyway, over what is up.
 */
async function waitForWifiRoute(signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + WIFI_ROUTE_WAIT_MS
  while (!glassesTransport().routes("asg").files.includes("wifi") && Date.now() < deadline) {
    await new Promise<void>((resolve) => BgTimer.setTimeout(() => resolve(), WIFI_ROUTE_POLL_MS))
    if (signal?.aborted) throw aborted()
  }
}

/** Every page of the glasses' gallery list. */
export async function listCaptures(signal?: AbortSignal): Promise<GalleryList> {
  const captures: CaptureGroup[] = []
  let cursor: string | undefined
  let serverTime = Date.now()
  do {
    if (signal?.aborted) throw aborted()
    const page = (await glassesTransport().request("asg", "gallery_list", cursor ? {cursor} : {})) as {
      captures?: CaptureGroup[]
      server_time?: number
      next_cursor?: string
    }
    captures.push(...(page.captures ?? []))
    serverTime = page.server_time ?? serverTime
    cursor = page.next_cursor
  } while (cursor)
  return {captures, server_time: serverTime}
}

type Waiter = {onProgress?: (received: number) => void; resolve: (file: IncomingFile) => void}

/** The fetch waiting for each gallery file, by its transport name. */
const waiting = new Map<string, Waiter>()
let listening = false

/**
 * Every gallery file the glasses send is owned here, by one listener: a fetch still waiting takes
 * it, and nobody else wants it (a cancelled or timed-out fetch whose file still came), so it is
 * deleted rather than left in the transport's temporary folder.
 */
function listen(): void {
  if (listening) return
  listening = true
  glassesTransport().onFile((file) => {
    if (!file.name.startsWith(FILE_PREFIX)) return
    const waiter = waiting.get(file.name)
    if (!file.path) {
      waiter?.onProgress?.(file.received)
      return
    }
    if (waiter) {
      waiting.delete(file.name)
      waiter.resolve(file)
    } else {
      void RNFS.unlink(file.path).catch(() => {})
    }
  })
}

/**
 * Asks the glasses for gallery file `name` and moves it to `destination` once it arrived whole and
 * checked. Resolves with its sha256.
 */
export async function fetchFile(
  name: string,
  size: number,
  destination: string,
  onProgress?: (received: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw aborted()
  await waitForWifiRoute(signal)
  listen()
  const key = FILE_PREFIX + name
  let waiter: Waiter | undefined
  let received: IncomingFile | undefined
  let onAbort = () => {}
  const arrived = new Promise<IncomingFile>((resolve, reject) => {
    waiter = {
      onProgress,
      resolve: (file) => {
        received = file
        resolve(file)
      },
    }
    waiting.set(key, waiter)
    onAbort = () => reject(aborted())
    signal?.addEventListener("abort", onAbort, {once: true})
  })
  let moved = false
  try {
    // The glasses answer once the file was taken, so the file has arrived by then (or is about to:
    // the native events may come in either order).
    const [file] = await Promise.all([
      arrived,
      glassesTransport().request("asg", "gallery_fetch", {name}, {timeoutMs: fetchTimeoutMs(size)}),
    ])
    await RNFS.unlink(destination).catch(() => {})
    await RNFS.moveFile(file.path!, destination)
    moved = true
    return file.sha256!.toLowerCase()
  } finally {
    signal?.removeEventListener("abort", onAbort)
    if (waiting.get(key) === waiter) waiting.delete(key)
    if (received?.path && !moved) await RNFS.unlink(received.path).catch(() => {})
  }
}

/** The capture is on the phone: the glasses move it to their trash. */
export async function acknowledgeCapture(captureId: string, ackId: string): Promise<void> {
  await glassesTransport().request("asg", "gallery_ack", {capture_id: captureId, ack_id: ackId})
}

/** Brings a capture the glasses moved to their trash back into their gallery. */
export async function restoreCapture(captureId: string): Promise<void> {
  await glassesTransport().request("asg", "gallery_restore", {capture_id: captureId})
}
