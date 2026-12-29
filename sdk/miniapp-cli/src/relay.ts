/**
 * `mentra dev` through Mentra's dev relay: one outbound WebSocket, and the developer's own phone reaches this dev
 * server, and the miniapp's backend, at an HTTPS address from any network (`relay-protocol.ts`). Only the developer's
 * Mentra account gets through, or, shared, anyone with the address signed in to a Mentra App; the relay checks that.
 * Nothing listens beyond what `dev` already serves.
 */
import {
  bodyFrames,
  decodeFrame,
  encodeFrame,
  FRAME_BODY,
  FRAME_END,
  RELAY_DEAD_AFTER_MS,
  RELAY_PING,
  RELAY_PING_INTERVAL_MS,
  RELAY_PONG,
  RELAY_REPLACED,
  FRAME_WS_BINARY,
  FRAME_WS_TEXT,
  forwardedHeaders,
  type DevToRelay,
  type RelayTarget,
  type RelayToDev,
} from './relay-protocol.js';

export interface RelayOptions {
  /** The relay of the developer's deployment, such as `https://mentra.run`. */
  url: string;
  /** A current `mentra login` access token for that deployment. */
  token: () => Promise<string>;
  /** The miniapp's backend on this computer, reached at `<address>__backend/`. */
  backendPort?: number;
  /** Let anyone with the address through, signed in to a Mentra App with any account; otherwise only the developer. */
  share?: boolean;
}

export interface RelayTunnel {
  stop(): void;
}

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** The link that opens a miniapp URL in the Mentra App, from any phone that can reach it. */
export function miniappOpenLink(url: string): string {
  return `https://apps.mentraglass.com/open?url=${encodeURIComponent(url)}`;
}

/** Where the relay's `/connect` is, for a package, shared or the developer's own. */
export function relayConnectUrl(relay: string, packageName: string, share = false): string {
  const url = new URL('/connect', relay);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('package', packageName);
  if (share) url.searchParams.set('share', '1');
  return url.href;
}

/**
 * Keep the tunnel open, reconnecting with backoff, until `stop()`. `onReady` gets its address each time it opens, and
 * whether the relay shares it. A
 * connection the heartbeat finds dead (`relay-protocol.ts`) is dropped and opened again, as a closed one is.
 */
export function openRelayTunnel(options: {
  relay: RelayOptions;
  packageName: string;
  devPort: number;
  onReady: (address: string, shared: boolean) => void;
  onError: (message: string) => void;
  /** The heartbeat's timing; tests shorten it. */
  heartbeat?: {intervalMs: number; deadAfterMs: number};
}): RelayTunnel {
  const heartbeat = options.heartbeat ?? {intervalMs: RELAY_PING_INTERVAL_MS, deadAfterMs: RELAY_DEAD_AFTER_MS};
  let stopped = false;
  let socket: WebSocket | null = null;
  let delay = RECONNECT_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // An outage is reported once, and its end too, however many retries it takes.
  let unreachable = false;

  const connect = async () => {
    let token: string;
    try {
      token = await options.relay.token();
    } catch (error) {
      options.onError(`Relay: ${(error as Error).message}`);
      return schedule();
    }
    if (stopped) return;
    const ws = new WebSocket(relayConnectUrl(options.relay.url, options.packageName, options.relay.share), {
      headers: {Authorization: `Bearer ${token}`},
    } as unknown as string[]);
    ws.binaryType = 'arraybuffer';
    socket = ws;
    const session = relaySession(ws, options.devPort, options.relay.backendPort);
    let heard = Date.now();
    let ready = false;
    // Each tick sends a ping; a connection that answered nothing since, ping included, is dead.
    const pinger = setInterval(() => {
      if (stopped) return drop();
      if (Date.now() - heard > heartbeat.deadAfterMs) return drop('Relay: the connection went silent; reconnecting');
      if (ws.readyState === WebSocket.OPEN) ws.send(RELAY_PING);
    }, heartbeat.intervalMs);
    // Once: a close after a drop, or a drop after a close, changes nothing.
    const drop = (warning?: string) => {
      clearInterval(pinger);
      if (socket !== ws) return;
      socket = null;
      session.closeAll();
      if (warning) {
        options.onError(warning);
        ws.close();
      }
      schedule();
    };
    ws.addEventListener('message', (event) => {
      heard = Date.now();
      if (typeof event.data !== 'string') return session.frame(event.data as ArrayBuffer);
      if (event.data === RELAY_PONG) return;
      const message = JSON.parse(event.data) as RelayToDev;
      if (message.type === 'ready') {
        ready = true;
        delay = RECONNECT_MIN_MS;
        if (unreachable) options.onError('Relay: connected again');
        unreachable = false;
        options.onReady(message.url, message.shared === true);
      } else if (message.type === 'error') {
        options.onError(`Relay: ${message.message}`);
      } else {
        session.control(message);
      }
    });
    ws.addEventListener('close', (event) => {
      // Another `mentra dev` for this miniapp and account took the tunnel: taking it back would only fight it.
      if (event.code === RELAY_REPLACED && socket === ws) {
        stopped = true;
        options.onError('Relay: another `mentra dev` of this miniapp took over its tunnel');
      } else if (!ready && !stopped && !unreachable) {
        unreachable = true;
        options.onError(
          `Relay: can't connect to ${options.relay.url} (${event.reason || event.code}); retrying until it answers`,
        );
      }
      drop();
    });
  };

  const schedule = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, delay);
    delay = Math.min(delay * 2, RECONNECT_MAX_MS);
  };

  void connect();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      socket?.close(1000, 'mentra dev stopped');
    },
  };
}

/** The requests and WebSockets the relay carries over one connection, answered from this computer. */
export function relaySession(relay: WebSocket, devPort: number, backendPort: number | undefined) {
  const requests = new Map<number, {chunks: Uint8Array[]; start: (body: Uint8Array<ArrayBuffer>) => void; abort: AbortController}>();
  const sockets = new Map<number, {ws: WebSocket; queue: (string | Uint8Array)[]}>();

  const send = (message: DevToRelay) => relay.readyState === WebSocket.OPEN && relay.send(JSON.stringify(message));
  const sendFrame = (frame: Uint8Array) => relay.readyState === WebSocket.OPEN && relay.send(frame);
  const origin = (target: RelayTarget, scheme: 'http' | 'ws') => {
    const port = target === 'backend' ? backendPort : devPort;
    return port ? `${scheme}://127.0.0.1:${port}` : null;
  };

  const answer = async (id: number, message: Extract<RelayToDev, {type: 'request'}>, body: Uint8Array<ArrayBuffer>, abort: AbortController) => {
    const base = origin(message.target, 'http');
    if (!base) {
      send({type: 'response', id, status: 502, headers: [['content-type', 'text/plain']]});
      for (const frame of bodyFrames(id, new TextEncoder().encode('Start `mentra dev` with --backend-port to reach the backend'))) sendFrame(frame);
      return sendFrame(encodeFrame(id, FRAME_END));
    }
    try {
      const response = await fetch(`${base}${message.path}`, {
        method: message.method,
        headers: message.headers,
        body: message.method === 'GET' || message.method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: abort.signal,
        // The bytes as the server sent them, so they match its Content-Encoding.
        decompress: false,
      } as RequestInit);
      const length = response.headers.get('content-length');
      send({
        type: 'response',
        id,
        status: response.status,
        headers: forwardedHeaders(response.headers.entries()),
        ...(length && message.method !== 'HEAD' ? {length: Number(length)} : {}),
      });
      const reader = response.body?.getReader();
      for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) {
        for (const frame of bodyFrames(id, read.value)) sendFrame(frame);
      }
      sendFrame(encodeFrame(id, FRAME_END));
    } catch (error) {
      if (!abort.signal.aborted) send({type: 'close', id, reason: `This computer could not answer: ${(error as Error).message}`});
    } finally {
      requests.delete(id);
    }
  };

  return {
    control(message: RelayToDev) {
      switch (message.type) {
        case 'request': {
          const abort = new AbortController();
          requests.set(message.id, {
            chunks: [],
            abort,
            start: (body) => void answer(message.id, message, body, abort),
          });
          return;
        }
        case 'ws-open': {
          const base = origin(message.target, 'ws');
          if (!base) return send({type: 'close', id: message.id, code: 4004, reason: 'No backend'});
          const local = new WebSocket(`${base}${message.path}`, {headers: Object.fromEntries(message.headers)} as unknown as string[]);
          local.binaryType = 'arraybuffer';
          const entry = {ws: local, queue: [] as (string | Uint8Array)[]};
          sockets.set(message.id, entry);
          local.addEventListener('open', () => {
            send({type: 'ws-opened', id: message.id});
            for (const queued of entry.queue) local.send(queued);
            entry.queue = [];
          });
          local.addEventListener('message', (event) => {
            sendFrame(
              typeof event.data === 'string'
                ? encodeFrame(message.id, FRAME_WS_TEXT, new TextEncoder().encode(event.data))
                : encodeFrame(message.id, FRAME_WS_BINARY, new Uint8Array(event.data as ArrayBuffer)),
            );
          });
          local.addEventListener('close', (event) => {
            if (sockets.delete(message.id)) send({type: 'close', id: message.id, code: event.code, reason: event.reason});
          });
          return;
        }
        case 'close': {
          requests.get(message.id)?.abort.abort();
          requests.delete(message.id);
          const entry = sockets.get(message.id);
          sockets.delete(message.id);
          entry?.ws.close();
          return;
        }
      }
    },
    frame(data: ArrayBuffer) {
      const frame = decodeFrame(data);
      if (!frame) return;
      if (frame.kind === FRAME_BODY) {
        requests.get(frame.id)?.chunks.push(frame.payload.slice());
      } else if (frame.kind === FRAME_END) {
        const request = requests.get(frame.id);
        if (request) request.start(concat(request.chunks));
      } else {
        const entry = sockets.get(frame.id);
        if (!entry) return;
        const data = frame.kind === FRAME_WS_TEXT ? new TextDecoder().decode(frame.payload) : frame.payload.slice();
        if (entry.ws.readyState === WebSocket.OPEN) entry.ws.send(data);
        else entry.queue.push(data);
      }
    },
    closeAll() {
      for (const request of requests.values()) request.abort.abort();
      requests.clear();
      for (const entry of sockets.values()) entry.ws.close();
      sockets.clear();
    },
  };
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
