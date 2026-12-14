import {
  decode,
  encode,
  RepeatFilter,
  TRANSPORT_VERSION,
  type Endpoint,
  type Envelope,
  type GlassesMessage,
} from "./envelope"
import type {FileLink, IncomingFile, Link, MessageLink, OutgoingFile, Routes} from "./links/types"

/** The glasses accepted a message, over `link`. */
export type Reply = {link: Link}

/** A message from the glasses, from whichever link carried it. */
export type IncomingMessage = {endpoint: Endpoint; message: GlassesMessage; link: Link}

/** No link to the endpoint is up, or none came up before the send gave up. */
export class NoRouteError extends Error {
  constructor(
    readonly endpoint: Endpoint,
    reason: string,
  ) {
    super(`No route to ${endpoint}: ${reason}`)
    this.name = "NoRouteError"
  }
}

export interface Transport {
  /** Sends `message` to `endpoint`; resolves once the glasses accepted it. Rejects at once when no route is up. */
  send(endpoint: Endpoint, message: GlassesMessage): Promise<Reply>
  /** Sends a file: Wi-Fi first, then Bluetooth if the file allows it; otherwise it waits for a link. */
  sendFile(endpoint: Endpoint, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<void>
  onMessage(listener: (message: IncomingMessage) => void): () => void
  onFile(listener: (file: IncomingFile) => void): () => void
  /** The links up now to `endpoint`, for status only. */
  routes(endpoint: Endpoint): {messages: Link[]; files: Link[]}
  close(): void
}

export type TransportTiming = {
  /** How long a send waits for the acknowledgement before it tries again on whichever link is up. */
  ackMs: number
  /** How long a message keeps trying before it fails. */
  messageGiveUpMs: number
  /** How long a file waits for a link that carries it. */
  fileWaitMs: number
}

export const DEFAULT_TIMING: TransportTiming = {ackMs: 3_000, messageGiveUpMs: 30_000, fileWaitMs: 3 * 60_000}

type Pending = {acked: () => void}

export function createTransport(
  routes: Routes,
  options: {timing?: Partial<TransportTiming>; session?: string; now?: () => number} = {},
): Transport {
  const timing = {...DEFAULT_TIMING, ...options.timing}
  const now = options.now ?? Date.now
  const session = options.session ?? newSession()
  let nextSeq = 0
  const pending = new Map<string, Pending>()
  const repeats = new Map<Endpoint, RepeatFilter>()
  const messageListeners = new Set<(message: IncomingMessage) => void>()
  const unsubscribe: Array<() => void> = []

  const key = (endpoint: Endpoint, seq: number) => `${endpoint}:${seq}`

  for (const [endpoint, links] of Object.entries(routes.messages) as Array<[Endpoint, MessageLink[]]>) {
    for (const link of links) {
      unsubscribe.push(link.onFrame((text) => receive(endpoint, link, text)))
    }
  }

  function receive(endpoint: Endpoint, link: MessageLink, text: string): void {
    const frame = decode(text)
    if (!frame || frame.endpoint !== endpoint) return
    if (frame.type === "transport_ack") {
      if (frame.session === session) pending.get(key(endpoint, frame.seq))?.acked()
      return
    }
    // Acknowledge every copy, so a sender retrying a message whose ack was lost stops; deliver once.
    const ack = encode({type: "transport_ack", v: TRANSPORT_VERSION, endpoint, session: frame.session, seq: frame.seq})
    link.send(ack).catch((error) => console.warn(`[Transport] Acknowledging ${endpoint} #${frame.seq} failed`, error))
    let filter = repeats.get(endpoint)
    if (!filter) repeats.set(endpoint, (filter = new RepeatFilter()))
    if (!filter.accept(frame.session, frame.seq)) return
    for (const listener of messageListeners) {
      try {
        listener({endpoint, message: frame.message, link: link.name})
      } catch (error) {
        console.warn("[Transport] A message listener failed", error)
      }
    }
  }

  const firstUp = <T extends {up(): boolean}>(links: T[]): T | undefined => links.find((link) => link.up())

  /** Resolves when one of `links` is up, or with null at `deadline`. */
  function whenUp<T extends MessageLink | FileLink>(
    links: T[],
    deadline: number,
    accept: (link: T) => boolean = () => true,
  ) {
    return new Promise<T | null>((resolve) => {
      const ready = () => links.find((link) => link.up() && accept(link))
      const found = ready()
      if (found) return resolve(found)
      const stops: Array<() => void> = []
      const done = (link: T | null) => {
        stops.forEach((stop) => stop())
        clearTimeout(timer)
        resolve(link)
      }
      const timer = setTimeout(() => done(null), Math.max(0, deadline - now()))
      for (const link of links) {
        stops.push(
          link.onChange(() => {
            const next = ready()
            if (next) done(next)
          }),
        )
      }
    })
  }

  async function send(endpoint: Endpoint, message: GlassesMessage): Promise<Reply> {
    const links = routes.messages[endpoint] ?? []
    if (!firstUp(links)) throw new NoRouteError(endpoint, "no link is up")
    const seq = ++nextSeq
    const envelope: Envelope = {type: "transport", v: TRANSPORT_VERSION, endpoint, session, seq, message}
    const frame = encode(envelope)
    const deadline = now() + timing.messageGiveUpMs
    let ack = () => {}
    const acked = new Promise<void>((resolve) => (ack = resolve))
    let ackedBy: Link | null = null
    // A link that couldn't take this message (too big for it, or gone) isn't tried for it again
    // until it has gone down and come back.
    const refused = new Set<MessageLink>()
    const stopWatching = links.map((link) =>
      link.onChange((up) => {
        if (!up) refused.delete(link)
      }),
    )
    try {
      for (;;) {
        const link = await whenUp(links, deadline, (candidate) => !refused.has(candidate))
        if (!link) throw new NoRouteError(endpoint, `not acknowledged within ${timing.messageGiveUpMs} ms`)
        pending.set(key(endpoint, seq), {
          acked: () => {
            ackedBy ??= link.name
            ack()
          },
        })
        const sent = await link.send(frame).then(
          () => true,
          (error) => {
            console.warn(`[Transport] ${link.name} could not take ${endpoint} #${seq}`, error)
            refused.add(link)
            return false
          },
        )
        // An unacknowledged send is retried on whichever link is up once this one drops or the wait ends.
        const outcome = await new Promise<"acked" | "retry">((resolve) => {
          if (!sent) return resolve("retry")
          const timer = setTimeout(() => finish("retry"), Math.min(timing.ackMs, Math.max(0, deadline - now())))
          const stop = link.onChange((up) => {
            if (!up) finish("retry")
          })
          function finish(result: "acked" | "retry") {
            clearTimeout(timer)
            stop()
            resolve(result)
          }
          void acked.then(() => finish("acked"))
        })
        if (outcome === "acked") return {link: ackedBy ?? link.name}
        if (now() >= deadline) throw new NoRouteError(endpoint, `not acknowledged within ${timing.messageGiveUpMs} ms`)
      }
    } finally {
      pending.delete(key(endpoint, seq))
      stopWatching.forEach((stop) => stop())
    }
  }

  async function sendFile(
    endpoint: Endpoint,
    file: OutgoingFile,
    onProgress?: (sent: number, total: number) => void,
  ): Promise<void> {
    const links = (routes.files[endpoint] ?? []).filter((link) => link.carries(file))
    if (links.length === 0) throw new NoRouteError(endpoint, `no link carries ${file.name}`)
    const deadline = now() + timing.fileWaitMs
    let lastError: unknown = null
    // A link that failed is passed over until it goes down or comes back up.
    const failed = new Set<FileLink>()
    const forget = links.map((link) => link.onChange(() => failed.delete(link)))
    try {
      for (;;) {
        const link = await whenUp(links, deadline, (each) => !failed.has(each))
        if (!link) {
          const waited = links.map((each) => each.name).join(" or ")
          const last = lastError instanceof Error ? ` (last: ${lastError.message})` : ""
          throw new NoRouteError(endpoint, `${file.name} waited ${timing.fileWaitMs} ms for ${waited}${last}`)
        }
        try {
          await link.send(endpoint, file, onProgress)
          return
        } catch (error) {
          lastError = error
          failed.add(link)
          console.warn(`[Transport] ${file.name} over ${link.name} failed`, error)
        }
      }
    } finally {
      forget.forEach((stop) => stop())
    }
  }

  return {
    send,
    sendFile,
    onMessage(listener) {
      messageListeners.add(listener)
      return () => messageListeners.delete(listener)
    },
    onFile(listener) {
      return routes.onIncomingFile?.(listener) ?? (() => {})
    },
    routes(endpoint) {
      return {
        messages: (routes.messages[endpoint] ?? []).filter((link) => link.up()).map((link) => link.name),
        files: (routes.files[endpoint] ?? []).filter((link) => link.up()).map((link) => link.name),
      }
    },
    close() {
      unsubscribe.splice(0).forEach((stop) => stop())
      messageListeners.clear()
    },
  }
}

function newSession(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
