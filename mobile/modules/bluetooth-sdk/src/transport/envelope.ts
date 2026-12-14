/**
 * The transport's wire format, the same on every link: one JSON object per message, which a
 * link carries whole (one L2CAP SDU, one GATT message, one WebSocket text frame).
 *
 * Version 1. It changes only with a new version both sides advertise in `version_info`.
 */
export const TRANSPORT_VERSION = 1

/** What receives on the glasses. */
export type Endpoint = "asg" | "bes-updater"

/** A message's own content, as features define it: a `type` and its fields. */
export type GlassesMessage = {type: string; [field: string]: unknown}

/** One message, phone → glasses or glasses → phone. */
export type Envelope = {
  type: "transport"
  v: typeof TRANSPORT_VERSION
  endpoint: Endpoint
  /** The sender's session: sequence numbers count within it, and a new one starts at 1. */
  session: string
  seq: number
  message: GlassesMessage
}

/** The receiver accepted `seq` of `session`. A reply that carries a result is a message of its own. */
export type Ack = {
  type: "transport_ack"
  v: typeof TRANSPORT_VERSION
  endpoint: Endpoint
  session: string
  seq: number
}

export type Frame = Envelope | Ack

const ENDPOINTS: ReadonlySet<string> = new Set<Endpoint>(["asg", "bes-updater"])

export function encode(frame: Frame): string {
  return JSON.stringify(frame)
}

/** The frame in `text`, or null when it is not one this version reads. */
export function decode(text: string): Frame | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const frame = value as {
    v?: unknown
    session?: unknown
    endpoint?: string
    seq?: unknown
    type?: unknown
    message?: unknown
  }
  if (frame.v !== TRANSPORT_VERSION || typeof frame.session !== "string" || !ENDPOINTS.has(frame.endpoint ?? "")) {
    return null
  }
  if (!Number.isSafeInteger(frame.seq) || (frame.seq as number) < 1) return null
  if (frame.type === "transport_ack") return frame as Ack
  if (frame.type !== "transport") return null
  const message = frame.message as Partial<GlassesMessage> | undefined
  if (!message || typeof message !== "object" || typeof message.type !== "string") return null
  return frame as Envelope
}

/**
 * Repeats of a peer's messages: a message retried on the other link after its first try landed
 * arrives twice. Remembers the last [window] sequence numbers of the peer's current session.
 */
export class RepeatFilter {
  private session: string | null = null
  private readonly seen = new Set<number>()
  private readonly order: number[] = []

  constructor(private readonly window = 512) {}

  /** True the first time `seq` of `session` arrives. A new session forgets the last one. */
  accept(session: string, seq: number): boolean {
    if (session !== this.session) {
      this.session = session
      this.seen.clear()
      this.order.length = 0
    }
    if (this.seen.has(seq)) return false
    this.seen.add(seq)
    this.order.push(seq)
    if (this.order.length > this.window) this.seen.delete(this.order.shift()!)
    return true
  }
}
