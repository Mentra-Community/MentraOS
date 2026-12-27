/**
 * @fileoverview Status and stop of a managed stream, per user.
 *
 * Runs the real routes, services and Cloudflare provider against an in-memory
 * Redis and Cloudflare, so a request passes through everything but the network.
 */

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as shared from "@mentra/cloud-shared";
import { cameraApi } from "../../api/camera.api";
import * as redisClient from "../../clients/redis.client";
import {
  resetStreamProvider,
  stopStreamSweepLoop,
  sweepStreamsOnce,
} from "./stream.service";

const INPUTS = "/client/v4/accounts/acct123/stream/live_inputs";
const ENV = {
  CLOUD_CORE_ENVIRONMENT: "dev",
  STREAM_PROVIDER: "cloudflare",
  CF_STREAM_ACCOUNT_ID: "acct123",
  CF_STREAM_API_TOKEN: "token",
};
const savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

let inputs: Map<string, { meta?: unknown }>;
let owners: Map<string, string>;
let queue: Map<string, number>;
let calls: string[];
let cacheDown: boolean;
let providerStatus: number;

const zadd = (_key: string, ...args: Array<string | number>) => {
  const mode = typeof args[0] === "string" ? args.shift() : undefined;
  for (let i = 0; i < args.length; i += 2) {
    const [score, member] = args.slice(i, i + 2) as [number, string];
    if (mode === "XX" ? queue.has(member) : mode !== "NX" || !queue.has(member)) queue.set(member, score);
  }
};
const redis = {
  get: async (key: string) => {
    if (cacheDown) throw new Error("redis unavailable");
    return owners.get(key) ?? null;
  },
  set: async (key: string, value: string) => {
    if (cacheDown) throw new Error("redis unavailable");
    owners.set(key, value);
  },
  zadd: async (key: string, ...args: Array<string | number>) => zadd(key, ...args),
  zrem: async (_key: string, ...members: string[]) => members.forEach((m) => queue.delete(m)),
  zscore: async (_key: string, member: string) => queue.get(member)?.toString() ?? null,
  hincrby: async () => 1,
  hdel: async () => 1,
  zrangebyscore: async (_key: string, _min: string, max: number) =>
    [...queue].filter(([, score]) => score <= max).map(([member]) => member),
  pipeline: () => ({ zadd, exec: async () => [] }),
};

const getRedis = spyOn(redisClient, "getRedis").mockReturnValue(
  redis as unknown as ReturnType<typeof redisClient.getRedis>,
);
// The bearer token names the user and the device, as in "alice.phone".
const verify = spyOn(shared, "verifyRuntimeToken").mockImplementation(async (token: string) => ({
  mentraUserId: token.split(".")[0]!,
  tenantId: "tenant-1",
  sessionId: token,
  jti: token,
  exp: 9999999999,
}));

beforeEach(() => {
  inputs = new Map();
  owners = new Map();
  queue = new Map();
  calls = [];
  cacheDown = false;
  providerStatus = 200;
  Object.assign(process.env, ENV);
  resetStreamProvider();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const reply = (result: unknown, status = 200) =>
      new Response(JSON.stringify({ success: status < 400, result }), { status });

    if (providerStatus !== 200) return reply(null, providerStatus);
    if (path === INPUTS && method === "GET") return reply({ liveInputs: [], total: 0 });
    if (path === INPUTS) {
      const uid = `stream${inputs.size + 1}`;
      inputs.set(uid, JSON.parse(String(init?.body)));
      return reply({ uid });
    }
    const uid = path.slice(INPUTS.length + 1).split("/")[0]!;
    if (!inputs.has(uid)) return reply(null, 404);
    if (path.endsWith("/videos")) return reply([{ uid: `video-${uid}`, status: { state: "ready" } }]);
    if (method === "DELETE") inputs.delete(uid);
    return reply({ uid, meta: inputs.get(uid)?.meta, status: { current: { state: "connected" } } });
  }) as typeof fetch;
});

afterEach(() => {
  stopStreamSweepLoop();
  globalThis.fetch = realFetch;
});

afterAll(() => {
  getRedis.mockRestore();
  verify.mockRestore();
  resetStreamProvider();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function request(method: string, token: string, id = ""): Promise<Response> {
  return cameraApi.request(`/stream${id && `/${id}`}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function start(token: string): Promise<string> {
  const response = await request("POST", token);
  expect(response.status).toBe(200);
  return ((await response.json()) as { streamId: string }).streamId;
}

/** A stream that was already running before owners were cached. */
function running(meta: unknown): string {
  inputs.set("running1", { meta });
  queue.set("reclaim:running1", Date.now() + 60_000);
  return "running1";
}

async function expectNotFound(token: string, id: string): Promise<void> {
  const before = new Map(queue);
  for (const method of ["GET", "DELETE"]) {
    const response = await request(method, token, id);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "stream not found" });
  }
  // Refusing changes nothing: no clean-up is scheduled or postponed.
  expect(queue).toEqual(before);
  expect(calls.filter((call) => /^(PUT|DELETE)/.test(call))).toEqual([]);
}

describe("a user's own stream", () => {
  test("start, status and stop work, and a repeated stop still succeeds", async () => {
    const id = await start("alice.phone");

    const status = await request("GET", "alice.phone", id);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ streamId: id, isConnected: true });

    for (let i = 0; i < 2; i += 1) {
      const stop = await request("DELETE", "alice.phone", id);
      expect(stop.status).toBe(200);
      expect(await stop.json()).toEqual({ streamId: id, status: "stopped" });
    }
    expect(inputs.has(id)).toBe(false);
  });

  test("stays theirs on another device and after a reconnect", async () => {
    const id = await start("alice.phone");

    expect((await request("GET", "alice.tablet", id)).status).toBe(200);
    expect((await request("GET", "alice.phone-reconnected", id)).status).toBe(200);
    expect((await request("DELETE", "alice.tablet", id)).status).toBe(200);
  });

  test("two streams of one user are independent", async () => {
    const first = await start("alice.phone");
    const second = await start("alice.tablet");

    expect((await request("DELETE", "alice.phone", first)).status).toBe(200);
    expect((await request("GET", "alice.tablet", second)).status).toBe(200);
  });

  test("a stop is kept for retry while the provider is limiting requests", async () => {
    const id = await start("alice.phone");
    providerStatus = 429;

    await request("DELETE", "alice.phone", id);

    expect(queue.has(`stop:${id}`)).toBe(true);
  });
});

describe("a stream that was running before owners were cached", () => {
  test("its user can read and stop it, looking the owner up once", async () => {
    const id = running({ name: "mentra-alice" });

    expect((await request("GET", "alice.phone", id)).status).toBe(200);
    expect((await request("GET", "alice.phone", id)).status).toBe(200);
    expect(calls).toHaveLength(3);
    expect((await request("DELETE", "alice.phone", id)).status).toBe(200);
    expect(inputs.has(id)).toBe(false);
  });

  test("still works while the owner cache is unavailable", async () => {
    const id = running({ name: "mentra-alice" });
    cacheDown = true;

    expect((await request("GET", "alice.phone", id)).status).toBe(200);
    await expectNotFound("bob.phone", id);
  });

  test("another user cannot see it", async () => {
    await expectNotFound("bob.phone", running({ name: "mentra-alice" }));
  });
});

describe("a stream that is not the user's", () => {
  test("answers like a missing one", async () => {
    const id = await start("alice.phone");

    await expectNotFound("bob.phone", id);
    await expectNotFound("bob.phone", "missing1");
    expect((await request("GET", "alice.phone", id)).status).toBe(200);
  });

  test.each([
    [undefined],
    [null],
    ["mentra-alice"],
    [{}],
    [{ name: null }],
    [{ name: 7 }],
    [{ name: "" }],
    [{ name: "mentra-" }],
    [{ name: "alice" }],
    [{ name: "Mentra-alice" }],
    [{ name: " mentra-alice" }],
    [{ name: "mentra-alice " }],
    [{ name: "mentra-alice2" }],
    [{ name: "mentra-ALICE" }],
    [{ name: "mentra-mentra-alice" }],
    [{ name: ["mentra-alice"] }],
  ])("an unknown owner is refused: %j", async (meta) => {
    await expectNotFound("alice.phone", running(meta));
  });

  test.each(["a%2Fb", "..%2Fvideo1", "stream1%2Foutputs", "stream1%3Fx", "a%20b", "a".repeat(65)])(
    "an id that is not a plain token never reaches the provider: %s",
    async (id) => {
      await expectNotFound("alice.phone", id);
      expect(calls).toEqual([]);
    },
  );

  test("nobody is let through when the owner lookup fails", async () => {
    const id = running({ name: "mentra-alice" });
    providerStatus = 500;

    for (const token of ["alice.phone", "bob.phone"]) {
      expect((await request("DELETE", token, id)).status).toBe(500);
    }
    expect(queue.has(`stop:${id}`)).toBe(false);
  });
});

describe("clean-up", () => {
  test("the sweep still stops streams without a user", async () => {
    inputs.set("old1", {});
    queue.set("stop:old1", Date.now() - 1);

    await sweepStreamsOnce();

    expect(inputs.has("old1")).toBe(false);
    expect(queue.has("stop:old1")).toBe(false);
  });
});
