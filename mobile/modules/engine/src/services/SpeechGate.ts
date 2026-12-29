/**
 * Holds back audio frames while nobody speaks, for the cloud uplink.
 *
 * Open while the speech detector says speech, and for `hangoverMs` after it
 * says silence. While closed it keeps the last `preRollMs` of frames, and sends
 * them first when speech starts, so the words the detector needed to hear
 * before deciding (and a soft first syllable) still reach the recognizer.
 *
 * Pure: the caller passes the time and decides what "speaking" is. Not tied to
 * a frame format; the ring is bounded by time and by `maxBufferedFrames`.
 */

export interface SpeechGateOptions {
  /** Audio kept from before speech starts, sent when it does. */
  preRollMs: number
  /** How long the gate stays open after the detector reports silence. */
  hangoverMs: number
  /** Upper bound on held frames, whatever their timing (bursty arrival). */
  maxBufferedFrames?: number
}

export const DEFAULT_SPEECH_GATE_OPTIONS: Readonly<Required<SpeechGateOptions>> = Object.freeze({
  preRollMs: 1_500,
  hangoverMs: 2_000,
  maxBufferedFrames: 1_000,
})

export class SpeechGate<T> {
  private options: Required<SpeechGateOptions>
  private ring: Array<{frame: T; at: number}> = []
  private speaking = false
  /** End of the hangover after the last speech; -Infinity when none is running. */
  private openUntil = Number.NEGATIVE_INFINITY

  constructor(options: Partial<SpeechGateOptions> = {}) {
    this.options = {...DEFAULT_SPEECH_GATE_OPTIONS}
    this.configure(options)
  }

  get config(): Readonly<Required<SpeechGateOptions>> {
    return this.options
  }

  configure(options: Partial<SpeechGateOptions>): void {
    const next = {...this.options}
    if (options.preRollMs !== undefined) next.preRollMs = Math.max(0, options.preRollMs)
    if (options.hangoverMs !== undefined) next.hangoverMs = Math.max(0, options.hangoverMs)
    if (options.maxBufferedFrames !== undefined) next.maxBufferedFrames = Math.max(0, options.maxBufferedFrames)
    this.options = next
  }

  /** The detector's verdict. Silence starts the hangover; speech cancels it. */
  setSpeaking(speaking: boolean, now: number): void {
    if (speaking) {
      this.speaking = true
      this.openUntil = Number.NEGATIVE_INFINITY
      return
    }
    if (this.speaking) this.openUntil = now + this.options.hangoverMs
    this.speaking = false
  }

  isOpen(now: number): boolean {
    return this.speaking || now < this.openUntil
  }

  /** Frames held for the pre-roll right now. */
  get buffered(): number {
    return this.ring.length
  }

  /**
   * One frame in; the frames to send now, oldest first. An open gate sends the
   * held pre-roll and then this frame; a closed one holds it and sends nothing.
   */
  push(frame: T, now: number): T[] {
    if (this.isOpen(now)) return this.bypass(frame, now)
    this.ring.push({frame, at: now})
    this.prune(now)
    return []
  }

  /**
   * Sends everything, held frames first: for when the gate isn't in use. With `now`, held frames older than the
   * pre-roll are dropped first, so a gate turned off long after it held them doesn't send stale audio.
   */
  bypass(frame: T, now?: number): T[] {
    if (now !== undefined) this.prune(now)
    if (this.ring.length === 0) return [frame]
    const out = this.ring.map((entry) => entry.frame)
    out.push(frame)
    this.ring = []
    return out
  }

  /** Forget held audio and the speech state (the audio stopped being sendable, or the detector restarted). */
  reset(): void {
    this.ring = []
    this.speaking = false
    this.openUntil = Number.NEGATIVE_INFINITY
  }

  private prune(now: number): void {
    const oldest = now - this.options.preRollMs
    let drop = 0
    while (drop < this.ring.length && this.ring[drop].at <= oldest) drop++
    const over = this.ring.length - drop - this.options.maxBufferedFrames
    if (over > 0) drop += over
    if (drop > 0) this.ring.splice(0, drop)
  }
}
