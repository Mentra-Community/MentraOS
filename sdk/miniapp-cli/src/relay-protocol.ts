/**
 * The wire between `mentra dev` and Mentra's dev relay (cloud-v2/packages/dev-relay).
 *
 * `mentra dev` keeps one WebSocket open to the relay. The relay sends it each request the developer's phone makes to
 * the tunnel's address, and each WebSocket the phone opens there; `mentra dev` answers from this computer's dev server
 * and backend. Nothing listens on the computer.
 *
 * Control messages are JSON text frames. Bodies and WebSocket messages are binary frames: a 4-byte stream id
 * (big-endian), a 1-byte kind, then the payload.
 */

/** Relay → `mentra dev`. */
export type RelayToDev =
  /** The tunnel is up at `url`; the phone opens it there. `shared`: anyone signed in to a Mentra App gets through. */
  | {type: 'ready'; url: string; shared?: boolean}
  /** A request from the phone. Its body follows as `body` frames and one `end` frame. */
  | {type: 'request'; id: number; method: string; path: string; target: RelayTarget; headers: [string, string][]}
  /** The phone opened a WebSocket at `path`. */
  | {type: 'ws-open'; id: number; path: string; target: RelayTarget; headers: [string, string][]}
  /** The phone closed its WebSocket, or went away before a response finished. */
  | {type: 'close'; id: number; code?: number; reason?: string}
  /** Another `mentra dev` took this tunnel over, or the relay refused this one. */
  | {type: 'error'; message: string};

/** `mentra dev` → relay. */
export type DevToRelay =
  /**
   * The answer to a `request`. Its body follows as `body` frames and one `end` frame. `length` is the body's size when
   * the server gave one: the relay then sends exactly that many bytes, so a body cut short by a lost connection fails
   * on the phone instead of passing as complete.
   */
  | {type: 'response'; id: number; status: number; headers: [string, string][]; length?: number}
  /** The local WebSocket for a `ws-open` is open. */
  | {type: 'ws-opened'; id: number}
  /** The local side closed, or could not be reached. */
  | {type: 'close'; id: number; code?: number; reason?: string};

/** Where a request goes on the developer's computer: the dev server, or the miniapp's backend (`/__backend/…`). */
export type RelayTarget = 'dev' | 'backend';

/** Binary frame kinds. */
export const FRAME_BODY = 0;
export const FRAME_END = 1;
export const FRAME_WS_TEXT = 2;
export const FRAME_WS_BINARY = 3;
export type FrameKind = typeof FRAME_BODY | typeof FRAME_END | typeof FRAME_WS_TEXT | typeof FRAME_WS_BINARY;

/** The largest payload a binary frame carries; bodies are split into frames of this size. */
export const MAX_FRAME_PAYLOAD = 256 * 1024;

/** The path prefix that reaches the backend instead of the dev server. */
export const BACKEND_PREFIX = '/__backend';

/** Request headers that never cross the relay: hop-by-hop ones, and what the relay sets itself. */
export const DROPPED_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
  'cookie',
  'set-cookie',
]);

export function encodeFrame(id: number, kind: FrameKind, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const frame = new Uint8Array(5 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, id);
  frame[4] = kind;
  frame.set(payload, 5);
  return frame;
}

export function decodeFrame(data: ArrayBuffer | Uint8Array): {id: number; kind: FrameKind; payload: Uint8Array} | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 5) return null;
  const kind = bytes[4]!;
  if (kind > FRAME_WS_BINARY) return null;
  return {
    id: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0),
    kind: kind as FrameKind,
    payload: bytes.subarray(5),
  };
}

/** `payload` in frames of at most {@link MAX_FRAME_PAYLOAD} bytes. */
export function* bodyFrames(id: number, payload: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < payload.byteLength; offset += MAX_FRAME_PAYLOAD) {
    yield encodeFrame(id, FRAME_BODY, payload.subarray(offset, offset + MAX_FRAME_PAYLOAD));
  }
}

/** Headers to forward, without the ones that never cross the relay. */
export function forwardedHeaders(headers: Iterable<[string, string]>): [string, string][] {
  const kept: [string, string][] = [];
  for (const [name, value] of headers) {
    if (!DROPPED_HEADERS.has(name.toLowerCase())) kept.push([name, value]);
  }
  return kept;
}

/** The close code the relay gives a `mentra dev` connection another one replaced. */
export const RELAY_REPLACED = 4001;

/**
 * The heartbeat: `mentra dev` sends {@link RELAY_PING} as a text frame every {@link RELAY_PING_INTERVAL_MS}, and the
 * relay answers {@link RELAY_PONG} without waking the tunnel (a Durable Object auto-response). A connection that
 * carries nothing for {@link RELAY_DEAD_AFTER_MS} is dead on both sides: after a network change or sleep, a dropped
 * TCP connection often never reports its close. A ping queued behind a large upload on a slow link waits its turn, so
 * the dead time leaves room for that.
 */
export const RELAY_PING = 'mentra-relay-ping';
export const RELAY_PONG = 'mentra-relay-pong';
export const RELAY_PING_INTERVAL_MS = 15_000;
export const RELAY_DEAD_AFTER_MS = 60_000;
