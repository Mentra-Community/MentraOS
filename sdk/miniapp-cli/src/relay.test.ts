import {afterEach, describe, expect, test} from 'bun:test';
import {openRelayTunnel, relayConnectUrl, relaySession, type RelayTunnel} from './relay.js';
import {encodeFrame, FRAME_END, RELAY_PING, RELAY_PONG} from './relay-protocol.js';

/** A stand-in relay: each `/connect` gets `ready`; it answers pings while `answering` says so. */
function fakeRelay(answering: () => boolean, accepting: () => boolean = () => true) {
  const connections: number[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (!accepting()) return new Response('broken', {status: 500});
      return srv.upgrade(req) ? undefined : new Response('no', {status: 426});
    },
    websocket: {
      open(ws) {
        connections.push(Date.now());
        ws.send(JSON.stringify({type: 'ready', url: 'https://relay.test/abc/'}));
      },
      message(ws, message) {
        if (message === RELAY_PING && answering()) ws.send(RELAY_PONG);
      },
    },
  });
  return {url: `http://127.0.0.1:${server.port}`, connections, stop: () => server.stop(true)};
}

let tunnel: RelayTunnel | null = null;
let relay: ReturnType<typeof fakeRelay> | null = null;
afterEach(() => {
  tunnel?.stop();
  relay?.stop();
});

function open(url: string, errors: string[]) {
  return openRelayTunnel({
    relay: {url, token: async () => 'token'},
    packageName: 'com.example.app',
    devPort: 1,
    onReady: () => {},
    onError: (message) => errors.push(message),
    heartbeat: {intervalMs: 50, deadAfterMs: 200},
  });
}

describe('a relay that refuses connections', () => {
  test('is reported once, and so is its recovery', async () => {
    let accepting = false;
    relay = fakeRelay(() => true, () => accepting);
    const errors: string[] = [];
    tunnel = open(relay.url, errors);
    await Bun.sleep(1_500); // the first try, and a retry 1 s later
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("can't connect");
    accepting = true;
    await Bun.sleep(2_000); // the next retry, 2 s after the last
    expect(errors).toEqual([errors[0], 'Relay: connected again']);
  });
});

describe('the relay heartbeat', () => {
  test('keeps a connection that answers its pings', async () => {
    relay = fakeRelay(() => true);
    const errors: string[] = [];
    tunnel = open(relay.url, errors);
    await Bun.sleep(600);
    expect(relay.connections).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('drops a connection that went silent without closing, and opens a new one', async () => {
    let answering = true;
    relay = fakeRelay(() => answering);
    const errors: string[] = [];
    tunnel = open(relay.url, errors);
    await Bun.sleep(150);
    // The connection stays open but carries nothing back, as one through a dead network does.
    answering = false;
    await Bun.sleep(1_600);
    expect(relay.connections.length).toBeGreaterThanOrEqual(2);
    expect(errors[0]).toContain('went silent');
  });
});

describe('a response through the relay', () => {
  test("names its body's length, so the relay can send exactly that many bytes", async () => {
    const local = Bun.serve({port: 0, fetch: () => new Response(new Uint8Array(1000))});
    const sent: unknown[] = [];
    const relay = {readyState: WebSocket.OPEN, send: (m: unknown) => sent.push(m)} as unknown as WebSocket;
    const session = relaySession(relay, local.port!, undefined);
    session.control({type: 'request', id: 7, method: 'GET', path: '/bundle.zip', target: 'dev', headers: []});
    session.frame(encodeFrame(7, FRAME_END).slice().buffer);
    for (let i = 0; i < 100 && !sent.some((m) => typeof m === 'string'); i++) await Bun.sleep(10);
    local.stop(true);
    const response = JSON.parse(sent.find((m) => typeof m === 'string') as string);
    expect(response).toMatchObject({type: 'response', id: 7, status: 200, length: 1000});
  });
});

test('a shared tunnel asks the relay for it, and hears whether the relay shares it', async () => {
  expect(relayConnectUrl('https://mentra.run', 'com.example.app', true)).toBe(
    'wss://mentra.run/connect?package=com.example.app&share=1',
  );
  expect(relayConnectUrl('https://mentra.run', 'com.example.app')).toBe('wss://mentra.run/connect?package=com.example.app');
  let asked = '';
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      asked = new URL(req.url).search;
      return srv.upgrade(req) ? undefined : new Response('no', {status: 426});
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({type: 'ready', url: 'https://relay.test/abc/', shared: true}));
      },
      message() {},
    },
  });
  const ready = new Promise<boolean>((resolve) => {
    tunnel = openRelayTunnel({
      relay: {url: `http://127.0.0.1:${server.port}`, token: async () => 'token', share: true},
      packageName: 'com.example.app',
      devPort: 1,
      onReady: (_address, shared) => resolve(shared),
      onError: () => {},
    });
  });
  expect(await ready).toBe(true);
  expect(asked).toBe('?package=com.example.app&share=1');
  tunnel?.stop();
  server.stop(true);
});
