/**
 * @fileoverview Each attached user's LC3 decoder, built for the frame size
 * their session's connection.init named.
 *
 * Creating a decoder is async (wasm), and the frame size can arrive while one
 * is being built: a pod taking over many sessions at once attaches a user and
 * gets their SET_CODEC in the same breath. So a decoder is kept only if it
 * matches the size wanted once it is built; a mismatch builds again. Before
 * this, a 20-byte decoder begun on attach landed after SET_CODEC (60 bytes) had
 * found nothing to replace, and every packet decoded into three times too many
 * frames of noise for the rest of the session.
 */

/** LC3 bytes per 10 ms frame when the session never named one (16 kbps). */
export const DEFAULT_LC3_FRAME_BYTES = 20

export interface FrameDecoder {
  readonly frameBytes: number
}

export class Lc3Decoders<D extends FrameDecoder> {
  private readonly attached = new Set<string>()
  private readonly wanted = new Map<string, number>()
  private readonly decoders = new Map<string, D>()
  private readonly building = new Map<string, Promise<void>>()

  constructor(
    private readonly create: (frameBytes: number) => Promise<D>,
    private readonly onError: (err: unknown) => void,
  ) {}

  /** The user's decoder, once one matching their frame size is built. */
  get(mentraUserId: string): D | undefined {
    const decoder = this.decoders.get(mentraUserId)
    return decoder?.frameBytes === this.frameBytes(mentraUserId) ? decoder : undefined
  }

  attach(mentraUserId: string): Promise<void> {
    this.attached.add(mentraUserId)
    return this.ensure(mentraUserId)
  }

  setFrameBytes(mentraUserId: string, frameBytes: number): Promise<void> {
    this.wanted.set(mentraUserId, frameBytes)
    return this.ensure(mentraUserId)
  }

  detach(mentraUserId: string): void {
    this.attached.delete(mentraUserId)
    this.wanted.delete(mentraUserId)
    this.decoders.delete(mentraUserId)
  }

  private frameBytes(mentraUserId: string): number {
    return this.wanted.get(mentraUserId) ?? DEFAULT_LC3_FRAME_BYTES
  }

  /** One build at a time per user; it rereads the wanted size after each. */
  private ensure(mentraUserId: string): Promise<void> {
    const running = this.building.get(mentraUserId)
    if (running) return running
    const run = this.build(mentraUserId).finally(() => this.building.delete(mentraUserId))
    this.building.set(mentraUserId, run)
    return run
  }

  private async build(mentraUserId: string): Promise<void> {
    try {
      while (this.attached.has(mentraUserId)) {
        const want = this.frameBytes(mentraUserId)
        if (this.decoders.get(mentraUserId)?.frameBytes === want) return
        const decoder = await this.create(want)
        if (this.attached.has(mentraUserId)) this.decoders.set(mentraUserId, decoder)
      }
    } catch (err) {
      this.onError(err)
    }
  }
}
