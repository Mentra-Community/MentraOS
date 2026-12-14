import type {FileLink, IncomingFile, Link, OutgoingFile, Routes} from "./links/types"

/** What receives on the glasses. */
export type Endpoint = "asg" | "bes-updater"

/** A message's own content, as features define it: a `type` and its fields. */
export type GlassesMessage = {type: string; [field: string]: unknown}

/** The glasses accepted a message, over `link`. */
export type Reply = {link: Link}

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
  /**
   * Sends `message` to `endpoint`; resolves once the glasses accepted it. Rejects with
   * `NoRouteError` when the glasses don't serve the transport, or nothing acknowledged it in time.
   */
  send(endpoint: Endpoint, message: GlassesMessage): Promise<Reply>
  /** Sends a file: Wi-Fi first, then Bluetooth if the file allows it; otherwise it waits for a link. */
  sendFile(endpoint: Endpoint, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<void>
  onFile(listener: (file: IncomingFile) => void): () => void
  /** The links up now to `endpoint`, for status only. */
  routes(endpoint: Endpoint): {messages: Link[]; files: Link[]}
}

/**
 * The native SDK's glasses transport, which carries every message: it picks the link, numbers,
 * acknowledges, retries and drops repeats, on Android and iOS alike, for apps with or without
 * JavaScript.
 */
export type NativeMessages = {
  /** Resolves with the link that carried it once acknowledged; rejects when it failed. */
  send(endpoint: Endpoint, message: GlassesMessage): Promise<Reply>
  routes(endpoint: Endpoint): Link[]
}

export type TransportTiming = {
  /** How long a file waits for a link that carries it. */
  fileWaitMs: number
}

export const DEFAULT_TIMING: TransportTiming = {fileWaitMs: 3 * 60_000}

export function createTransport(
  routes: Routes,
  messages: NativeMessages,
  options: {timing?: Partial<TransportTiming>; now?: () => number} = {},
): Transport {
  const timing = {...DEFAULT_TIMING, ...options.timing}
  const now = options.now ?? Date.now

  /** Resolves when one of `links` is up, or with null at `deadline`. */
  function whenUp<T extends FileLink>(links: T[], deadline: number, accept: (link: T) => boolean = () => true) {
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
    async send(endpoint, message) {
      try {
        return await messages.send(endpoint, message)
      } catch (error) {
        throw new NoRouteError(endpoint, error instanceof Error ? error.message : String(error))
      }
    },
    sendFile,
    onFile(listener) {
      return routes.onIncomingFile?.(listener) ?? (() => {})
    },
    routes(endpoint) {
      return {
        messages: messages.routes(endpoint),
        files: (routes.files[endpoint] ?? []).filter((link) => link.up()).map((link) => link.name),
      }
    },
  }
}
