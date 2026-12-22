import type {MessageType} from "./messageType"
/** A node on the glasses that the phone talks to. */
export type Node = "asg" | "bes"

/** The links under the transport, as `routes` names them. */
export type Link = "bluetooth" | "wifi" | "bes-update"

/** A message's body: a JSON object. */
export type Body = Record<string, unknown>

/** An event from the glasses. */
export type GlassesEvent = {from: Node; type: MessageType; body: Body}

/**
 * Gallery media (`gallery/<name>`) and finished recordings (`recording/<id>`): progress first,
 * then, with `path` and `sha256` set, the whole file, checked, at `path`; the listener moves it.
 */
export type IncomingFile = {
  name: string
  received: number
  size: number
  path?: string
  sha256?: string
}

/** The glasses accepted a message or a file, over `link`. */
export type Reply = {link: Link}

/**
 * A file the phone sends to the glasses, or the range of it from `offset`, `length` bytes long
 * (the rest of the file by default): `size` and `sha256` are the whole file's. Only Wi-Fi carries
 * a range.
 */
export type OutgoingFile = {
  path: string
  name: string
  size: number
  sha256: string
  /** Too big for Bluetooth, such as an Android system image: only Wi-Fi carries it. */
  needsFastLink?: boolean
  offset?: number
  length?: number
}

/**
 * Why a message, request or file failed: `unreachable` (it never got there), `timeout` (no answer
 * in time), `peer_restarted` (the node restarted while it waited), `unknown_type`, `failed`,
 * `superseded` (a newer message with its key replaced it), `expired` (its ttl passed while queued),
 * `too_large`, or the code the node's error gave.
 */
export class GlassesError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "GlassesError"
  }
}

/** How a message waits for its link; each is optional. */
export type MessageOptions = {
  /** 0 control, 1 interactive, 2 bulk: the order queued messages go in. By default, the type's. */
  pri?: 0 | 1 | 2
  /** A queued message to the same node with the same key is replaced, failing `superseded`. */
  key?: string
  /** Milliseconds after which a message still queued is dropped, failing `expired`. */
  ttl?: number
}

export type RequestOptions = MessageOptions & {
  /** How long to wait for an answer once the node has the request, and after each progress. */
  timeoutMs?: number
  onProgress?: (body: Body) => void
}

export interface Transport {
  /** Sends event `type` to `to`; resolves once it was acknowledged. Rejects with `GlassesError`. */
  send(to: Node, type: MessageType, body?: Body, options?: MessageOptions): Promise<Reply>
  /** Asks `to` for `type`; resolves with its ok's body. Rejects with `GlassesError`. */
  request(to: Node, type: MessageType, body?: Body, options?: RequestOptions): Promise<Body>
  /** Hears every event from the glasses until the returned function is called. */
  on(listener: (event: GlassesEvent) => void): () => void
  /** Hears a node that restarted, until the returned function is called. */
  onSession(listener: (node: Node) => void): () => void
  /**
   * Sends a file, or a range of it, over the first link up that carries it, waiting up to three
   * minutes for one; resolves once the node has it all (for `bes`, once the BES applied it).
   * Rejects with `GlassesError`.
   */
  sendFile(to: Node, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<Reply>
  /** Hears gallery media and recordings the glasses send, until the returned function is called. */
  onFile(listener: (file: IncomingFile) => void): () => void
  /** The links up now to `to`, for status only. */
  routes(to: Node): {messages: Link[]; files: Link[]}
}

/**
 * The native SDK's glasses transport, which carries every message and file: it picks the link,
 * waits for one, numbers, acknowledges, retries, drops repeats and times requests out, on Android
 * and iOS alike, for apps with or without JavaScript. Its errors carry a `code`.
 */
export type NativeTransport = {
  send(to: Node, type: string, body: Body, options: MessageOptions): Promise<Reply>
  request(
    to: Node,
    type: string,
    body: Body,
    options: MessageOptions,
    timeoutMs: number,
    onProgress: (body: Body) => void,
  ): Promise<Body>
  on(listener: (event: GlassesEvent) => void): () => void
  onSession(listener: (node: Node) => void): () => void
  sendFile(to: Node, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<Reply>
  onFile(listener: (file: IncomingFile) => void): () => void
  routes(to: Node): {messages: Link[]; files: Link[]}
}

/** The native default, the same on both platforms. */
export const REQUEST_TIMEOUT_MS = 10_000

export function createTransport(native: NativeTransport): Transport {
  const glassesError = (error: unknown) => {
    if (error instanceof GlassesError) return error
    const code = (error as {code?: unknown})?.code
    const message = error instanceof Error ? error.message : String(error)
    return new GlassesError(typeof code === "string" ? code : "unreachable", message)
  }
  const wrap = async <T>(work: () => Promise<T>) => {
    try {
      return await work()
    } catch (error) {
      throw glassesError(error)
    }
  }
  return {
    send: (to, type, body = {}, options = {}) => wrap(() => native.send(to, type, body, messageOptions(options))),
    request: (to, type, body = {}, options = {}) =>
      wrap(() =>
        native.request(
          to,
          type,
          body,
          messageOptions(options),
          options.timeoutMs ?? REQUEST_TIMEOUT_MS,
          options.onProgress ?? (() => {}),
        ),
      ),
    on: (listener) => native.on(listener),
    onSession: (listener) => native.onSession(listener),
    sendFile: (to, file, onProgress) => wrap(() => native.sendFile(to, file, onProgress)),
    onFile: (listener) => native.onFile(listener),
    routes: (to) => native.routes(to),
  }
}

function messageOptions({pri, key, ttl}: MessageOptions): MessageOptions {
  return {pri, key, ttl}
}
