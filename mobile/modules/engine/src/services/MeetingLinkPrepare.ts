/**
 * @fileoverview The glasses Wi-Fi link held for a call that is about to start.
 *
 * Bringing the link up is a step of every call's start, and it costs
 * nothing a person pays for: no meeting, no Teams minutes. So a miniapp asks for it as a call
 * starts (Mentra Call's Start call, while the meeting is made), and the link is up, or nearly, by
 * the time the join needs it. The call's own hold then takes the link as it is. A miniapp never
 * asks for it on a page that only might lead to a call: where the only link to the glasses is
 * their hotspot, bringing it up takes the phone off its own Wi-Fi.
 *
 * One hold per miniapp, from the glasses Wi-Fi service like any other consumer's. It is given back
 * when the miniapp releases it, when the miniapp closes, once the call's own hold has the link, or
 * after {@link PREPARED_LINK_MS}, so a page left open does not keep the glasses' radio busy.
 */

import {holdGlassesWifi, type GlassesWifiHold} from "@mentra/bluetooth-sdk/glasses-wifi"

import {BgTimer} from "../utils/timers"

/** How long a prepared link is held with no call taking it. */
export const PREPARED_LINK_MS = 3 * 60_000

type Prepared = {
  controller: AbortController
  hold: Promise<GlassesWifiHold | null>
  timer: number
}

export class MeetingLinkPrepare {
  private readonly prepared = new Map<string, Prepared>()

  /** @param hold takes a hold on the glasses Wi-Fi link; aborting the signal gives it back. Tests pass a fake. */
  constructor(
    private readonly hold: (signal: AbortSignal) => Promise<GlassesWifiHold> = (signal) =>
      holdGlassesWifi({consumer: "mentra-call-prepare", purpose: "incoming-server", needsPhoneInternet: true, signal}),
  ) {}

  /** Hold the link for [packageName], or keep holding it for another {@link PREPARED_LINK_MS}. */
  prepare(packageName: string): void {
    const current = this.prepared.get(packageName)
    if (current) {
      BgTimer.clearTimeout(current.timer)
      current.timer = this.expire(packageName)
      return
    }
    const controller = new AbortController()
    const startedAt = Date.now()
    const hold = this.hold(controller.signal).then(
      (held) => {
        console.log(`[MeetingLinkPrepare] link up for ${packageName} in ${Date.now() - startedAt} ms`)
        return held
      },
      (error: unknown) => {
        // A link that cannot come up now is the call's to report when it asks: this was a head start.
        if (!controller.signal.aborted) {
          console.warn(`[MeetingLinkPrepare] link for ${packageName} did not come up`, error)
        }
        this.forget(packageName, controller)
        return null
      },
    )
    this.prepared.set(packageName, {controller, hold, timer: this.expire(packageName)})
  }

  /** Once [packageName]'s prepared link, if any, has come up or failed. */
  async settled(packageName: string): Promise<void> {
    await this.prepared.get(packageName)?.hold
  }

  /** Give back [packageName]'s prepared hold, if it has one. */
  async release(packageName: string): Promise<void> {
    const current = this.prepared.get(packageName)
    if (!current) return
    this.prepared.delete(packageName)
    BgTimer.clearTimeout(current.timer)
    current.controller.abort()
    const held = await current.hold
    await held?.release()
  }

  private expire(packageName: string): number {
    // A background timer: the page is often left with the phone locked, and the expiry must still fire.
    return BgTimer.setTimeout(() => {
      console.log(`[MeetingLinkPrepare] no call took ${packageName}'s link; giving it back`)
      void this.release(packageName).catch((error) => console.warn("[MeetingLinkPrepare] release failed", error))
    }, PREPARED_LINK_MS)
  }

  private forget(packageName: string, controller: AbortController): void {
    const current = this.prepared.get(packageName)
    if (current?.controller !== controller) return
    BgTimer.clearTimeout(current.timer)
    this.prepared.delete(packageName)
  }
}
