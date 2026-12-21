import {createLink} from "./link"
import {delay} from "./native"

/**
 * A camera session: the glasses camera opened for a stretch of work (documenting a job, a
 * walk-through), the same in the Bluetooth SDK (`BluetoothSdk.openCamera`) and the Mentra Miniapp
 * SDK (`camera.open`), which the Mentra App runs with this. From open to close the session holds
 * the glasses fast link, so full photos come over Wi-Fi while it is up (over Bluetooth otherwise),
 * and keeps the camera warm, so each photo is taken at once. Every photo goes through the session,
 * in order, with `capture(options)`:
 *
 * - A plain capture (a person's tap or voice) waits until the camera is free, so it is taken now or
 *   refused, never late.
 * - A queued capture (`queue: true`) waits in the glasses camera's own queue, up to
 *   {@link CAMERA_DEPTH} at once, so photos asked for back to back are taken as fast as the camera
 *   goes, with no round trip between them.
 *
 * `ready()` paces photos taken back to back: it resolves once the session has room for another,
 * which is while the glasses are connected, the camera's queue has a place, and fewer than
 * {@link PENDING_GUARD} of its photos are unreleased (handed out and not released) with the fast
 * link up, or fewer than {@link BLUETOOTH_PENDING} over Bluetooth only. A queued capture asked for
 * once `ready()` resolves therefore goes to the camera at once: none waits in the session, so a
 * caller that stops and releases its photos leaves nothing behind to be taken. A loop of
 * `await ready()` then `capture({queue: true})` takes photos as fast as the link brings them, never
 * piling them up on the glasses, and goes on over Bluetooth when the fast link drops.
 *
 * `close()` stops taking photos and gives the link and the camera back once every photo the
 * session handed out is released, so photos still on their way keep coming over Wi-Fi.
 */

/** How many of a session's photos may stay on the glasses, while the fast link is up, before `ready()` waits. */
export const PENDING_GUARD = 12
/**
 * The same while only Bluetooth is left: one. Each photo then crosses Bluetooth (about 2 s for
 * `size: "auto"`, which the glasses shrink for it), so `ready()` resolves once the last is
 * released, and photos go at Bluetooth's pace.
 */
export const BLUETOOTH_PENDING = 1
/**
 * How many queued captures the glasses camera has at once: the one being taken and the next one,
 * asked with `queue: true` so it waits in the camera's queue. The camera starts it the moment it is
 * free and sets the pace itself: a `captured` status, which frees a place, reaches the phone in
 * under 0.1 s, well inside a capture's 0.35 s at the fastest. More would only wait: each photo then
 * shows what was in front of the glasses seconds after it was asked for, and a button press comes
 * after them. A plain capture is not queued: it goes once the camera is free.
 */
export const CAMERA_DEPTH = 2
/** How long a session waits before asking again for a fast link that could not come up. */
const LINK_RETRY_MS = 30_000
/**
 * How long photos wait for the fast link once the phone's Wi-Fi was just turned on for them, before
 * they go over Bluetooth anyway: a Wi-Fi Direct or hotspot join usually takes a few seconds.
 */
export const WIFI_LINK_WAIT_MS = 10_000
/**
 * How long photos wait for the person to answer the Wi-Fi prompt before they go over Bluetooth
 * anyway. The prompt stays up: a Wi-Fi turned on later still brings the fast link up for the
 * photos after it. Someone looking through the glasses may never look at the phone.
 */
export const WIFI_ANSWER_WAIT_MS = 10_000

/** What a session does when its fast link can't come up because the phone's own Wi-Fi is off. */
export interface PhoneWifiOffHandler {
  /**
   * Ask the person to turn the phone's Wi-Fi on; resolves true once it is on, false when they
   * declined or it stayed off. Photos asked for meanwhile wait for the answer; with Wi-Fi on they
   * wait up to `linkWaitMs` more for the fast link, then go over Bluetooth.
   */
  phoneWifiOff(): Promise<boolean>
  /** Default {@link WIFI_LINK_WAIT_MS}. */
  linkWaitMs?: number
  /** Default {@link WIFI_ANSWER_WAIT_MS}. */
  answerWaitMs?: number
}

/** The glasses don't advertise Wi-Fi Direct and the hotspot was not asked for (`WIFI_DIRECT_UNAVAILABLE`). */
export function isWifiDirectUnavailable(error: unknown): boolean {
  return (error as {code?: unknown} | null)?.code === "WIFI_DIRECT_UNAVAILABLE"
}

/** The fast link failed only because the phone's Wi-Fi is off (`SOFTAP_WIFI_DISABLED`). */
export function isPhoneWifiOff(error: unknown): boolean {
  return (error as {code?: unknown} | null)?.code === "SOFTAP_WIFI_DISABLED"
}

export interface CameraSession<C> {
  /**
   * One photo with these options (over the session's), in the session's turn; resolves once it is
   * started. With `queue: true` it waits in the glasses camera's queue instead of for the camera
   * to be free: for photos taken back to back, paced by `ready()`.
   */
  capture(options?: object): Promise<C>
  /**
   * Resolves once the session has room for another photo: the glasses are connected, the camera's
   * queue has a place, and fewer than 12 of its photos are unreleased while the fast link is up,
   * or none over Bluetooth only.
   * Release each photo once you have it. Rejects once the session closes.
   */
  ready(): Promise<void>
  /**
   * Stop taking photos. The fast link and the warm camera are given back once every photo the
   * session handed out is released; resolves then. Idempotent.
   */
  close(): Promise<void>
}

/** A warm camera the session holds while open, released at close. */
export type HoldWarm = () => Promise<{release(): Promise<void>}>

/**
 * A session over `take`, which starts one capture with the given options and calls `released`
 * once that capture is released (the caller's `release()`, or the miniapp closing). `defaults` are
 * every photo's options; `warm`, when given, holds the camera warm while the session is open;
 * `wifiOff`, when given, is asked to get the phone's Wi-Fi on before photos fall back to Bluetooth.
 */
export function openCameraSession<
  O extends {queue?: boolean},
  C extends {readonly captured: Promise<void>; release(): unknown},
>(
  take: (options: O, released: () => void) => C,
  defaults: O,
  consumer: string,
  warm?: HoldWarm,
  wifiOff?: PhoneWifiOffHandler,
): CameraSession<C> {
  const link = createLink(consumer)
  const asked: Array<{options: O; resolve: (capture: C) => void; reject: (error: Error) => void}> = []
  const readyWaiters: Array<{resolve: () => void; reject: (error: Error) => void}> = []
  let pending = 0
  let closed = false
  let wake = () => {}
  const drained: Array<() => void> = []
  /** The captures on the camera, oldest first: each settles once the camera is done with it. */
  const onCamera: Array<Promise<unknown>> = []
  /** Captures given to the camera that it hasn't taken, refused or dropped yet. */
  let taking = 0

  /** Whether the fast link is up, as last heard. */
  let linkUp = false
  /**
   * Whether photos wait for the fast link before starting: while the person is asked to turn the
   * phone's Wi-Fi on, and for a bounded time after they did.
   */
  let waitingForLink = false
  /** Whether the person was already asked to turn the phone's Wi-Fi on since the fast link was last up. */
  let askedForWifi = false
  /**
   * Whether this session ever asked the person to turn the phone's Wi-Fi on. From then on its fast
   * link is Wi-Fi Direct only: the prompt promises Wi-Fi, not the glasses' hotspot.
   */
  let promptedForWifi = false
  /** Whether the glasses are connected over Bluetooth, as last heard: with neither link, no photo can be taken. */
  let glassesConnected = link.state.glasses === "connected"
  /**
   * Whether the session has room for another photo: what `ready()` waits for. Photos asked for and
   * not started count, and the camera's queue must have a place, so the next one starts at once.
   */
  const hasRoom = () =>
    (linkUp || glassesConnected) &&
    taking + asked.length < CAMERA_DEPTH &&
    pending + asked.length < (linkUp ? PENDING_GUARD : BLUETOOTH_PENDING)
  /** Something the loop or `ready()` waits on changed. */
  const changed = () => {
    wake()
    if (readyWaiters.length > 0 && hasRoom()) for (const waiter of readyWaiters.splice(0)) waiter.resolve()
  }
  const setLink = (up: boolean) => {
    linkUp = up
    changed()
  }

  // The fast link, held from open to close.
  let holding = false
  const hold = async () => {
    if (holding) return
    holding = true
    let linkWait: ReturnType<typeof setTimeout> | undefined
    const stopWaiting = () => {
      clearTimeout(linkWait)
      if (!waitingForLink) return
      waitingForLink = false
      changed()
    }
    try {
      while (!closed) {
        try {
          await link.openFast({wifiDirectOnly: promptedForWifi})
          setLink(link.state.fast === "up")
          askedForWifi = false
          return
        } catch (error) {
          setLink(false)
          // After the Wi-Fi prompt the link is Wi-Fi Direct only; glasses without it keep photos on Bluetooth.
          if (isWifiDirectUnavailable(error)) {
            stopWaiting()
            return
          }
          // The phone's Wi-Fi is off: ask for it once before photos fall back to Bluetooth. A Wi-Fi
          // just turned on is tried at once; photos keep waiting for it a little longer.
          if (wifiOff && isPhoneWifiOff(error) && !askedForWifi) {
            askedForWifi = true
            promptedForWifi = true
            waitingForLink = true
            // Photos wait a bounded time for the answer, then go over Bluetooth while the prompt stays up.
            linkWait = setTimeout(() => {
              console.warn(`[CameraSession] ${consumer}: no answer to the Wi-Fi prompt yet; photos go over Bluetooth`)
              stopWaiting()
            }, wifiOff.answerWaitMs ?? WIFI_ANSWER_WAIT_MS)
            const on = await wifiOff.phoneWifiOff().catch(() => false)
            clearTimeout(linkWait)
            if (on && !closed) {
              console.log(`[CameraSession] ${consumer}: the phone's Wi-Fi is on; waiting for the fast link`)
              waitingForLink = true
              linkWait = setTimeout(stopWaiting, wifiOff.linkWaitMs ?? WIFI_LINK_WAIT_MS)
              continue
            }
          }
          stopWaiting()
          console.warn(`[CameraSession] ${consumer}: the fast link did not come up; photos go over Bluetooth`, error)
          await delay(LINK_RETRY_MS)
        }
      }
    } finally {
      stopWaiting()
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
    const wasUp = linkUp
    glassesConnected = links.glasses === "connected"
    setLink(links.fast === "up")
    if (links.fast === "up") askedForWifi = false
    // A held link lost mid-session: the native service brings it back by itself, so the open below only waits, and
    // never hears that the phone's Wi-Fi is off. Ask here, once per loss: the prompt asks only when the radio is off,
    // and a Wi-Fi turned on brings the held link back. Photos go over Bluetooth meanwhile, without waiting.
    if (wasUp && links.fast === "down" && links.glasses === "connected" && wifiOff && !askedForWifi && !closed) {
      askedForWifi = true
      void wifiOff.phoneWifiOff().catch(() => false)
    }
    if (links.glasses === "connected" && links.fast === "down") void hold()
    if (links.glasses === "connected") holdWarm()
  })

  const loop = async () => {
    while (!closed) {
      const next = asked[0]
      if (!next) {
        await new Promise<void>((resolve) => (wake = resolve))
        continue
      }
      // While the phone's Wi-Fi is being turned on for the fast link, photos wait for it.
      if (waitingForLink && !linkUp) {
        await new Promise<void>((resolve) => (wake = resolve))
        continue
      }
      // A plain capture waits until the camera is free; a queued one waits in the camera's queue.
      if (onCamera.length >= (next.options.queue ? CAMERA_DEPTH : 1)) {
        await onCamera.shift()
        continue
      }
      asked.shift()
      let settled = false
      let capture: C
      try {
        capture = take(next.options, () => {
          if (settled) return
          settled = true
          pending--
          changed()
          if (pending === 0) drained.splice(0).forEach((resolve) => resolve())
        })
      } catch (error) {
        // A capture that could not start fails alone: the next one still gets the camera.
        next.reject(error instanceof Error ? error : new Error(String(error)))
        continue
      }
      pending++
      next.resolve(capture)
      // A capture the glasses refused leaves the camera free at once: wait a little before the next.
      const onCameraDone = capture.captured.catch(() => delay(500))
      onCamera.push(onCameraDone)
      // Its place in the camera's queue is free once it is done there: `ready()` may let the next in.
      taking++
      void onCameraDone.then(() => {
        taking--
        changed()
      })
    }
  }

  holdWarm()
  void hold()
  void loop()

  return {
    capture(extra = {}) {
      if (closed) return Promise.reject(new Error("The camera session was closed"))
      return new Promise<C>((resolve, reject) => {
        asked.push({options: {...defaults, ...extra} as O, resolve, reject})
        changed()
      })
    },
    ready() {
      if (closed) return Promise.reject(new Error("The camera session was closed"))
      if (hasRoom()) return Promise.resolve()
      return new Promise<void>((resolve, reject) => readyWaiters.push({resolve, reject}))
    },
    async close() {
      if (!closed) {
        closed = true
        stopWatching()
        for (const waiting of asked.splice(0)) waiting.reject(new Error("The camera session was closed"))
        for (const waiter of readyWaiters.splice(0)) waiter.reject(new Error("The camera session was closed"))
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
