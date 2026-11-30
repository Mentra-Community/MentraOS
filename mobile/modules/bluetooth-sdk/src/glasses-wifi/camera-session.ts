import {createLink} from "./link"
import {delay} from "./native"

/**
 * A camera session: the glasses camera opened for a stretch of work (documenting a job, a
 * walk-through), the same in the Bluetooth SDK (`BluetoothSdk.openCamera`) and the Mentra Miniapp
 * SDK (`camera.open`), which the Mentra App runs with this. From open to close the session holds
 * the glasses fast link, so full photos come over Wi-Fi while it is up (over Bluetooth otherwise),
 * and keeps the camera warm, so each photo is taken at once. Every photo goes through the session
 * the same way, one at a time; the only thing that differs is what asks for it:
 *
 * - `capture(options)`: one photo, for a person's tap or voice, taken in the session's turn.
 * - `continuous(options)`: photos back to back on their own until the trigger stops, over
 *   whichever link is up; it never stops for the fast link. While the fast link is up they come as
 *   fast as the camera takes them, with up to {@link PENDING_GUARD} of the session's photos on the
 *   glasses (handed out and not released). While only Bluetooth is left, the next is asked for once
 *   the last is released ({@link BLUETOOTH_PENDING}), so they come as fast as Bluetooth brings them
 *   and never pile up on the glasses; the ones already out when the fast link dropped finish first.
 *   It waits only while the glasses aren't connected at all. Each is handed out once the camera took it; stopping releases
 *   the ones it hasn't, so none is taken after.
 *
 * `close()` stops taking photos and gives the link and the camera back once every photo the
 * session handed out is released, so photos still on their way keep coming over Wi-Fi.
 */

/** How many of a session's photos may stay on the glasses, while the fast link is up, before its continuous trigger waits. */
export const PENDING_GUARD = 12
/**
 * The same while only Bluetooth is left: one. Each photo then crosses Bluetooth (about 2 s for
 * `size: "auto"`, which the glasses shrink for it), so the trigger asks for the next once the last
 * is released, and goes at Bluetooth's pace instead of stopping.
 */
export const BLUETOOTH_PENDING = 1
/**
 * How many of the continuous trigger's captures the glasses camera has at once: the one being taken
 * and the next ones, asked with `queue: true` so they wait in the camera's queue. The camera starts
 * each the moment it is free and sets the pace itself. The phone refills when a `captured` status
 * arrives, which took up to about 2.3 s over Bluetooth on the lab (air-2, Nov 2026) while photos came
 * every 0.35 s at the fastest: 7 waiting cover that. The glasses let 10 wait. A photo asked for
 * (`capture`) is not queued: it goes once the camera is free.
 */
export const CAMERA_DEPTH = 8
/** How long a session waits before asking again for a fast link that could not come up. */
const LINK_RETRY_MS = 30_000

/** A session's continuous trigger: photos back to back until `stop()` or the session closes. */
export interface ContinuousCapture<C> {
  /** Each photo it took, once the camera took it: a capture like the session's `capture`; release it when done. */
  onPhoto(handler: (capture: C) => void): () => void
  /**
   * Stop taking photos on their own: the ones the camera hasn't taken yet are released, so the
   * glasses drop them. The session stays open: its link, camera and photos stay. Idempotent.
   */
  stop(): void
}

export interface CameraSession<C> {
  /** One photo with these options (over the session's), taken in the session's turn; resolves once it is started. */
  capture(options?: object): Promise<C>
  /**
   * Take photos on their own, with these options (over the session's), each handed to `onPhoto`
   * once taken, until the trigger is stopped or the session closes: about one a second while the
   * fast link is up, about one every 4 to 5 s over Bluetooth while it isn't. It waits only while the
   * glasses are disconnected. Release each photo once you have it: over Bluetooth the next is taken
   * only once the previous is released, over the fast link once fewer than 12 are unreleased.
   * One at a time: starting another stops this one.
   */
  continuous(options?: object): ContinuousCapture<C>
  /**
   * Stop taking photos. The fast link and the warm camera are given back once every photo the
   * session handed out is released; resolves then. Idempotent.
   */
  close(): Promise<void>
}

/** A warm camera the session holds while open, released at close. */
export type HoldWarm = () => Promise<{release(): Promise<void>}>

interface Trigger<O, C> {
  options: O
  stopped: boolean
  photoHandlers: Set<(capture: C) => void>
  /** Its captures the camera hasn't taken yet. */
  waiting: Set<C>
}

/**
 * A session over `take`, which starts one capture with the given options and calls `released`
 * once that capture is released (the caller's `release()`, or the miniapp closing). `defaults` are
 * every photo's options; `warm`, when given, holds the camera warm while the session is open.
 */
export function openCameraSession<O extends object, C extends {readonly captured: Promise<void>; release(): unknown}>(
  take: (options: O, released: () => void) => C,
  defaults: O,
  consumer: string,
  warm?: HoldWarm,
): CameraSession<C> {
  const link = createLink(consumer)
  const asked: Array<{options: O; resolve: (capture: C) => void; reject: (error: Error) => void}> = []
  let trigger: Trigger<O, C> | null = null
  let pending = 0
  let closed = false
  let wake = () => {}
  const drained: Array<() => void> = []
  /** The captures on the camera, oldest first: each settles once the camera is done with it. */
  const onCamera: Array<Promise<unknown>> = []

  const notify = <T>(handlers: Set<(value: T) => void>, value: T) => {
    for (const handler of handlers) {
      try {
        handler(value)
      } catch (error) {
        console.warn(`[CameraSession] ${consumer} failed handling an event`, error)
      }
    }
  }
  /** Whether the fast link is up, as last heard. */
  let linkUp = false
  /** Whether the glasses are connected over Bluetooth, as last heard: with neither link, no photo can be taken. */
  let glassesConnected = link.state.glasses === "connected"
  /**
   * The guard: the trigger takes photos while the glasses are there and have room, which is less while only Bluetooth
   * is left.
   */
  const triggerTakes = () =>
    !!trigger && (linkUp || glassesConnected) && pending < (linkUp ? PENDING_GUARD : BLUETOOTH_PENDING)
  const setLink = (up: boolean) => {
    linkUp = up
    wake()
  }

  // The fast link, held from open to close.
  let holding = false
  const hold = async () => {
    if (holding) return
    holding = true
    try {
      while (!closed) {
        try {
          await link.openFast()
          setLink(link.state.fast === "up")
          return
        } catch (error) {
          console.warn(`[CameraSession] ${consumer}: the fast link did not come up; photos go over Bluetooth`, error)
          setLink(false)
          await delay(LINK_RETRY_MS)
        }
      }
    } finally {
      holding = false
    }
  }

  // The warm camera, held from open to close. A camera that could not warm (the glasses away) is
  // asked again when the glasses come back; once held, the hold itself re-arms it.
  let warmHeld: Promise<{release(): Promise<void>} | null> | null = null
  const holdWarm = () => {
    if (!warm || closed || warmHeld) return
    const attempt: Promise<{release(): Promise<void>} | null> = warm().catch((error) => {
      console.warn(`[CameraSession] ${consumer}: the camera did not warm; photos start cold`, error)
      if (warmHeld === attempt) warmHeld = null
      return null
    })
    warmHeld = attempt
  }

  // Glasses that come back after the link ended get asked again; while it is held, opening waits on it.
  const stopWatching = link.onChange((links) => {
    glassesConnected = links.glasses === "connected"
    setLink(links.fast === "up")
    if (links.glasses === "connected" && links.fast === "down") void hold()
    if (links.glasses === "connected") holdWarm()
  })

  const loop = async () => {
    while (!closed) {
      // A photo asked for waits until the camera is free; the trigger's next waits in its queue.
      if (onCamera.length >= (asked.length > 0 ? 1 : CAMERA_DEPTH)) {
        await onCamera.shift()
        continue
      }
      const next = asked.shift()
      if (!next && !triggerTakes()) {
        await new Promise<void>((resolve) => (wake = resolve))
        continue
      }
      const auto = next ? null : trigger
      let settled = false
      const capture = take(next ? next.options : ({...auto!.options, queue: true} as O), () => {
        if (settled) return
        settled = true
        pending--
        wake()
        if (pending === 0) drained.splice(0).forEach((resolve) => resolve())
      })
      pending++
      if (next) next.resolve(capture)
      else {
        const current = auto!
        current.waiting.add(capture)
        capture.captured.then(
          () => {
            if (current.waiting.delete(capture)) notify(current.photoHandlers, capture)
          },
          (error) => {
            if (!current.waiting.delete(capture)) return
            console.warn(`[CameraSession] ${consumer}: a photo failed`, error)
            void capture.release()
          },
        )
      }
      // A capture the glasses refused leaves the camera free at once: wait a little before the next.
      onCamera.push(capture.captured.catch(() => delay(500)))
    }
  }

  holdWarm()
  void hold()
  void loop()

  const stopTrigger = (current: Trigger<O, C>) => {
    current.stopped = true
    current.photoHandlers.clear()
    for (const capture of current.waiting) void capture.release()
    current.waiting.clear()
    if (trigger === current) trigger = null
  }

  return {
    capture(extra = {}) {
      if (closed) return Promise.reject(new Error("The camera session was closed"))
      return new Promise<C>((resolve, reject) => {
        asked.push({options: {...defaults, ...extra} as O, resolve, reject})
        wake()
      })
    },
    continuous(options = {}) {
      if (closed) throw new Error("The camera session was closed")
      if (trigger) stopTrigger(trigger)
      const current: Trigger<O, C> = {
        options: {...defaults, ...options} as O,
        stopped: false,
        photoHandlers: new Set(),
        waiting: new Set(),
      }
      trigger = current
      wake()
      return {
        onPhoto(handler) {
          current.photoHandlers.add(handler)
          return () => {
            current.photoHandlers.delete(handler)
          }
        },
        stop() {
          if (!current.stopped) stopTrigger(current)
        },
      }
    },
    async close() {
      if (!closed) {
        closed = true
        stopWatching()
        if (trigger) stopTrigger(trigger)
        for (const waiting of asked.splice(0)) waiting.reject(new Error("The camera session was closed"))
        wake()
      }
      if (pending > 0) await new Promise<void>((resolve) => drained.push(resolve))
      const held = await warmHeld
      warmHeld = null
      await held?.release().catch(() => undefined)
      await link.closeFast()
    },
  }
}
