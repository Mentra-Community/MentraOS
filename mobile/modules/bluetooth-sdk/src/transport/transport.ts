/** What receives on the glasses. */
export type Endpoint = "asg" | "bes-updater"

/** The links under the transport, as `routes` names them. */
export type Link = "bluetooth" | "wifi" | "bes-update"

/** A message's own content, as features define it: a `type` and its fields. */
export type GlassesMessage = {type: string; [field: string]: unknown}

/** The glasses accepted a message or a file, over `link`. */
export type Reply = {link: Link}

/** A file the phone sends to the glasses. */
export type OutgoingFile = {
  path: string
  name: string
  size: number
  sha256: string
  /** Too big for Bluetooth, such as an Android system image: only Wi-Fi carries it. */
  needsFastLink?: boolean
}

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
  /**
   * Sends a file whole over the first link up that carries it, waiting up to three minutes for one;
   * resolves once the glasses have it all (for `bes-updater`, once the BES applied it). Rejects with
   * `NoRouteError` when no link carried it.
   */
  sendFile(endpoint: Endpoint, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<Reply>
  /** The links up now to `endpoint`, for status only. */
  routes(endpoint: Endpoint): {messages: Link[]; files: Link[]}
}

/**
 * The native SDK's glasses transport, which carries every message and file: it picks the link,
 * waits for one, numbers, acknowledges, retries and drops repeats, on Android and iOS alike, for
 * apps with or without JavaScript.
 */
export type NativeTransport = {
  /** Resolves with the link that carried it once acknowledged; rejects when it failed. */
  send(endpoint: Endpoint, message: GlassesMessage): Promise<Reply>
  /** Resolves with the link that carried it once the glasses have it all; rejects when it failed. */
  sendFile(endpoint: Endpoint, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<Reply>
  routes(endpoint: Endpoint): {messages: Link[]; files: Link[]}
}

export function createTransport(native: NativeTransport): Transport {
  const noRoute = (endpoint: Endpoint, error: unknown) =>
    new NoRouteError(endpoint, error instanceof Error ? error.message.replace(/^No route to \S+: /, "") : String(error))
  return {
    async send(endpoint, message) {
      try {
        return await native.send(endpoint, message)
      } catch (error) {
        throw noRoute(endpoint, error)
      }
    },
    async sendFile(endpoint, file, onProgress) {
      try {
        return await native.sendFile(endpoint, file, onProgress)
      } catch (error) {
        throw noRoute(endpoint, error)
      }
    },
    routes: (endpoint) => native.routes(endpoint),
  }
}
