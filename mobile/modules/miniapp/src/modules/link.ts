/**
 * @fileoverview LinkModule — the phone's links to the glasses, and the fast link (the glasses Wi-Fi).
 */

import {MiniappRequestType, MiniappStreamType} from "../protocol"
import {MiniappSession} from "../session"
import type {UnsubscribeFn} from "./events"

/** The glasses connected over Bluetooth or not, and the fast link (the glasses Wi-Fi) up or down. */
export interface LinkState {
  glasses: "connected" | "disconnected"
  fast: "up" | "down"
}

/**
 * The phone's links to the glasses (`session.link`). Photos from the glasses travel over the fast link while it is up,
 * whoever opened it, and over Bluetooth otherwise. A miniapp that wants its photos fast opens the fast link and waits
 * for it before it asks for them: opening it is the only thing that can show the phone's prompt to join the glasses'
 * network (on iPhone), so open it when the person starts what needs it, for example when the miniapp opens or a session
 * starts, never in the middle of taking a photo.
 */
export class LinkModule {
  /** The last state heard, while anyone listens: the phone sends it only when the first listener subscribes. */
  private latest?: LinkState
  private listeners = 0

  constructor(private readonly session: MiniappSession) {}

  /** Hear the links: now, then on every change. */
  onChange(handler: (state: LinkState) => void): UnsubscribeFn {
    const unsubscribe = this.session._subscribe(MiniappStreamType.LINK_STATE, (data: unknown) => {
      this.latest = data as LinkState
      handler(this.latest)
    })
    this.listeners++
    const latest = this.latest
    let subscribed = true
    if (latest) {
      queueMicrotask(() => {
        if (subscribed && this.latest === latest) handler(latest)
      })
    }
    return () => {
      if (!subscribed) return
      subscribed = false
      unsubscribe()
      if (--this.listeners === 0) this.latest = undefined
    }
  }

  /**
   * Open the fast link and keep it open until {@link closeFast} or the miniapp closes, with no timeout. Resolves once it
   * is up, after any prompt the person answered; rejects if it can't come up, with a code to show: `PHONE_WIFI_OFF` (the
   * person was asked to turn the phone's Wi-Fi on and didn't), `WIFI_PERMISSION_DENIED`, or the link's own failure.
   * The link comes back by itself after the glasses restart ({@link onChange} says `down` meanwhile). Opening it while
   * open waits for the same link.
   */
  async openFast(): Promise<void> {
    await this.session.sendRequest<void>({type: MiniappRequestType.LINK_OPEN_FAST}, {timeoutMs: 0})
  }

  /** Close this miniapp's fast link; it goes down once nothing else holds it. Idempotent. */
  async closeFast(): Promise<void> {
    await this.session.sendRequest<void>({type: MiniappRequestType.LINK_CLOSE_FAST})
  }
}
